#!/usr/bin/env node
/**
 * 校验 marketplace/ 插件市场目录（CI 与本地共用）。
 *
 *   node scripts/validate-marketplace.js [--dir marketplace]
 *
 * 检查：
 *   1. index.json 可解析，plugins / skills 为数组
 *   2. 每个条目：name 合法且唯一、version 合法、path 与类型/名称一致、files 非空且都存在（无路径穿越）
 *   3. 插件：apicode-plugin.json 存在且 name/version 与索引一致，main 入口文件在 files 里
 *   4. 技能：SKILL.md 存在且 frontmatter 有 name
 *   5. 每个条目必须有 integrity（逐文件 SHA-256，SRI 格式 sha256-<base64>），且与实际文件一致
 *   6. 条目带 signature（ed25519）时，必须能用 marketplace/trusted-keys.json 里的公钥验证通过
 *   7. marketplace/plugins/* 与 marketplace/skills/* 下的每个目录都已登记在 index.json（无遗漏）
 */
const fs = require('fs');
const path = require('path');
const trust = require('../src/marketplace-integrity');

const errors = [];
const warnings = [];
let trustedKeys = [];
let requireSignature = false;

function fail(msg) { errors.push(msg); }
function warn(msg) { warnings.push(msg); }

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`${path.basename(file)} 不是合法 JSON：${e.message}`); return null; }
}

function safeRel(rel) {
  const r = String(rel || '').replace(/\\/g, '/');
  if (!r || r.startsWith('/') || /^[a-z]+:/i.test(r) || r.split('/').some(p => p === '..' || p === '')) return false;
  return true;
}

function validateEntry(dir, type, entry, seen) {
  const label = `${type}/${entry && entry.name}`;
  if (!entry || typeof entry !== 'object') { fail(`${label}: 条目不是对象`); return; }
  const name = String(entry.name || '');
  if (!/^[a-z0-9][a-z0-9._-]{1,40}$/i.test(name)) fail(`${label}: name 不合法（2-41 位字母/数字/._-）`);
  if (seen.has(type + ':' + name.toLowerCase())) fail(`${label}: name 重复`);
  seen.add(type + ':' + name.toLowerCase());
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(entry.version || ''))) fail(`${label}: version 不是合法 semver（如 1.0.0）`);
  if (!entry.description || String(entry.description).length < 4) fail(`${label}: 缺少 description`);
  if (String(entry.description || '').length > 300) warn(`${label}: description 超过 300 字符`);
  const wantPath = (type === 'plugin' ? 'plugins/' : 'skills/') + name;
  if (String(entry.path || '') !== wantPath) fail(`${label}: path 应为 ${wantPath}（实际 ${entry.path}）`);
  const files = Array.isArray(entry.files) ? entry.files : [];
  if (!files.length) fail(`${label}: files 不能为空`);
  const base = path.join(dir, wantPath);
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) { fail(`${label}: 目录不存在 ${wantPath}`); return; }
  for (const rel of files) {
    if (!safeRel(rel)) { fail(`${label}: files 里有非法路径 ${rel}`); continue; }
    const full = path.join(base, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) fail(`${label}: 文件不存在 ${wantPath}/${rel}`);
    else if (fs.statSync(full).size > 512 * 1024) fail(`${label}: 文件超过 512KB ${wantPath}/${rel}`);
  }
  // integrity 哈希白名单：必须与 files 一一对应，且与磁盘上的实际内容一致
  const integrity = entry.integrity;
  if (!integrity || typeof integrity !== 'object' || Array.isArray(integrity)) {
    fail(`${label}: 缺少 integrity 哈希白名单（逐文件 sha256-<base64>）`);
  } else {
    for (const rel of files) {
      const full = path.join(base, rel);
      const want = integrity[rel];
      if (!trust.isValidIntegrity(want)) { fail(`${label}: integrity 缺少或格式非法：${rel}`); continue; }
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
      const got = trust.sha256Integrity(fs.readFileSync(full));
      if (got !== want) fail(`${label}: integrity 不匹配 ${rel}（index.json 为 ${want}，实际为 ${got}）`);
    }
    for (const rel of Object.keys(integrity)) {
      if (!files.includes(rel)) fail(`${label}: integrity 包含未在 files 中声明的文件 ${rel}`);
    }
  }
  // 发布者签名（可选；存在则必须由受信任公钥验证通过）
  if (entry.signature) {
    const sig = trust.verifySignature(type, entry, trustedKeys);
    if (!sig.ok) fail(`${label}: 签名校验失败：${sig.error}`);
  } else if (requireSignature) {
    fail(`${label}: 要求发布者签名，但条目没有 signature`);
  }
  if (type === 'plugin') {
    const mf = path.join(base, 'apicode-plugin.json');
    if (!fs.existsSync(mf)) { fail(`${label}: 缺少 apicode-plugin.json`); return; }
    const m = readJson(mf);
    if (!m) return;
    if (m.name !== name) fail(`${label}: apicode-plugin.json 的 name（${m.name}）与索引不一致`);
    if (m.version !== entry.version) fail(`${label}: apicode-plugin.json 的 version（${m.version}）与索引不一致`);
    const main = String(m.main || 'index.js').replace(/^\.\//, '');
    if (!files.includes('apicode-plugin.json')) fail(`${label}: files 里必须包含 apicode-plugin.json`);
    if (!files.includes(main)) fail(`${label}: files 里必须包含入口文件 ${main}`);
    try { new Function(fs.readFileSync(path.join(base, main), 'utf8')); } catch (e) { warn(`${label}: 入口文件语法检查警告：${e.message}`); }
  } else {
    const sk = path.join(base, 'SKILL.md');
    if (!fs.existsSync(sk)) { fail(`${label}: 缺少 SKILL.md`); return; }
    const txt = fs.readFileSync(sk, 'utf8');
    const m = /^---\s*\n[\s\S]*?^name:\s*(.+)$/m.exec(txt);
    if (!m) fail(`${label}: SKILL.md 缺少 frontmatter name`);
    else if (m[1].trim().replace(/^["']|["']$/g, '') !== name) warn(`${label}: SKILL.md 的 name 与索引不一致`);
    if (!files.includes('SKILL.md')) fail(`${label}: files 里必须包含 SKILL.md`);
  }
}

function main() {
  const argv = process.argv.slice(2);
  const di = argv.indexOf('--dir');
  const dir = path.resolve(di >= 0 ? argv[di + 1] : path.join(__dirname, '..', 'marketplace'));
  requireSignature = argv.includes('--require-signature');
  const keyFile = path.join(dir, 'trusted-keys.json');
  if (fs.existsSync(keyFile)) {
    try { trustedKeys = trust.normalizeTrustedKeys(JSON.parse(fs.readFileSync(keyFile, 'utf8'))); }
    catch (e) { fail('trusted-keys.json 不是合法 JSON：' + e.message); }
  }
  if (process.env.APICODE_MARKETPLACE_TRUSTED_KEYS) {
    try { trustedKeys = trustedKeys.concat(trust.normalizeTrustedKeys(JSON.parse(process.env.APICODE_MARKETPLACE_TRUSTED_KEYS))); } catch (e) { /* ignore */ }
  }
  const indexFile = path.join(dir, 'index.json');
  if (!fs.existsSync(indexFile)) { console.error('❌ 找不到 ' + indexFile); process.exit(1); }
  const index = readJson(indexFile);
  if (!index) { errors.forEach(e => console.error('❌ ' + e)); process.exit(1); }
  if (index.schemaVersion !== 1) fail('index.json: schemaVersion 应为 1');
  if (!Array.isArray(index.plugins)) fail('index.json: plugins 应为数组');
  if (!Array.isArray(index.skills)) fail('index.json: skills 应为数组');
  const seen = new Set();
  const listed = new Set();
  for (const [type, list] of [['plugin', index.plugins || []], ['skill', index.skills || []]]) {
    for (const entry of list) {
      validateEntry(dir, type, entry, seen);
      if (entry && entry.name) listed.add(type + ':' + String(entry.name).toLowerCase());
    }
  }
  // 未登记的目录
  for (const [type, sub] of [['plugin', 'plugins'], ['skill', 'skills']]) {
    const root = path.join(dir, sub);
    if (!fs.existsSync(root)) continue;
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      if (!listed.has(type + ':' + ent.name.toLowerCase())) fail(`${sub}/${ent.name}: 目录没有登记在 index.json 里`);
    }
  }
  const nP = (index.plugins || []).length;
  const nS = (index.skills || []).length;
  for (const w of warnings) console.warn('⚠️  ' + w);
  if (errors.length) {
    for (const e of errors) console.error('❌ ' + e);
    console.error(`\nmarketplace 校验失败：${errors.length} 个错误`);
    process.exit(1);
  }
  console.log(`✅ marketplace 校验通过：${nP} 个插件，${nS} 个技能${warnings.length ? `（${warnings.length} 个警告）` : ''}`);
}

main();

/**
 * 插件市场完整性校验（零依赖，仅用 Node 内置 crypto）：
 *
 *   1. 哈希白名单（integrity）：index.json 每个条目带 `integrity: { "<相对路径>": "sha256-<base64>" }`，
 *      安装器下载完文件后逐文件比对 SHA-256；缺失哈希或哈希不匹配一律拒绝安装。
 *   2. 发布者签名（signature，可选）：`signature: { alg: "ed25519", keyId, value: "<base64>" }`，
 *      对规范化的条目摘要（类型 / 名称 / 版本 / 路径 / 排序后的文件哈希）签名。
 *      只有受信任公钥（~/.api-usage-tracker/trusted-keys.json、config.marketplaceTrustedKeys
 *      或 opts.trustedKeys）里登记的 keyId 才会被接受；签名无效或密钥未知直接拒绝。
 *   3. 发布端用 `APICODE_SIGNING_KEY`（PEM 私钥路径或内容）+ `APICODE_SIGNING_KEY_ID` 自动签名。
 *
 * 规范签名载荷（UTF-8，换行固定为 \n）：
 *   apicode-marketplace-v1
 *   <type: plugin|skill>
 *   <name>
 *   <version>
 *   <path>
 *   <rel>\t<sha256-...>        （按 rel 字典序排序，每个文件一行）
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const INTEGRITY_PREFIX = 'sha256-';
const INTEGRITY_RE = /^sha256-[A-Za-z0-9+/]{43}=$/;
const PAYLOAD_VERSION = 'apicode-marketplace-v1';

function sha256Integrity(buf) {
  return INTEGRITY_PREFIX + crypto.createHash('sha256').update(buf).digest('base64');
}

/** 计算 { rel: integrity }（rel 排序；files: [{rel, full}] 或 [{rel, content}]） */
function computeIntegrity(files) {
  const out = {};
  const list = (Array.isArray(files) ? files : []).slice().sort((a, b) => String(a.rel).localeCompare(String(b.rel)));
  for (const f of list) {
    const rel = String(f.rel).replace(/\\/g, '/');
    const buf = Buffer.isBuffer(f.content) ? f.content : fs.readFileSync(f.full);
    out[rel] = sha256Integrity(buf);
  }
  return out;
}

function isValidIntegrity(v) {
  return typeof v === 'string' && INTEGRITY_RE.test(v);
}

/** 规范化签名载荷（与签名生成端共用） */
function canonicalPayload(type, entry) {
  const it = entry || {};
  const integ = it.integrity && typeof it.integrity === 'object' && !Array.isArray(it.integrity) ? it.integrity : {};
  const lines = [
    PAYLOAD_VERSION,
    type === 'skill' ? 'skill' : 'plugin',
    String(it.name || ''),
    String(it.version || ''),
    String(it.path || ''),
  ];
  for (const rel of Object.keys(integ).sort()) lines.push(`${rel}\t${integ[rel]}`);
  return lines.join('\n') + '\n';
}

/**
 * 逐文件校验哈希白名单。
 * @param {object} entry 索引条目（含 files / integrity）
 * @param {Record<string, Buffer>} downloaded 实际下载的文件内容（rel → Buffer）
 * @returns {{ok:boolean, missing:boolean, errors:string[]}}
 */
function verifyIntegrity(entry, downloaded) {
  const errors = [];
  const hadFiles = Array.isArray(entry && entry.files) && entry.files.length > 0;
  const files = hadFiles ? entry.files.map(f => String(f).replace(/\\/g, '/')) : null;
  const rawInteg = entry && entry.integrity;
  if (!rawInteg || typeof rawInteg !== 'object' || Array.isArray(rawInteg)) {
    return { ok: false, missing: true, errors: ['条目缺少 integrity 哈希白名单（index.json 未提供逐文件 SHA-256）'] };
  }
  const integ = {};
  for (const rel of Object.keys(rawInteg)) integ[String(rel).replace(/\\/g, '/')] = rawInteg[rel];
  const rels = files || Object.keys(integ).sort();
  if (!rels.length) return { ok: false, missing: true, errors: ['条目既没有 files 也没有 integrity'] };
  for (const rel of rels) {
    const want = integ[rel];
    if (!isValidIntegrity(want)) { errors.push(`integrity 缺少或格式非法：${rel}`); continue; }
    const buf = downloaded ? downloaded[rel] : null;
    if (!buf) { errors.push(`缺少下载内容：${rel}`); continue; }
    const got = sha256Integrity(buf);
    if (got !== want) errors.push(`哈希不匹配：${rel}（期望 ${want}，实际 ${got}）`);
  }
  for (const rel of Object.keys(integ)) {
    if (!rels.includes(rel)) errors.push(`integrity 包含未在 files 中声明的文件：${rel}`);
  }
  return { ok: errors.length === 0, missing: false, errors };
}

/** 私钥可以是 PEM 文本、PEM 文件路径，或 base64 PKCS#8 DER */
function loadPrivateKey(input) {
  if (!input) throw new Error('缺少签名私钥');
  if (Buffer.isBuffer(input)) return crypto.createPrivateKey(input);
  const s = String(input).trim();
  if (s.includes('-----BEGIN')) return crypto.createPrivateKey(s);
  if (fs.existsSync(s)) return crypto.createPrivateKey(fs.readFileSync(s, 'utf8'));
  try { return crypto.createPrivateKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'pkcs8' }); }
  catch (e) { throw new Error('无法解析签名私钥'); }
}

/** 公钥可以是 PEM 文本，或 base64 SPKI DER */
function loadPublicKey(input) {
  const s = String(input || '').trim();
  if (!s) throw new Error('空公钥');
  if (s.includes('-----BEGIN')) return crypto.createPublicKey(s);
  return crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' });
}

/** 为条目生成 signature（entry 需已带 integrity） */
function signEntry(type, entry, privateKey, keyId) {
  if (!entry || !entry.integrity || !Object.keys(entry.integrity).length) throw new Error('签名前必须先计算 integrity');
  const kid = String(keyId || 'default');
  const sig = crypto.sign(null, Buffer.from(canonicalPayload(type, entry), 'utf8'), loadPrivateKey(privateKey));
  return { alg: 'ed25519', keyId: kid, value: sig.toString('base64') };
}

/** 从发布环境读取签名配置（无配置返回 null） */
function signingConfig(env = process.env) {
  const raw = env.APICODE_SIGNING_KEY;
  if (!raw) return null;
  let key = raw;
  if (!String(raw).includes('BEGIN') && fs.existsSync(raw)) key = fs.readFileSync(raw, 'utf8');
  return { key, keyId: env.APICODE_SIGNING_KEY_ID || 'default' };
}

function normalizeTrustedKeys(input) {
  const out = [];
  const push = (k) => {
    if (!k) return;
    if (typeof k === 'string') { out.push({ keyId: '', publicKey: k }); return; }
    if (k.keyId && k.publicKey) out.push({ keyId: String(k.keyId), publicKey: String(k.publicKey) });
  };
  if (Array.isArray(input)) input.forEach(push);
  else if (input && typeof input === 'object') {
    if (Array.isArray(input.keys)) input.keys.forEach(push);
    else if (input.keyId && input.publicKey) push(input);
    else for (const k of Object.keys(input)) {
      const v = input[k];
      if (typeof v === 'string') out.push({ keyId: k, publicKey: v });
      else if (v && v.publicKey) out.push({ keyId: String(v.keyId || k), publicKey: String(v.publicKey) });
    }
  }
  return out;
}

/** 读取受信任公钥：opts.trustedKeys > config.marketplaceTrustedKeys > 环境变量 > ~/.api-usage-tracker/trusted-keys.json */
function loadTrustedKeys(opts = {}) {
  if (opts.trustedKeys) return normalizeTrustedKeys(opts.trustedKeys);
  const cfg = opts.config || {};
  if (cfg.marketplaceTrustedKeys) return normalizeTrustedKeys(cfg.marketplaceTrustedKeys);
  if (process.env.APICODE_MARKETPLACE_TRUSTED_KEYS) {
    const raw = process.env.APICODE_MARKETPLACE_TRUSTED_KEYS;
    try { return normalizeTrustedKeys(raw.trim().startsWith('{') || raw.trim().startsWith('[') ? JSON.parse(raw) : fs.readFileSync(raw, 'utf8')); } catch (e) { return []; }
  }
  const file = path.join(os.homedir(), '.api-usage-tracker', 'trusted-keys.json');
  try { return normalizeTrustedKeys(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { return []; }
}

/**
 * 校验发布者签名。没有 signature 时 ok=true、signed=false（是否允许未签名由调用方决定）。
 * @returns {{ok:boolean, signed:boolean, keyId:string, error:string}}
 */
function verifySignature(type, entry, trustedKeys) {
  const sig = entry && entry.signature;
  if (!sig) return { ok: true, signed: false, keyId: '', error: '' };
  if (typeof sig !== 'object' || Array.isArray(sig) || String(sig.alg || '').toLowerCase() !== 'ed25519' || !sig.keyId || !sig.value) {
    return { ok: false, signed: true, keyId: '', error: 'signature 格式无效（需要 { alg: "ed25519", keyId, value }）' };
  }
  const keyId = String(sig.keyId);
  const keys = normalizeTrustedKeys(trustedKeys);
  const hit = keys.find(k => k.keyId === keyId);
  if (!hit) return { ok: false, signed: true, keyId, error: `未知的签名密钥「${keyId}」（未在受信任公钥中登记）` };
  if (!entry.integrity) return { ok: false, signed: true, keyId, error: '签名条目缺少 integrity，无法验证' };
  let pub;
  try { pub = loadPublicKey(hit.publicKey); } catch (e) { return { ok: false, signed: true, keyId, error: `受信任公钥无效：${keyId}` }; }
  let ok = false;
  try { ok = crypto.verify(null, Buffer.from(canonicalPayload(type, entry), 'utf8'), pub, Buffer.from(String(sig.value), 'base64')); } catch (e) { ok = false; }
  if (!ok) return { ok: false, signed: true, keyId, error: '签名校验失败（条目哈希或签名被篡改）' };
  return { ok: true, signed: true, keyId, error: '' };
}

module.exports = {
  INTEGRITY_PREFIX, INTEGRITY_RE, PAYLOAD_VERSION,
  sha256Integrity, computeIntegrity, isValidIntegrity, canonicalPayload,
  verifyIntegrity, signEntry, verifySignature,
  signingConfig, loadTrustedKeys, normalizeTrustedKeys, loadPrivateKey, loadPublicKey
};

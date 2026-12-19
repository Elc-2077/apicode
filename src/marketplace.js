/**
 * 技能 / 插件市场与安装器（零依赖）：
 *
 *   apicode skill list                       列出已安装技能（项目 + 全局）
 *   apicode skill search <关键字>            搜索远程索引（config.marketplaceIndex / APICODE_MARKETPLACE_INDEX）
 *   apicode skill install <来源> [--global]  从本地目录 / git 仓库 / npm 包安装技能
 *   apicode skill remove <名称> [--global]   卸载技能
 *   apicode plugin list|search|install|remove  插件（可带工具 / 命令 / hooks / 技能）
 *
 * 技能目录：项目 <root>/.apicode/skills/<name>/SKILL.md；全局 ~/.api-usage-tracker/skills/<name>/SKILL.md
 * 插件目录：项目 <root>/.apicode/plugins/<name>/；全局 ~/.api-usage-tracker/plugins/<name>/
 *   插件清单 apicode-plugin.json：{ name, version, description, main: "index.js", hooks: { PreToolUse: [...] } }
 *   main 模块导出 { tools?: [...], commands?: [...] }
 *
 * 来源格式：
 *   ./path/to/skill | /abs/path            本地目录（含 SKILL.md，或含多个子目录技能）
 *   https://github.com/u/r.git | git@...   git 仓库（--depth 1 克隆到临时目录）
 *   npm:pkg | pkg@1.2.3                    npm 包（npm pack 后解包）
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const DEFAULT_INDEX_URL = 'https://raw.githubusercontent.com/Elc-2077/apicode-marketplace/main/index.json';
const INDEX_TTL_MS = 6 * 60 * 60 * 1000;

function userSkillsDir() { return path.join(os.homedir(), '.api-usage-tracker', 'skills'); }
function userPluginsDir() { return path.join(os.homedir(), '.api-usage-tracker', 'plugins'); }
function projectSkillsDir(rootDir) { return path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'skills'); }
function projectPluginsDir(rootDir) { return path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'plugins'); }

function indexPath() { return path.join(os.homedir(), '.api-usage-tracker', 'cache', 'marketplace-index.json'); }
function indexUrl(config) { return String((config && config.marketplaceIndex) || process.env.APICODE_MARKETPLACE_INDEX || DEFAULT_INDEX_URL); }

/** 读取远程市场索引（带 6 小时本地缓存）；失败时返回缓存（若有）或错误 */
async function fetchIndex(opts = {}) {
  const url = opts.url || indexUrl(opts.config);
  const cacheFile = opts.cacheFile || indexPath();
  let cached = null;
  try { if (fs.existsSync(cacheFile)) cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (e) { cached = null; }
  if (!opts.force && cached && cached.url === url && Date.now() - (cached.fetchedAt || 0) < (opts.ttlMs || INDEX_TTL_MS)) {
    return { ok: true, fromCache: true, index: cached.data || cached };
  }
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: '当前 Node 不支持 fetch', index: (cached && (cached.data || cached)) || null };
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': 'apicode-cli', Accept: 'application/json' }, signal: AbortSignal.timeout(opts.timeoutMs || 10000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ url, fetchedAt: Date.now(), data }), 'utf8');
    } catch (e) { /* 缓存写失败忽略 */ }
    return { ok: true, fromCache: false, index: data };
  } catch (e) {
    if (cached) return { ok: true, fromCache: true, stale: true, index: cached.data || cached };
    return { ok: false, error: String(e && e.message || e), index: null };
  }
}

/** 在索引里搜索技能/插件（纯函数） */
function searchCatalog(index, query, opts = {}) {
  const q = String(query || '').trim().toLowerCase();
  const type = opts.type || 'skill';
  const list = Array.isArray(index) ? index : (index && (Array.isArray(index[type + 's']) ? index[type + 's'] : (Array.isArray(index.items) ? index.items : [])));
  const rows = [];
  for (const item of list) {
    if (!item) continue;
    if (opts.type && item.type && item.type !== opts.type) continue;
    const name = String(item.name || '').toLowerCase();
    const desc = String(item.description || '').toLowerCase();
    const tags = Array.isArray(item.tags) ? item.tags.join(' ').toLowerCase() : '';
    let score;
    if (!q) score = 0;
    else if (name === q) score = 0;
    else if (name.startsWith(q)) score = 1;
    else if (name.includes(q)) score = 2;
    else if (tags.includes(q)) score = 3;
    else if (desc.includes(q)) score = 4;
    else continue;
    rows.push({ item, score });
  }
  rows.sort((a, b) => a.score - b.score || String(a.item.name).localeCompare(String(b.item.name)));
  return rows.map(r => r.item);
}

function copyDir(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, dereference: true, force: true });
}

/** 在目录树里找技能目录：根目录有 SKILL.md → [dir]；否则找一级子目录（以及 skills/ 下） */
function findSkillDirs(dir) {
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) return [dir];
  const out = [];
  const scan = (d, depth) => {
    if (depth > 2) return;
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      if (!ent.isDirectory() || ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(d, ent.name);
      if (fs.existsSync(path.join(full, 'SKILL.md'))) out.push(full);
      else scan(full, depth + 1);
    }
  };
  scan(dir, 1);
  return out;
}

/** 准备来源：返回 { ok, dir, cleanup } —— dir 内含技能/插件文件 */
function prepareSource(source, opts = {}) {
  const src = String(source || '').trim();
  if (!src) return { ok: false, error: '缺少来源（本地目录 / git 地址 / npm 包名）' };
  const run = opts.run || ((cmd, args, o) => spawnSync(cmd, args, Object.assign({ encoding: 'utf-8', timeout: 120000, windowsHide: true, shell: process.platform === 'win32' }, o || {})));
  // 本地目录
  if (fs.existsSync(src) && fs.statSync(src).isDirectory()) return { ok: true, dir: path.resolve(src), cleanup: () => {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-market-'));
  const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ } };

  // git 仓库
  const isGit = /^(https?:\/\/|git@|ssh:\/\/|git:\/\/).+\.git(\/?)$/i.test(src) || /^(https?:\/\/github\.com\/[^/]+\/[^/]+\/?)$/i.test(src) || src.startsWith('git+');
  if (isGit) {
    const url = src.replace(/^git\+/, '');
    const r = run('git', ['clone', '--depth', '1', url, tmp], { timeout: 180000 });
    if (!r || r.status !== 0) { cleanup(); return { ok: false, error: 'git clone 失败：' + String((r && (r.stderr || r.error || r.stdout)) || '').trim().slice(0, 400) }; }
    return { ok: true, dir: tmp, cleanup };
  }

  // npm 包
  const spec = src.startsWith('npm:') ? src.slice(4) : src;
  if (/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[^\s]+)?$/i.test(spec)) {
    const pack = run('npm', ['pack', spec, '--pack-destination', tmp], { timeout: 180000 });
    if (!pack || pack.status !== 0) { cleanup(); return { ok: false, error: 'npm pack 失败：' + String((pack && (pack.stderr || pack.error || pack.stdout)) || '').trim().slice(0, 400) }; }
    const tgz = fs.readdirSync(tmp).find(f => f.endsWith('.tgz'));
    if (!tgz) { cleanup(); return { ok: false, error: 'npm pack 未生成 .tgz' }; }
    const tar = run('tar', ['-xzf', path.join(tmp, tgz), '-C', tmp]);
    if (!tar || tar.status !== 0) { cleanup(); return { ok: false, error: '解包 .tgz 失败：' + String((tar && (tar.stderr || tar.error)) || '').trim().slice(0, 300) }; }
    const pkgDir = path.join(tmp, 'package');
    if (!fs.existsSync(pkgDir)) { cleanup(); return { ok: false, error: '解包后未找到 package 目录' }; }
    return { ok: true, dir: pkgDir, cleanup };
  }
  cleanup();
  return { ok: false, error: `无法识别的来源：${src}（应为本地目录、git 仓库地址或 npm 包名）` };
}

function skillNameOf(dir) {
  try {
    const txt = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    const m = /^---\s*\n[\s\S]*?^name:\s*(.+)$/m.exec(txt);
    if (m) return String(m[1]).trim().replace(/^["']|["']$/g, '');
  } catch (e) { /* ignore */ }
  return path.basename(dir);
}

/** 安装技能 */
function installSkill(source, opts = {}) {
  const prep = prepareSource(source, opts);
  if (!prep.ok) return { ok: false, installed: [], error: prep.error };
  try {
    const dirs = findSkillDirs(prep.dir);
    if (!dirs.length) return { ok: false, installed: [], error: '来源里没有找到 SKILL.md' };
    const targetRoot = opts.global ? userSkillsDir() : projectSkillsDir(opts.rootDir);
    fs.mkdirSync(targetRoot, { recursive: true });
    const installed = [];
    for (const d of dirs) {
      const name = skillNameOf(d).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-') || path.basename(d);
      const dest = path.join(targetRoot, name);
      copyDir(d, dest);
      installed.push({ name, dir: dest });
    }
    return { ok: true, installed, targetRoot };
  } catch (e) {
    return { ok: false, installed: [], error: String(e && e.message || e) };
  } finally {
    try { prep.cleanup(); } catch (e) { /* ignore */ }
  }
}

function listInstalledSkills(rootDir) {
  try { return require('./skills').discoverSkills({ rootDir: rootDir || process.cwd() }); } catch (e) { return []; }
}

function removeSkill(name, opts = {}) {
  const { discoverSkills } = require('./skills');
  const all = discoverSkills({ rootDir: opts.rootDir || process.cwd() });
  const skill = all.find(s => s.name.toLowerCase() === String(name || '').trim().toLowerCase());
  if (!skill) return { ok: false, error: `未找到技能「${name}」` };
  const allowed = [userSkillsDir(), projectSkillsDir(opts.rootDir)].map(p => path.resolve(p));
  const dir = path.resolve(skill.dir);
  const inside = allowed.some(root => dir.startsWith(root + path.sep));
  if (!inside || path.basename(skill.file) !== 'SKILL.md') return { ok: false, error: '技能目录不在可管理的技能根内，拒绝删除' };
  try { fs.rmSync(dir, { recursive: true, force: true }); return { ok: true, removed: skill.name, dir }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
}

/** 读取插件清单 */
function readPluginManifest(dir) {
  const f = path.join(dir, 'apicode-plugin.json');
  try {
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!m || !m.name) return null;
    return Object.assign({ main: 'index.js' }, m, { dir });
  } catch (e) { return null; }
}

function pluginDirs(rootDir) {
  return [
    { dir: projectPluginsDir(rootDir), scope: 'project' },
    { dir: userPluginsDir(), scope: 'user' }
  ];
}

/** 加载全部插件（清单 + main 模块导出的 tools / commands） */
function loadPlugins(rootDir, opts = {}) {
  const out = [];
  const seen = new Set();
  for (const { dir, scope } of pluginDirs(rootDir)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const n of names.sort()) {
      const pdir = path.join(dir, n);
      const manifest = readPluginManifest(pdir);
      if (!manifest || seen.has(manifest.name)) continue;
      seen.add(manifest.name);
      let mod = null;
      try {
        const mainFile = path.resolve(pdir, manifest.main || 'index.js');
        if (!mainFile.startsWith(path.resolve(pdir) + path.sep)) throw new Error('main 越界');
        delete require.cache[require.resolve(mainFile)];
        mod = require(mainFile);
      } catch (e) { mod = null; }
      out.push({
        name: manifest.name,
        version: manifest.version || '',
        description: manifest.description || '',
        dir: pdir,
        scope,
        manifest,
        tools: Array.isArray(mod && mod.tools) ? mod.tools : [],
        commands: Array.isArray(mod && mod.commands) ? mod.commands : [],
        hooks: manifest.hooks && typeof manifest.hooks === 'object' ? manifest.hooks : {}
      });
    }
  }
  return out;
}

/** 安装插件（来源同技能；目录里必须有 apicode-plugin.json） */
function installPlugin(source, opts = {}) {
  const prep = prepareSource(source, opts);
  if (!prep.ok) return { ok: false, error: prep.error };
  try {
    const manifest = readPluginManifest(prep.dir);
    if (!manifest) return { ok: false, error: '来源里没有 apicode-plugin.json 插件清单' };
    const name = String(manifest.name).replace(/[^a-zA-Z0-9._\-]/g, '-');
    const targetRoot = opts.global ? userPluginsDir() : projectPluginsDir(opts.rootDir);
    const dest = path.join(targetRoot, name);
    fs.mkdirSync(targetRoot, { recursive: true });
    copyDir(prep.dir, dest);
    return { ok: true, name, dir: dest };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  } finally {
    try { prep.cleanup(); } catch (e) { /* ignore */ }
  }
}

function removePlugin(name, opts = {}) {
  const want = String(name || '').trim().toLowerCase();
  for (const { dir } of pluginDirs(opts.rootDir)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const n of names) {
      const pdir = path.join(dir, n);
      const m = readPluginManifest(pdir);
      if (!m) continue;
      if (String(m.name).toLowerCase() === want || n.toLowerCase() === want) {
        try { fs.rmSync(pdir, { recursive: true, force: true }); return { ok: true, removed: m.name, dir: pdir }; }
        catch (e) { return { ok: false, error: String(e && e.message || e) }; }
      }
    }
  }
  return { ok: false, error: `未找到插件「${name}」` };
}

module.exports = {
  DEFAULT_INDEX_URL, userSkillsDir, userPluginsDir, projectSkillsDir, projectPluginsDir,
  fetchIndex, searchCatalog, prepareSource, findSkillDirs, installSkill, removeSkill, listInstalledSkills,
  readPluginManifest, loadPlugins, installPlugin, removePlugin
};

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
const trust = require('./marketplace-integrity');
const store = require('./catalog-store');

// 插件市场就在 apicode 仓库的 marketplace/ 目录（由社区开发者维护，提交只落在 marketplace/ 下，不碰 agent 本体）
const DEFAULT_INDEX_URL = 'https://raw.githubusercontent.com/Elc-2077/apicode/main/marketplace/index.json';
const DEFAULT_REPO = 'Elc-2077/apicode';
const MARKETPLACE_BASE_PATH = 'marketplace';
const INDEX_TTL_MS = 6 * 60 * 60 * 1000;

function userSkillsDir() { return require('./paths').dataPath('skills'); }
function userPluginsDir() { return require('./paths').dataPath('plugins'); }
function projectSkillsDir(rootDir) { return path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'skills'); }
function projectPluginsDir(rootDir) { return path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'plugins'); }

function indexPath() { return require('./paths').cacheDir('marketplace-index.json'); }
function pluginsStateFile() { return require('./paths').dataPath('plugins-state.json'); }

/** 从索引 URL 推导 raw 文件根地址（.../marketplace/index.json → .../marketplace/） */
function rawBaseFromIndexUrl(url) {
  const u = String(url || DEFAULT_INDEX_URL);
  return u.endsWith('/index.json') ? u.slice(0, -'index.json'.length) : (u.endsWith('/') ? u : u + '/');
}

/* ── 插件启用状态（/plugin 选择启动时加载哪些插件；持久化在 ~/.api-usage-tracker/plugins-state.json） ── */
function readPluginState() {
  try {
    const d = JSON.parse(fs.readFileSync(pluginsStateFile(), 'utf8'));
    return { disabled: Array.isArray(d.disabled) ? d.disabled : [], enabled: Array.isArray(d.enabled) ? d.enabled : [] };
  } catch (e) { return { disabled: [], enabled: [] }; }
}
function writePluginState(st) {
  try { fs.mkdirSync(path.dirname(pluginsStateFile()), { recursive: true }); fs.writeFileSync(pluginsStateFile(), JSON.stringify(st, null, 2), 'utf8'); return true; } catch (e) { return false; }
}
function isPluginEnabled(name, state) {
  const st = state || readPluginState();
  const n = String(name || '').toLowerCase();
  if (st.disabled.some(x => String(x).toLowerCase() === n)) return false;
  return true;
}
function setPluginEnabled(name, enabled) {
  const st = readPluginState();
  const n = String(name || '');
  st.disabled = st.disabled.filter(x => String(x).toLowerCase() !== n.toLowerCase());
  st.enabled = st.enabled.filter(x => String(x).toLowerCase() !== n.toLowerCase());
  if (enabled) st.enabled.push(n); else st.disabled.push(n);
  writePluginState(st);
  return { ok: true, name: n, enabled: !!enabled };
}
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
    if (cached && cached.url === url) return { ok: true, fromCache: true, stale: true, index: cached.data || cached };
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
function isMarketplaceRef(source) {
  return /^(marketplace|hub|mp):/i.test(String(source || '').trim());
}

function sanitizeSkillDirName(name) {
  return String(name || '').replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-');
}

/** 安装前预览：目标目录、每个文件的大小 / 哈希 / 与现有文件的差异（new / modified / unchanged） */
function buildInstallPreview(item, type, downloaded, opts = {}, meta = {}) {
  const rawName = type === 'skill' ? (meta.skillName || item.name) : item.name;
  const targetName = type === 'skill' ? sanitizeSkillDirName(rawName) : String(rawName).replace(/[^a-zA-Z0-9._\-]/g, '-');
  const targetRoot = type === 'skill'
    ? (opts.global ? userSkillsDir() : projectSkillsDir(opts.rootDir))
    : (opts.global ? userPluginsDir() : projectPluginsDir(opts.rootDir));
  const targetDir = path.join(targetRoot, targetName);
  const integ = item.integrity && typeof item.integrity === 'object' ? item.integrity : {};
  const files = Object.keys(downloaded).sort().map((rel) => {
    const buf = downloaded[rel];
    const existingPath = path.join(targetDir, rel);
    let changed = 'new';
    if (fs.existsSync(existingPath)) {
      try { changed = fs.readFileSync(existingPath).equals(buf) ? 'unchanged' : 'modified'; } catch (e) { changed = 'modified'; }
    }
    return { rel, bytes: buf.length, integrity: integ[rel] || '', changed };
  });
  let existingVersion = '';
  let existing = false;
  if (type === 'plugin') {
    const m = readPluginManifest(targetDir);
    if (m) { existing = true; existingVersion = String(m.version || ''); }
  } else if (fs.existsSync(path.join(targetDir, 'SKILL.md'))) {
    existing = true;
  }
  return {
    type, name: item.name, version: item.version || '', author: item.author || '',
    signed: !!meta.signed, signatureKeyId: meta.keyId || '',
    targetDir, targetScope: opts.global ? 'global' : 'project',
    existing, existingVersion, files
  };
}

/** 把预览整理成终端可读的几行文本 */
function formatInstallPreview(p) {
  const kind = p.type === 'skill' ? '技能' : '插件';
  const scope = p.targetScope === 'global' ? '全局' : '当前项目';
  const lines = [];
  lines.push(`${kind} ${p.name}${p.version ? '@' + p.version : ''}${p.author ? '（作者 ' + p.author + '）' : ''} → ${scope}：${p.targetDir}`);
  const mark = { new: '+', modified: '~', unchanged: '=' };
  const counts = { new: 0, modified: 0, unchanged: 0 };
  const parts = p.files.map((f) => { counts[f.changed] = (counts[f.changed] || 0) + 1; return `${mark[f.changed] || '?'} ${f.rel} (${f.bytes}B)`; });
  lines.push(`文件 ${p.files.length} 个：新增 ${counts.new || 0} · 修改 ${counts.modified || 0} · 不变 ${counts.unchanged || 0}` + (p.existing && p.existingVersion ? ` · 已装版本 ${p.existingVersion}` : ''));
  lines.push(`完整性 SHA-256：${p.files.every(f => trust.isValidIntegrity(f.integrity)) ? '已校验通过' : '未校验'} · 签名：${p.signed ? '有效（' + p.signatureKeyId + '）' : '未签名'}`);
  if (parts.length) lines.push('  ' + parts.join('  '));
  return lines;
}

/** 从市场目录下载并安装（插件或技能） */
async function installFromCatalog(item, opts = {}) {
  if (!item || !item.name) return { ok: false, error: '市场条目缺少 name' };
  const type = opts.type || (item.type === 'skill' ? 'skill' : 'plugin');
  if (!store.safeName(item.name) || !['skill','plugin'].includes(type)) return {ok:false,error:'市场名称或类型非法'};
  const baseUrl = opts.baseUrl || rawBaseFromIndexUrl(opts.indexUrl || indexUrl(opts.config));
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, error: '当前 Node 不支持 fetch' };
  const relDir = String(item.path || (type === 'plugin' ? 'plugins/' + item.name : 'skills/' + item.name)).replace(/\\/g, '/');
  if (relDir.includes('..') || relDir.startsWith('/') || /^[a-z]+:/i.test(relDir)) return { ok: false, error: '市场条目 path 非法：' + relDir };
  let files = Array.isArray(item.files) && item.files.length ? item.files.slice() : null;
  if (!files) {
    files = type === 'plugin' ? ['apicode-plugin.json', 'index.js'] : ['SKILL.md'];
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-catalog-'));
  try {
    const downloaded = Object.create(null);
    for (const rel of files) {
      const r = String(rel).replace(/\\/g, '/');
      if (!store.safeFile(r) || r.includes('..') || r.startsWith('/') || /^[a-z]+:/i.test(r)) throw new Error('文件路径非法：' + r);
      if (Object.prototype.hasOwnProperty.call(downloaded, r)) throw new Error('文件路径重复：' + r);
      const url = baseUrl + relDir.split('/').map(encodeURIComponent).join('/') + '/' + r.split('/').map(encodeURIComponent).join('/');
      const res = await fetchImpl(url, { headers: { 'User-Agent': 'apicode-cli' }, signal: AbortSignal.timeout(opts.timeoutMs || 20000) });
      if (!res.ok) throw new Error('下载 ' + r + ' 失败：HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 2 * 1024 * 1024) throw new Error('文件过大：' + r);
      downloaded[r] = buf;
      const dest = path.join(tmp, r);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
    }

    // 1) 哈希白名单：逐文件比对 index.json 里的 SHA-256（缺失或篡改都拒绝；
    //    只有显式 allowUnverified 才允许没有哈希的旧条目，哈希不匹配永远拒绝）
    const integrityRes = trust.verifyIntegrity(item, downloaded);
    if (!integrityRes.ok) {
      if (!(integrityRes.missing && opts.allowUnverified === true)) {
        const hint = integrityRes.missing ? '；如确认信任该来源，可显式传 --allow-unverified' : '';
        throw new Error('完整性校验失败：' + integrityRes.errors.join('；') + hint);
      }
    }

    // 2) 发布者签名（条目带 signature 时必须由受信任公钥验证通过）
    const sigRes = trust.verifySignature(type, item, trust.loadTrustedKeys(opts));
    if (!sigRes.ok) throw new Error('签名校验失败：' + sigRes.error);
    if (opts.requireSignature && !sigRes.signed) throw new Error('该来源要求发布者签名，但条目没有 signature');

    // 3) 清单与索引一致（防止索引把名称/版本指向另一份 payload）
    if (type === 'plugin') {
      const mf = readPluginManifest(tmp);
      if (!mf) throw new Error('插件缺少 apicode-plugin.json');
      if (String(mf.name) !== String(item.name)) throw new Error(`插件清单 name（${mf.name}）与市场索引（${item.name}）不一致`);
      const main=String(mf.main||'index.js').replace(/^\.\//,'');
      if (!store.safeFile(main) || !Object.hasOwn(downloaded,main)) throw Error('插件 main 入口不在清单中');
      if (item.version && String(mf.version) !== String(item.version)) throw new Error(`插件清单 version（${mf.version}）与市场索引（${item.version}）不一致`);
    } else {
      const skName = skillNameOf(tmp);
      if (skName && item.name && skName.toLowerCase() !== String(item.name).toLowerCase()) throw new Error(`SKILL.md 的 name（${skName}）与市场索引（${item.name}）不一致`);
    }

    // 4) 安装前预览 + 确认（opts.confirm 可返回 false / {ok:false} 取消）
    const preview = buildInstallPreview(item, type, downloaded, opts, { signed: !!sigRes.signed, keyId: sigRes.keyId, skillName: type === 'skill' ? skillNameOf(tmp) : '' });
    if (typeof opts.onPreview === 'function') { try { opts.onPreview(preview); } catch (e) { /* 预览回调失败不影响安装 */ } }
    if (typeof opts.confirm === 'function') {
      const answer = await opts.confirm(preview);
      if (answer === false || (answer && answer.ok === false)) {
        return { ok: false, cancelled: true, error: '已取消安装', preview };
      }
    }

    const r = store.install(preview.targetDir, item, type, downloaded, opts);
    if (r.ok) {
      return Object.assign(r, {
        name: item.name, version: item.version || '', type, preview,
        integrity: integrityRes.ok, signed: !!sigRes.signed, signatureKeyId: sigRes.keyId || ''
      });
    }
    return r;
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

/** 按名称从市场索引安装（marketplace:<name> 或 hub 里点选） */
async function installFromMarketplace(name, opts = {}) {
  const want = String(name || '').trim().toLowerCase();
  if (!want) return { ok: false, error: '缺少名称' };
  const r = await fetchIndex({ force: opts.force === true, config: opts.config, url: opts.indexUrl, fetchImpl: opts.fetchImpl, cacheFile: opts.cacheFile });
  if (!r.ok) return { ok: false, error: '获取市场索引失败：' + r.error };
  if (r.stale && opts.upgrade) return {ok:false,error:'无法确认最新市场版本，保留当前安装'};
  const type = opts.type || 'plugin';
  const list = searchCatalog(r.index, '', { type });
  let item = list.find(it => String(it.name).toLowerCase() === want);
  let useType = type;
  if (!item && !opts.type) {
    const other = searchCatalog(r.index, '', { type: type === 'plugin' ? 'skill' : 'plugin' });
    item = other.find(it => String(it.name).toLowerCase() === want);
    if (item) useType = type === 'plugin' ? 'skill' : 'plugin';
  }
  if (!item) return { ok: false, error: '市场里没有「' + name + '」' };
  return installFromCatalog(item, Object.assign({}, opts, { type: useType, baseUrl: opts.baseUrl || rawBaseFromIndexUrl(opts.indexUrl || indexUrl(opts.config)) }));
}

function managedDir(name,opts={}) {
  if (!store.safeName(name)) throw Error('名称无效');
  const parent=opts.type==='skill'
    ? (opts.global ? userSkillsDir() : projectSkillsDir(opts.rootDir))
    : (opts.global ? userPluginsDir() : projectPluginsDir(opts.rootDir));
  if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) throw Error('不支持链接目录');
  return path.join(parent,name);
}

function verifyInstalled(name,opts={}) {
  return store.verify(managedDir(name,opts),opts.type || 'plugin',name);
}

function setSkillEnabled(name,enabled,opts={}) {
  return store.setSkillEnabled(managedDir(name,{...opts,type:'skill'}),enabled);
}

function bundledIndex() {
  return JSON.parse(fs.readFileSync(path.resolve(__dirname,'../marketplace/index.json'),'utf8'));
}

async function installBundled(name,opts={}) {
  const type=opts.type || 'plugin';
  const item=searchCatalog(bundledIndex(),'',{type}).find(it=>it.name===name);
  if (!item || !store.safeName(name) || item.path!==type+'s/'+name) return {ok:false,error:'随附市场没有 '+name};
  const origin='https://bundled.invalid/';
  const root=path.resolve(__dirname,'../marketplace');
  const fetchImpl=async url=>{
    const rel=decodeURIComponent(url.slice(origin.length));
    if (!url.startsWith(origin) || !store.safeFile(rel) || !rel.startsWith(item.path+'/')) throw Error('随附文件路径非法');
    const file=fs.realpathSync(path.resolve(root,rel));
    if (!file.startsWith(fs.realpathSync(root)+path.sep)) throw Error('随附文件越界');
    return {ok:true,arrayBuffer:()=>fs.readFileSync(file)};
  };
  return installFromCatalog(item,{...opts,type,fetchImpl,baseUrl:origin,bundled:true});
}

async function upgradeInstalled(name,opts={}) {
  const prior=verifyInstalled(name,opts);
  if (!prior.ok) return prior;
  const args={...opts,upgrade:true,force:true};
  return prior.source==='bundled' ? installBundled(name,args) : installFromMarketplace(name,args);
}

function installSkill(source, opts = {}) {
  if (String(source).startsWith('bundled:')) return installBundled(source.slice(8),{...opts,type:'skill'});
  if (isMarketplaceRef(source) && !opts._fromCatalog) {
    return Promise.resolve(installFromMarketplace(String(source).replace(/^(marketplace|hub|mp):/i, ''), Object.assign({}, opts, { type: 'skill' })));
  }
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
      if (!store.safeName(name)) throw Error('技能目录名称无效');
      const dest = path.join(targetRoot, name);
      if (store.receipt(dest)) throw Error('目标是市场安装的技能，请使用 skill upgrade');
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

function listInstalledSkills(rootDir, opts={}) {
  try { return require('./skills').discoverSkills({ rootDir: rootDir || process.cwd(), includeDisabled:opts.includeDisabled }); } catch (e) { return []; }
}

function removeSkill(name, opts = {}) {
  const { discoverSkills } = require('./skills');
  const all = discoverSkills({ rootDir: opts.rootDir || process.cwd(), includeDisabled:true });
  if (typeof opts.global === 'boolean') {
    const target=managedDir(name,{...opts,type:'skill'});
    if (!fs.existsSync(path.join(target,'SKILL.md')) || fs.lstatSync(target).isSymbolicLink())
      return {ok:false,error:'该作用域未安装此技能'};
    fs.rmSync(target,{recursive:true,force:true});
    return {ok:true,removed:name,dir:target};
  }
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
      if (n.startsWith('.')) continue;
      const pdir = path.join(dir, n);
      const manifest = readPluginManifest(pdir);
      if (!manifest || seen.has(manifest.name)) continue;
      const checked=fs.existsSync(path.join(pdir,store.RECEIPT)) ? store.verify(pdir,'plugin',manifest.name) : null;
      const enabled=isPluginEnabled(manifest.name) && checked?.ok!==false;
      if (!opts.includeDisabled && !enabled) continue;
      seen.add(manifest.name);
      let mod = null;
      if (enabled) try {
        const mainFile = fs.realpathSync(path.resolve(pdir, manifest.main || 'index.js'));
        if (!mainFile.startsWith(fs.realpathSync(pdir) + path.sep)) throw new Error('main 越界');
        delete require.cache[require.resolve(mainFile)];
        mod = require(mainFile);
      } catch (e) { mod = null; }
      out.push({
        name: manifest.name,
        version: manifest.version || '',
        description: manifest.description || '',
        dir: pdir,
        scope,
        enabled, integrityError:checked?.error,
        manifest,
        tools: Array.isArray(mod && mod.tools) ? mod.tools : [],
        commands: Array.isArray(mod && mod.commands) ? mod.commands : [],
        hooks: enabled && manifest.hooks && typeof manifest.hooks === 'object' ? manifest.hooks : {}
      });
    }
  }
  return out;
}

/** 安装插件（来源同技能；目录里必须有 apicode-plugin.json） */
function installPlugin(source, opts = {}) {
  if (String(source).startsWith('bundled:')) return installBundled(source.slice(8),{...opts,type:'plugin'});
  if (isMarketplaceRef(source) && !opts._fromCatalog) {
    return Promise.resolve(installFromMarketplace(String(source).replace(/^(marketplace|hub|mp):/i, ''), Object.assign({}, opts, { type: 'plugin' })));
  }
  const prep = prepareSource(source, opts);
  if (!prep.ok) return { ok: false, error: prep.error };
  try {
    const manifest = readPluginManifest(prep.dir);
    if (!manifest) return { ok: false, error: '来源里没有 apicode-plugin.json 插件清单' };
    const name = String(manifest.name).replace(/[^a-zA-Z0-9._\-]/g, '-');
    const targetRoot = opts.global ? userPluginsDir() : projectPluginsDir(opts.rootDir);
    if (!store.safeName(name)) throw Error('插件目录名称无效');
    const dest = path.join(targetRoot, name);
    if (store.receipt(dest)) throw Error('目标是市场安装的插件，请使用 plugin upgrade');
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
  for (const { dir,scope } of pluginDirs(opts.rootDir)) {
    if (typeof opts.global==='boolean' && opts.global !== (scope==='user')) continue;
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) continue;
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
  DEFAULT_INDEX_URL, DEFAULT_REPO, MARKETPLACE_BASE_PATH,
  verifyInstalled, upgradeInstalled, bundledIndex, installBundled, setSkillEnabled,
  userSkillsDir, userPluginsDir, projectSkillsDir, projectPluginsDir,
  fetchIndex, searchCatalog, prepareSource, findSkillDirs, installSkill, removeSkill, listInstalledSkills,
  readPluginManifest, loadPlugins, installPlugin, removePlugin,
  rawBaseFromIndexUrl, isMarketplaceRef, installFromCatalog, installFromMarketplace,
  buildInstallPreview, formatInstallPreview, sanitizeSkillDirName,
  readPluginState, writePluginState, isPluginEnabled, setPluginEnabled, pluginsStateFile, indexUrl
};

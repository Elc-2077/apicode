/**
 * apicode Hub —— GitHub 仓库内置插件市场（marketplace/ 目录）的浏览 / 搜索 / 下载 / 上传。
 *
 *   入口：
 *     apicode hub [search <关键字> | install <名称> | list | publish <目录> [--direct] | remove <名称>] [--type plugin|skill] [--json]
 *     apicode -hub / apicode --hub      直接进入交互式 Hub（TTY）
 *     REPL 里 /hub                      用底部选择面板浏览 / 搜索 / 安装 / 卸载
 *     REPL 里 /plugin                   选择要加载（启用）的插件、安装、打开 Hub
 *
 *   市场结构（仓库 marketplace/ 目录，由社区开发者维护，PR 只落在 marketplace/ 下，不碰 agent 本体）：
 *     marketplace/index.json                     目录索引 { plugins: [...], skills: [...] }
 *     marketplace/plugins/<name>/apicode-plugin.json + index.js + ...
 *     marketplace/skills/<name>/SKILL.md + ...
 *
 *   上传：通过 GitHub Git Data API 在一个新分支上提交（只改 marketplace/ 下的文件 + index.json），然后自动开 PR；
 *   --direct 时直接提交到主分支。Token 取自 --token、GITHUB_TOKEN / GH_TOKEN 环境变量或 ~/.api-usage-tracker/github-token。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const mk = require('./marketplace');
const trust = require('./marketplace-integrity');

const DEFAULT_BASE = 'main';
const IGNORE_PUBLISH = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.DS_Store', 'Thumbs.db']);

/* ───────────────────────── GitHub API ───────────────────────── */

function resolveToken(opts = {}) {
  if (opts.token) return String(opts.token);
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try { return fs.readFileSync(require('./paths').dataPath('github-token'), 'utf8').trim(); } catch (e) { return ''; }
}

async function gh(method, apiPath, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 不支持 fetch');
  const headers = { 'User-Agent': 'apicode-hub', Accept: 'application/vnd.github+json' };
  if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetchImpl('https://api.github.com' + apiPath, {
    method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 30000)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
  if (!res.ok) {
    const msg = (data && data.message) || ('HTTP ' + res.status);
    const err = new Error(`${method} ${apiPath} → ${res.status} ${msg}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ───────────────────────── 发布 ───────────────────────── */

function collectFiles(dir, rel, out, maxFiles, maxBytes) {
  if (out.length >= maxFiles) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of ents) {
    if (out.length >= maxFiles) return;
    if (IGNORE_PUBLISH.has(ent.name) || ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    const r = rel ? rel + '/' + ent.name : ent.name;
    if (ent.isDirectory()) { collectFiles(full, r, out, maxFiles, maxBytes); continue; }
    if (!ent.isFile()) continue;
    const st = fs.statSync(full);
    if (st.size > maxBytes) throw new Error(`文件过大（>${Math.round(maxBytes / 1024)}KB）：${r}`);
    out.push({ rel: r, full, size: st.size });
  }
}

/** 分析本地目录是插件还是技能，返回 { ok, type, name, version, description, dir, files } */
function inspectLocal(dir) {
  const abs = path.resolve(String(dir || ''));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { ok: false, error: '目录不存在：' + dir };
  const manifest = mk.readPluginManifest(abs);
  if (manifest) {
    const files = [];
    try { collectFiles(abs, '', files, 80, 512 * 1024); } catch (e) { return { ok: false, error: e.message }; }
    if (!files.some(f => f.rel === 'apicode-plugin.json')) return { ok: false, error: '缺少 apicode-plugin.json' };
    if (!files.some(f => f.rel === (manifest.main || 'index.js').replace(/^\.\//, ''))) return { ok: false, error: '缺少入口文件 ' + (manifest.main || 'index.js') };
    return {
      ok: true, type: 'plugin', name: String(manifest.name), version: String(manifest.version || '0.1.0'),
      description: String(manifest.description || ''), author: String(manifest.author || ''), tags: Array.isArray(manifest.tags) ? manifest.tags : [],
      dir: abs, files: files.map(f => f.rel)
    };
  }
  if (fs.existsSync(path.join(abs, 'SKILL.md'))) {
    const txt = fs.readFileSync(path.join(abs, 'SKILL.md'), 'utf8');
    const m = /^---\s*\n[\s\S]*?^name:\s*(.+)$/m.exec(txt);
    const d = /^---\s*\n[\s\S]*?^description:\s*(.+)$/m.exec(txt);
    const files = [];
    try { collectFiles(abs, '', files, 40, 512 * 1024); } catch (e) { return { ok: false, error: e.message }; }
    return {
      ok: true, type: 'skill', name: String(m ? m[1].trim().replace(/^["']|["']$/g, '') : path.basename(abs)), version: '1.0.0',
      description: String(d ? d[1].trim() : ''), author: '', tags: [], dir: abs, files: files.map(f => f.rel)
    };
  }
  return { ok: false, error: '目录里既没有 apicode-plugin.json 也没有 SKILL.md' };
}

/** 扫描本地可发布的插件 / 技能目录（当前目录、子目录、marketplace/ 与 examples/ 下） */
function findPublishDirs(startDir) {
  const root = path.resolve(String(startDir || process.cwd()));
  const out = [];
  const seen = new Set();
  const isPub = (dir) => fs.existsSync(path.join(dir, 'apicode-plugin.json')) || fs.existsSync(path.join(dir, 'SKILL.md'));
  const add = (dir, label) => {
    const abs = path.resolve(dir);
    if (seen.has(abs) || !isPub(abs)) return;
    seen.add(abs);
    out.push({ label: label || path.basename(abs), dir: abs });
  };
  add(root, path.basename(root) + '（当前目录）');
  const scanChildren = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      if (!ent.isDirectory() || IGNORE_PUBLISH.has(ent.name) || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (isPub(full)) { add(full, ent.name); continue; }
      if (depth > 0 && (ent.name === 'marketplace' || ent.name === 'examples' || ent.name === 'plugins' || ent.name === 'skills')) scanChildren(full, depth - 1);
    }
  };
  scanChildren(root, 2);
  return out;
}

/** 给发布面板用：inspectLocal + 每个文件的字节数 */
function inspectPublishDir(dir) {
  const info = inspectLocal(dir);
  if (!info.ok) return info;
  const sizes = {};
  try {
    const all = [];
    collectFiles(info.dir, '', all, 80, 512 * 1024);
    for (const f of all) sizes[f.rel] = f.size;
  } catch (e) { /* ignore */ }
  return Object.assign({}, info, { sizes });
}

function validateName(name, type) {
  const n = String(name || '');
  if (!/^[a-z0-9][a-z0-9._-]{1,40}$/i.test(n)) return '名称只能包含字母、数字、点、下划线、连字符（2-41 个字符）';
  return '';
}

/**
 * 发布插件 / 技能到仓库 marketplace/ 目录。
 * @param {string} dir 本地插件或技能目录
 * @param {{token?:string, repo?:string, branch?:string, direct?:boolean, message?:string, fetchImpl?:Function, basePath?:string, type?:string, name?:string}} opts
 * @returns {Promise<{ok:boolean, type?:string, name?:string, version?:string, prUrl?:string, branch?:string, commit?:string, files?:string[], error?:string}>}
 */
async function hubPublish(dir, opts = {}) {
  const info = inspectLocal(dir);
  if (!info.ok) return { ok: false, error: info.error };
  const type = opts.type === 'skill' || opts.type === 'plugin' ? opts.type : info.type;
  const name = opts.name || info.name;
  const bad = validateName(name, type);
  if (bad) return { ok: false, error: '名称不合法：' + bad };
  const token = resolveToken(opts);
  if (!token) return { ok: false, error: `缺少 GitHub Token：设置环境变量 GITHUB_TOKEN，或写入 ${require('./paths').displayDir()}/github-token，或传 --token（需要 public_repo 权限）` };
  const repo = opts.repo || process.env.APICODE_MARKETPLACE_REPO || mk.DEFAULT_REPO;
  const basePath = opts.basePath || mk.MARKETPLACE_BASE_PATH;
  const baseBranch = opts.baseBranch || DEFAULT_BASE;
  const subdir = (type === 'plugin' ? 'plugins/' : 'skills/') + name;
  const api = Object.assign({ token, fetchImpl: opts.fetchImpl }, opts);

  try {
    // 1) 基准分支 → commit → tree
    const ref = await gh('GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`, api);
    const baseCommitSha = ref.object.sha;
    const baseCommit = await gh('GET', `/repos/${repo}/git/commits/${baseCommitSha}`, api);
    const baseTreeSha = baseCommit.tree.sha;

    // 2) 读取现有 index.json（更新目录）
    let index = { schemaVersion: 1, updatedAt: '', plugins: [], skills: [] };
    let indexSha = null;
    try {
      const cur = await gh('GET', `/repos/${repo}/contents/${basePath}/index.json?ref=${encodeURIComponent(baseCommitSha)}`, api);
      if (cur && cur.content) { index = JSON.parse(Buffer.from(cur.content, 'base64').toString('utf8')); indexSha = cur.sha; }
    } catch (e) { if (e.status !== 404) throw e; }
    if (!Array.isArray(index.plugins)) index.plugins = [];
    if (!Array.isArray(index.skills)) index.skills = [];

    // 3) 本地文件 → blob（opts.files 可只发布勾选的文件）
    let localFiles = [];
    collectFiles(info.dir, '', localFiles, 80, 512 * 1024);
    if (Array.isArray(opts.files) && opts.files.length) {
      const want = new Set(opts.files.map(String));
      localFiles = localFiles.filter(f => want.has(f.rel));
    }
    if (!localFiles.length) return { ok: false, error: '没有可发布的文件' };
    if (type === 'plugin') {
      if (!localFiles.some(f => f.rel === 'apicode-plugin.json')) return { ok: false, error: '发布插件必须包含 apicode-plugin.json' };
      const mainRel = String((mk.readPluginManifest(info.dir) || {}).main || 'index.js').replace(/^\.\//, '');
      if (!localFiles.some(f => f.rel === mainRel)) return { ok: false, error: '发布插件必须包含入口文件 ' + mainRel };
    } else if (!localFiles.some(f => f.rel === 'SKILL.md')) {
      return { ok: false, error: '发布技能必须包含 SKILL.md' };
    }
    const tree = [];
    for (const f of localFiles) {
      const blob = await gh('POST', `/repos/${repo}/git/blobs`, Object.assign({}, api, { body: { content: fs.readFileSync(f.full).toString('base64'), encoding: 'base64' } }));
      tree.push({ path: `${basePath}/${subdir}/${f.rel}`, mode: '100644', type: 'blob', sha: blob.sha });
    }
    // 逐文件 SHA-256 哈希白名单（安装端强制校验）
    const integrity = trust.computeIntegrity(localFiles.map(f => ({ rel: f.rel, full: f.full })));
    const entry = {
      name, version: info.version, description: info.description,
      author: opts.author || info.author || '', tags: info.tags || [],
      path: subdir, files: localFiles.map(f => f.rel), integrity,
      updatedAt: new Date().toISOString()
    };
    // 可选发布者签名：opts.signingKey / APICODE_SIGNING_KEY（PEM 或文件路径）+ APICODE_SIGNING_KEY_ID
    const signing = opts.signingKey
      ? { key: opts.signingKey, keyId: opts.signingKeyId || opts.keyId || 'default' }
      : trust.signingConfig();
    if (signing) {
      try { entry.signature = trust.signEntry(type, entry, signing.key, signing.keyId); }
      catch (e) { return { ok: false, error: '签名失败：' + (e && e.message || e) }; }
    }
    const key = type === 'plugin' ? 'plugins' : 'skills';
    const prevIdx = index[key].findIndex(it => it && String(it.name).toLowerCase() === name.toLowerCase());
    if (prevIdx >= 0) index[key][prevIdx] = entry; else index[key].push(entry);
    index.updatedAt = new Date().toISOString();
    const indexText = JSON.stringify(index, null, 2) + '\n';
    const indexBlob = await gh('POST', `/repos/${repo}/git/blobs`, Object.assign({}, api, { body: { content: Buffer.from(indexText, 'utf8').toString('base64'), encoding: 'base64' } }));
    tree.push({ path: `${basePath}/index.json`, mode: '100644', type: 'blob', sha: indexBlob.sha });

    // 4) 新 tree + commit
    const newTree = await gh('POST', `/repos/${repo}/git/trees`, Object.assign({}, api, { body: { base_tree: baseTreeSha, tree } }));
    const msg = opts.message || `marketplace: ${prevIdx >= 0 ? 'update' : 'add'} ${type} ${name}@${info.version}`;
    const commit = await gh('POST', `/repos/${repo}/git/commits`, Object.assign({}, api, { body: { message: msg, tree: newTree.sha, parents: [baseCommitSha] } }));

    // 5) 提交到主分支（--direct）或新分支 + PR
    if (opts.direct) {
      await gh('PATCH', `/repos/${repo}/git/refs/heads/${encodeURIComponent(baseBranch)}`, Object.assign({}, api, { body: { sha: commit.sha, force: false } }));
      return { ok: true, type, name, version: info.version, commit: commit.sha, branch: baseBranch, direct: true, files: localFiles.map(f => `${basePath}/${subdir}/${f.rel}`), indexUpdated: true };
    }
    const branch = opts.branch || `marketplace/${type}/${name}-${Date.now().toString(36)}`;
    await gh('POST', `/repos/${repo}/git/refs`, Object.assign({}, api, { body: { ref: `refs/heads/${branch}`, sha: commit.sha } }));
    let prUrl = '';
    try {
      const pr = await gh('POST', `/repos/${repo}/pulls`, Object.assign({}, api, {
        body: {
          title: `marketplace: ${prevIdx >= 0 ? '更新' : '新增'}${type === 'plugin' ? '插件' : '技能'} ${name}@${info.version}`,
          head: branch, base: baseBranch,
          body: `通过 \`apicode hub publish\` 自动提交。\n\n- 类型：${type}\n- 名称：${name}\n- 版本：${info.version}\n- 目录：\`${basePath}/${subdir}\`\n- 文件：${localFiles.map(f => '`' + f.rel + '`').join('、')}\n\n只改动 \`${basePath}/\` 目录，不涉及 agent 本体。`
        }
      }));
      prUrl = pr.html_url || '';
    } catch (e) { prUrl = ''; }
    return { ok: true, type, name, version: info.version, commit: commit.sha, branch, prUrl, files: localFiles.map(f => `${basePath}/${subdir}/${f.rel}`), indexUpdated: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

/* ───────────────────────── 目录辅助 ───────────────────────── */

async function loadCatalog(opts = {}) {
  const r = await mk.fetchIndex({ force: opts.force === true, config: opts.config, url: opts.indexUrl, fetchImpl: opts.fetchImpl, cacheFile: opts.cacheFile });
  if (!r.ok) return { ok: false, error: r.error, index: null, items: [] };
  const type = opts.type === 'skill' ? 'skill' : (opts.type === 'plugin' ? 'plugin' : '');
  let items = [];
  if (type) items = mk.searchCatalog(r.index, opts.query || '', { type });
  else {
    const p = (r.index.plugins || []).map(x => Object.assign({ type: 'plugin' }, x));
    const s = (r.index.skills || []).map(x => Object.assign({ type: 'skill' }, x));
    items = mk.searchCatalog({ items: p.concat(s) }, opts.query || '', {});
  }
  // 每条附带提交时间（条目自己的 updatedAt，缺失时退回索引的 updatedAt）与来源信息
  items = items.map((it) => Object.assign({}, it, {
    updatedAt: it.updatedAt || (r.index && r.index.updatedAt) || ''
  }));
  return { ok: true, index: r.index, items, fromCache: !!r.fromCache, stale: !!r.stale };
}

/** 查询某个条目在 marketplace/ 下的最近一次 GitHub 提交（贡献者 / 提交时间 / 提交说明），失败返回 null */
async function fetchCommitInfo(item, opts = {}) {
  try {
    const repo = opts.repo || process.env.APICODE_MARKETPLACE_REPO || mk.DEFAULT_REPO;
    const basePath = opts.basePath || mk.MARKETPLACE_BASE_PATH;
    const rel = (item && item.path) || ((item && item.type === 'skill' ? 'skills/' : 'plugins/') + (item && item.name || ''));
    const data = await gh('GET', `/repos/${repo}/commits?path=${encodeURIComponent(basePath + '/' + rel)}&per_page=1`, Object.assign({}, opts, { timeoutMs: opts.timeoutMs || 6000 }));
    const c = Array.isArray(data) && data[0];
    if (!c || !c.commit) return null;
    const name = (c.commit.author && c.commit.author.name) || (c.author && c.author.login) || '';
    const login = (c.author && c.author.login) || '';
    const author = name && login && name !== login ? `${name} (@${login})` : (name || login);
    return {
      author,
      date: (c.commit.author && c.commit.author.date) || (c.commit.committer && c.commit.committer.date) || '',
      message: c.commit.message || '',
      sha: c.sha || ''
    };
  } catch (e) { return null; }
}

/** 已安装的插件 / 技能名称集合（用于 Hub 全屏界面显示安装状态） */
function installedNames(rootDir) {
  const s = installedSummary(rootDir);
  return s.plugins.map(p => p.name).concat(s.skills.map(k => k.name));
}

async function hubInstall(name, opts = {}) {
  const r = await mk.installFromMarketplace(name, opts);
  if (!r.ok) return r;
  if (opts.type !== 'skill') { try { mk.setPluginEnabled(r.name, true); } catch (e) { /* ignore */ } }
  return r;
}

function hubUninstall(name, opts = {}) {
  const p = mk.removePlugin(name, opts);
  if (p.ok) return Object.assign({ type: 'plugin' }, p);
  const s = mk.removeSkill(name, opts);
  if (s.ok) return Object.assign({ type: 'skill' }, s);
  return { ok: false, error: p.error };
}

function installedSummary(rootDir) {
  const plugins = mk.loadPlugins(rootDir, { includeDisabled: true }).map(p => ({ name: p.name, version: p.version, enabled: p.enabled, scope: p.scope, tools: p.tools.length, commands: p.commands.length }));
  let skills = [];
  try { skills = mk.listInstalledSkills(rootDir).map(s => ({ name: s.name, description: s.description || '', source: s.source })); } catch (e) { skills = []; }
  return { plugins, skills };
}

/* ───────────────────────── 交互式 CLI（apicode hub / apicode -hub） ───────────────────────── */

/** 终端 [y/N] 确认（仅 TTY 下调用） */
function promptYesNo(io, question) {
  const readline = require('readline');
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { rl.close(); } catch (e) { /* ignore */ } resolve(v); };
    const rl = readline.createInterface({ input: io.stdin, output: io.stdout, terminal: !!(io.stdin.isTTY && io.stdout.isTTY) });
    rl.once('close', () => finish(false));
    rl.question(question, (a) => finish(/^y(es)?$/i.test(String(a).trim())));
  });
}

const makePreviewInstall = (baseOpts) => async (it, o) => {
  let preview = null;
  const r = await hubInstall(it.name, Object.assign({}, baseOpts, {
    type: it.type, global: !!(o && o.global),
    confirm: async (p) => { preview = p; return false; }
  }));
  if (preview) return { ok: true, preview };
  return { ok: false, error: (r && r.error) || '无法获取安装预览' };
};

function itemLabel(it) {
  const tag = it.type === 'skill' ? '技能' : '插件';
  return `[${tag}] ${it.name}${it.version ? '@' + it.version : ''}${it.description ? ' — ' + it.description : ''}`;
}

function formatItemDetail(it) {
  const lines = [];
  lines.push(`${it.type === 'skill' ? '技能' : '插件'}：${it.name}${it.version ? ' @ ' + it.version : ''}`);
  if (it.description) lines.push('  ' + it.description);
  if (it.author) lines.push('  作者：' + it.author);
  if (Array.isArray(it.tags) && it.tags.length) lines.push('  标签：' + it.tags.join(', '));
  if (it.path) lines.push('  目录：' + it.path);
  if (Array.isArray(it.files)) lines.push('  文件：' + it.files.join(', '));
  return lines.join('\n');
}

/**
 * 运行 Hub。
 *   argv: [] 交互；['list']；['search', kw]；['install', name]；['remove', name]；['publish', dir] [--direct] [--type ...] [--json]
 */
async function runHubCli(argv = [], opts = {}) {
  const io = { stdin: opts.stdin || process.stdin, stdout: opts.stdout || process.stdout, stderr: opts.stderr || process.stderr };
  const out = (s) => io.stdout.write(String(s == null ? '' : s) + '\n');
  const err = (s) => io.stderr.write(String(s == null ? '' : s) + '\n');
  const asJson = argv.includes('--json');
  const force = argv.includes('--force') || argv.includes('-f');
  const global = argv.includes('--global') || argv.includes('-g');
  const direct = argv.includes('--direct');
  const typeIdx = argv.indexOf('--type');
  const type = typeIdx >= 0 ? argv[typeIdx + 1] : '';
  const filesIdx = argv.indexOf('--files');
  const files = filesIdx >= 0 && argv[filesIdx + 1] ? String(argv[filesIdx + 1]).split(',').map(s => s.trim()).filter(Boolean) : null;
  const yes = argv.includes('--yes') || argv.includes('-y');
  const allowUnverified = argv.includes('--allow-unverified');
  const requireSignature = argv.includes('--require-signature');
  const trustedIdx = argv.indexOf('--trusted-keys');
  let trustedKeys;
  if (trustedIdx >= 0 && argv[trustedIdx + 1]) {
    try { trustedKeys = JSON.parse(fs.readFileSync(argv[trustedIdx + 1], 'utf8')); }
    catch (e) { err('读取受信任公钥失败：' + (e && e.message || e)); return 1; }
  }
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('-')) {
      if (argv[i] === '--type' || argv[i] === '--token' || argv[i] === '--repo' || argv[i] === '--branch' || argv[i] === '--files' || argv[i] === '--trusted-keys') i++;
      continue;
    }
    positional.push(argv[i]);
  }
  const sub = (positional[0] || '').toLowerCase();
  const arg = positional.slice(1).join(' ');
  const rootDir = opts.rootDir || process.cwd();
  const baseOpts = {
    config: opts.config, indexUrl: opts.indexUrl, fetchImpl: opts.fetchImpl, cacheFile: opts.cacheFile,
    rootDir, global, token: opts.token, repo: opts.repo, type: type || undefined,
    allowUnverified, requireSignature, trustedKeys: trustedKeys || opts.trustedKeys
  };

  const printPreview = asJson ? null : (p) => { for (const line of mk.formatInstallPreview(p)) out(line); };
  const confirmInstall = yes ? null : async (p) => {
    if (!io.stdin.isTTY) return true;
    return promptYesNo(io, '确认安装到' + (p.targetScope === 'global' ? '全局' : '当前项目') + '？[y/N] ');
  };

  if (sub === 'list' || sub === 'search') {
    const r = await loadCatalog(Object.assign({}, baseOpts, { query: sub === 'search' ? arg : '', force }));
    if (!r.ok) { err('获取市场索引失败：' + r.error); return 1; }
    if (asJson) { out(JSON.stringify({ items: r.items }, null, 2)); return 0; }
    if (!r.items.length) { out(sub === 'search' ? '没有找到匹配的插件/技能。' : '市场暂时是空的。'); return 0; }
    r.items.forEach((it, i) => out(`  ${String(i + 1).padStart(2)}. ${itemLabel(it)}`));
    out(`\n共 ${r.items.length} 个条目${r.stale ? '（索引来自本地缓存）' : ''}。安装：apicode hub install <名称>`);
    return 0;
  }
  if (sub === 'install' || sub === 'add') {
    if (!arg) { err('用法：apicode hub install <名称> [--global] [--type plugin|skill] [--yes] [--allow-unverified] [--require-signature] [--trusted-keys <file>]'); return 2; }
    const r = await hubInstall(arg, Object.assign({}, baseOpts, { onPreview: printPreview, confirm: confirmInstall }));
    if (asJson) out(JSON.stringify(r, null, 2));
    else if (r.ok) out(`✅ 已安装${r.type === 'skill' ? '技能' : '插件'} ${r.name}${r.version ? '@' + r.version : ''}${r.dir ? ' → ' + r.dir : ''}${r.installed && r.installed[0] ? ' → ' + r.installed[0].dir : ''}${r.signed ? '（签名已验证）' : ''}`);
    else err('安装失败：' + r.error);
    return r.ok ? 0 : (r.cancelled ? 1 : 1);
  }
  if (sub === 'remove' || sub === 'rm' || sub === 'uninstall') {
    if (!arg) { err('用法：apicode hub remove <名称>'); return 2; }
    const r = hubUninstall(arg, baseOpts);
    if (asJson) out(JSON.stringify(r, null, 2)); else if (r.ok) out(`✅ 已卸载 ${r.removed || arg}`); else err('卸载失败：' + r.error);
    return r.ok ? 0 : 1;
  }
  if (sub === 'publish' || sub === 'upload') {
    if (!arg) { err('用法：apicode hub publish <本地插件或技能目录> [--files a,b] [--direct] [--type plugin|skill]'); return 2; }
    const r = await hubPublish(arg, Object.assign({}, baseOpts, { direct, files: files || undefined }));
    if (asJson) out(JSON.stringify(r, null, 2));
    else if (r.ok) {
      out(`✅ 已提交 ${r.type === 'plugin' ? '插件' : '技能'} ${r.name}@${r.version}`);
      if (r.prUrl) out('   PR：' + r.prUrl);
      else out('   分支：' + r.branch + (r.direct ? '（已直接提交到主分支）' : '（已推送，但自动创建 PR 失败，请到 GitHub 手动开 PR）'));
      out('   改动的文件：\n     ' + (r.files || []).join('\n     '));
    } else err('发布失败：' + r.error);
    return r.ok ? 0 : 1;
  }
  if (sub === 'installed') {
    const s = installedSummary(rootDir);
    if (asJson) { out(JSON.stringify(s, null, 2)); return 0; }
    if (!s.plugins.length && !s.skills.length) out('还没有安装任何插件或技能。');
    for (const p of s.plugins) out(`  [插件] ${p.name}${p.version ? '@' + p.version : ''} [${p.scope}] ${p.enabled ? '已启用' : '已停用'} · 工具 ${p.tools} · 命令 ${p.commands}`);
    for (const k of s.skills) out(`  [技能] ${k.name}${k.description ? ' — ' + k.description : ''} [${k.source}]`);
    return 0;
  }
  if (sub && sub !== 'browse') { err('未知子命令：' + sub + '\n用法：apicode hub [list | search <关键字> | install <名称> | remove <名称> | publish <目录> | installed]'); return 2; }

  // ── 交互模式（需要 TTY）──
  if (!io.stdin.isTTY) {
    const r = await loadCatalog(baseOpts);
    if (!r.ok) { err('获取市场索引失败：' + r.error); return 1; }
    out('apicode Hub（非交互终端，仅列出目录；用 apicode hub install <名称> 安装）');
    r.items.forEach((it, i) => out(`  ${String(i + 1).padStart(2)}. ${itemLabel(it)}`));
    return 0;
  }
  // 全屏 Hub 界面（lusion 风格）：终端尺寸与色彩满足时优先使用；--plain 强制走极简文字模式
  const hubUi = require('./hub-ui');
  const cols = Number(io.stdout.columns) || 0;
  const rowsN = Number(io.stdout.rows) || 0;
  if (io.stdout.isTTY && cols >= hubUi.MIN_W && rowsN >= hubUi.MIN_H && !argv.includes('--plain') && !opts.plain) {
    const res = await hubUi.playHub({
      out: io.stdout, inp: io.stdin, altScreen: true, type: type || undefined,
      loadCatalog: (o) => loadCatalog(Object.assign({}, baseOpts, { type: undefined, query: '', force: o && o.force === true })),
      install: (it, o) => hubInstall(it.name, Object.assign({}, baseOpts, { type: it.type, global: !!(o && o.global) })),
      previewInstall: makePreviewInstall(baseOpts),
      uninstall: (it) => hubUninstall(it.name, baseOpts),
      getInstalled: () => installedNames(rootDir),
      fetchCommit: (it) => fetchCommitInfo(it, { token: resolveToken(opts) }),
      scanPublishDirs: () => findPublishDirs(opts.publishDir || rootDir),
      inspectPublishDir: (dir) => inspectPublishDir(dir),
      publish: (dir, o) => hubPublish(dir, Object.assign({}, baseOpts, { files: o && o.files, type: o && o.type, name: o && o.name })),
      createPlugin: (o) => {
        const pc = require('./plugin-create');
        const target = path.join(opts.publishDir || rootDir, pc.normalizeName(o && o.name) || 'my-plugin');
        return pc.scaffoldPlugin(target, { name: o && o.name, type: o && o.type, template: o && o.template, description: o && o.desc, author: o && o.author });
      }
    });
    if (res && res.created) {
      out(`✅ 已创建${res.created.type === 'skill' ? '技能' : '插件'}骨架：${res.created.dir}`);
      out('   下一步：运行 apicode 进入对话，告诉我你的需求即可开始编写；完成后输入 /publish 选择发布到插件市场或自己使用');
      out(`   或直接编辑 ${res.created.files.map(f => path.join(res.created.dir, f)).join(' / ')}`);
    }
    return res && res.ok ? 0 : 1;
  }
  return hubInteractiveLoop(io, baseOpts, rootDir);
}

async function hubInteractiveLoop(io, baseOpts, rootDir) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: io.stdin, output: io.stdout, terminal: true });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));
  const out = (s) => io.stdout.write(String(s == null ? '' : s) + '\n');
  let type = baseOpts.type || '';
  let query = '';
  let force = false;
  let items = [];
  let last = null;

  const refresh = async () => {
    const r = await loadCatalog(Object.assign({}, baseOpts, { type: type || undefined, query, force }));
    force = false;
    if (!r.ok) { out('获取市场索引失败：' + r.error); items = []; return; }
    items = r.items;
  };
  const banner = () => {
    out('\n╭──────────────────────────────────────────────────────────╮');
    out('│  apicode Hub · 插件市场（GitHub: marketplace/）           │');
    out('╰──────────────────────────────────────────────────────────╯');
  };
  const show = () => {
    out(`\n当前：${type === 'skill' ? '技能' : type === 'plugin' ? '插件' : '全部'}${query ? ' · 搜索「' + query + '」' : ''} · ${items.length} 个条目`);
    if (!items.length) out('  （没有条目）');
    items.forEach((it, i) => out(`  ${String(i + 1).padStart(2)}. ${itemLabel(it)}`));
    out('\n命令：<编号> 安装 · d <编号> 详情 · s <关键字> 搜索 · t 切换 插件/技能/全部 · r 刷新 · l 查看已安装 · u <名称> 卸载 · p <目录> 发布我的插件/技能 · q 退出');
  };
  const pickItem = (n) => {
    const i = Number(n);
    return Number.isInteger(i) && i >= 1 && i <= items.length ? items[i - 1] : null;
  };

  banner();
  await refresh();
  show();
  for (;;) {
    let line;
    try { line = (await ask('\nhub> ')).trim(); } catch (e) { break; }
    if (!line) continue;
    const [cmdRaw, ...rest] = line.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const arg = rest.join(' ');
    if (cmd === 'q' || cmd === 'quit' || cmd === 'exit') break;
    if (/^\d+$/.test(cmd)) {
      const it = pickItem(cmd);
      if (!it) { out('编号超出范围'); continue; }
      const r = await hubInstall(it.name, Object.assign({}, baseOpts, {
        type: it.type,
        onPreview: (p) => { for (const l of mk.formatInstallPreview(p)) out(l); },
        confirm: async (p) => /^(y|yes)$/i.test(String(await ask('确认安装到 ' + (p.targetScope === 'global' ? '全局' : '当前项目') + '？[y/N] ')).trim())
      }));
      out(r.ok ? `✅ 已安装 ${it.name}${it.type === 'plugin' ? '（已启用，下次对话/重启生效；/plugin 可管理）' : ''}` : (r.cancelled ? '已取消安装' : '❌ 安装失败：' + r.error));
      continue;
    }
    if (cmd === 'd' || cmd === 'detail' || cmd === 'info') {
      const it = pickItem(arg) || items.find(x => String(x.name).toLowerCase() === arg.toLowerCase());
      if (!it) { out('未找到条目'); continue; }
      last = it;
      out(formatItemDetail(it));
      continue;
    }
    if (cmd === 's' || cmd === 'search') { query = arg; await refresh(); show(); continue; }
    if (cmd === 't' || cmd === 'type') { type = type === '' ? 'plugin' : type === 'plugin' ? 'skill' : ''; await refresh(); show(); continue; }
    if (cmd === 'r' || cmd === 'refresh') { force = true; await refresh(); show(); continue; }
    if (cmd === 'l' || cmd === 'installed') {
      const s = installedSummary(rootDir);
      if (!s.plugins.length && !s.skills.length) out('还没有安装任何插件或技能。');
      for (const p of s.plugins) out(`  [插件] ${p.name}${p.version ? '@' + p.version : ''} [${p.scope}] ${p.enabled ? '已启用' : '已停用'}`);
      for (const k of s.skills) out(`  [技能] ${k.name} [${k.source}]`);
      continue;
    }
    if (cmd === 'u' || cmd === 'uninstall' || cmd === 'remove') {
      if (!arg) { out('用法：u <名称>'); continue; }
      const r = hubUninstall(arg, baseOpts);
      out(r.ok ? `✅ 已卸载 ${arg}` : '❌ 卸载失败：' + r.error);
      continue;
    }
    if (cmd === 'p' || cmd === 'publish' || cmd === 'upload') {
      if (!arg) { out('用法：p <本地插件或技能目录>'); continue; }
      out('正在提交到 GitHub marketplace/ …');
      const r = await hubPublish(arg, Object.assign({}, baseOpts));
      if (r.ok) { out(`✅ 已提交 ${r.type === 'plugin' ? '插件' : '技能'} ${r.name}@${r.version}`); out(r.prUrl ? '   PR：' + r.prUrl : '   分支：' + r.branch + (r.direct ? '（已直接提交到主分支）' : '')); force = true; await refresh(); }
      else out('❌ 发布失败：' + r.error);
      continue;
    }
    if (cmd === 'i' || cmd === 'install') {
      if (!arg) { out('用法：i <名称>'); continue; }
      const it = items.find(x => String(x.name).toLowerCase() === arg.toLowerCase());
      const r = await hubInstall(arg, Object.assign({}, baseOpts, {
        type: it ? it.type : baseOpts.type,
        onPreview: (p) => { for (const l of mk.formatInstallPreview(p)) out(l); },
        confirm: async (p) => /^(y|yes)$/i.test(String(await ask('确认安装到 ' + (p.targetScope === 'global' ? '全局' : '当前项目') + '？[y/N] ')).trim())
      }));
      out(r.ok ? `✅ 已安装 ${arg}` : (r.cancelled ? '已取消安装' : '❌ 安装失败：' + r.error));
      continue;
    }
    out('未知命令。输入编号安装，或 d/s/t/r/l/u/p/q。');
  }
  rl.close();
  out('已退出 apicode Hub。');
  return 0;
}

/* ───────────────────────── REPL 面板（/hub、/plugin） ───────────────────────── */

/** /hub：用底部选择面板浏览 / 搜索 / 安装 / 卸载市场条目 */
async function runHubForUI(ui, opts = {}) {
  const rootDir = opts.rootDir || process.cwd();
  const baseOpts = { config: opts.config, indexUrl: opts.indexUrl, fetchImpl: opts.fetchImpl, cacheFile: opts.cacheFile, rootDir };
  const hasPick = typeof ui.pick === 'function';
  if (!hasPick) {
    ui.showInfo('当前界面不支持选择面板：请使用 apicode hub（或 apicode -hub）打开交互式插件市场');
    return;
  }
  let type = opts.type || '';
  let force = false;
  for (;;) {
    const r = await loadCatalog(Object.assign({}, baseOpts, { type: type || undefined, force }));
    force = false;
    if (!r.ok) { ui.showError('获取市场索引失败：' + r.error); return; }
    const items = [];
    items.push({ type: 'choice', id: 'action:type', label: `切换分类（当前：${type === 'plugin' ? '插件' : type === 'skill' ? '技能' : '全部'}）`, desc: '在 全部 / 插件 / 技能 之间切换' });
    items.push({ type: 'choice', id: 'action:refresh', label: '刷新市场索引', desc: '忽略 6 小时缓存，重新从 GitHub 拉取 marketplace/index.json' });
    items.push({ type: 'choice', id: 'action:installed', label: '查看已安装的插件 / 技能', desc: '列出本机已安装的插件（含启用状态）与技能' });
    items.push({ type: 'choice', id: 'action:publish', label: '发布我的插件 / 技能到市场', desc: '在终端运行：apicode hub publish <本地插件或技能目录>（自动提交 PR 到 GitHub marketplace/）' });
    for (const it of r.items) {
      items.push({ type: 'choice', id: 'item:' + it.type + ':' + it.name, label: itemLabel(it), desc: (it.author ? '作者 ' + it.author + ' · ' : '') + (Array.isArray(it.tags) && it.tags.length ? it.tags.join(', ') : '') + (it.files ? ' · 文件 ' + it.files.length : ''), item: it });
    }
    const picked = await ui.pick(items, `apicode Hub · 输入关键字过滤（↑↓ 选择 · 回车确认 · Esc 关闭）`);
    if (!picked) return;
    if (picked.id === 'action:type') { type = type === '' ? 'plugin' : type === 'plugin' ? 'skill' : ''; continue; }
    if (picked.id === 'action:refresh') { force = true; continue; }
    if (picked.id === 'action:installed') {
      const s = installedSummary(rootDir);
      if (!s.plugins.length && !s.skills.length) ui.showInfo('还没有安装任何插件或技能');
      for (const p of s.plugins) ui.print(chalkLine(`  [插件] ${p.name}${p.version ? '@' + p.version : ''} [${p.scope}] ${p.enabled ? '已启用' : '已停用'} · 工具 ${p.tools} · 命令 ${p.commands}`));
      for (const k of s.skills) ui.print(chalkLine(`  [技能] ${k.name}${k.description ? ' — ' + k.description : ''} [${k.source}]`));
      continue;
    }
    if (picked.id === 'action:publish') { ui.showInfo('发布：在终端运行 apicode hub publish <本地插件或技能目录> [--direct]（需要 GITHUB_TOKEN）'); continue; }
    const it = picked.item;
    if (!it) continue;
    const action = await ui.pick([
      { type: 'choice', id: 'install:project', label: '安装到当前项目（.apicode/）', desc: itemLabel(it) },
      { type: 'choice', id: 'install:global', label: `安装到全局（${require('./paths').displayDir()}/）`, desc: itemLabel(it) },
      { type: 'choice', id: 'uninstall', label: '卸载已安装的同名条目', desc: '从项目或全局目录移除' },
      { type: 'choice', id: 'back', label: '返回列表', desc: '' }
    ], formatItemDetail(it).split('\n')[0]);
    if (!action || action.id === 'back') continue;
    if (action.id === 'uninstall') {
      const u = hubUninstall(it.name, baseOpts);
      if (u.ok) ui.showInfo(`已卸载 ${it.name}`); else ui.showError(u.error);
      continue;
    }
    const global = action.id === 'install:global';
    const res = await hubInstall(it.name, Object.assign({}, baseOpts, {
      type: it.type, global,
      onPreview: (p) => { for (const l of mk.formatInstallPreview(p)) ui.print(chalkLine(l)); },
      confirm: typeof ui.confirm === 'function'
        ? async (p) => {
            const lines = mk.formatInstallPreview(p);
            const choice = await ui.confirm({ name: `安装 ${it.name}${it.version ? '@' + it.version : ''}（${global ? '全局' : '当前项目'}）`, preview: lines.slice(0, 3).join('\n') });
            return choice === 'y' || choice === 'a';
          }
        : null
    }));
    if (res.ok) ui.showInfo(`✅ 已安装${it.type === 'skill' ? '技能' : '插件'} ${it.name}${it.version ? '@' + it.version : ''}${res.signed ? '（签名已验证）' : ''}${it.type === 'plugin' ? '（已启用；下次启动生效，/plugin 可立即加载）' : ''}`);
    else if (res.cancelled) ui.showInfo('已取消安装');
    else ui.showError('安装失败：' + res.error);
  }
}

function chalkLine(s) { try { return require('chalk').gray(s); } catch (e) { return s; } }

/**
 * /hub：在 REPL 里打开全屏 Hub 界面（备用屏同屏，不挤在聊天区）。
 * ui 支持 suspend/resume 且是 TTY 时用全屏界面，结束后恢复聊天界面；否则退回底部选择面板。
 */
async function runHubFullscreen(ui, opts = {}) {
  const rootDir = opts.rootDir || process.cwd();
  const out = opts.stdout || process.stdout;
  const inp = opts.stdin || process.stdin;
  const hubUi = require('./hub-ui');
  const ansi = require('./tui/ansi');
  const cols = out.columns || 0, rows = out.rows || 0;
  const canFull = typeof ui.suspend === 'function' && typeof ui.resume === 'function' && out.isTTY && inp.isTTY &&
    ansi.colorLevel() > 0 && cols >= hubUi.MIN_W && rows >= hubUi.MIN_H;
  if (!canFull) return runHubForUI(ui, opts);
  const baseOpts = { config: opts.config, indexUrl: opts.indexUrl, fetchImpl: opts.fetchImpl, cacheFile: opts.cacheFile, rootDir };
  try { ui.suspend(); } catch (e) { /* ignore */ }
  try {
    return await hubUi.playHub({
      out, inp, altScreen: false, type: opts.type || undefined,
      loadCatalog: (o) => loadCatalog(Object.assign({}, baseOpts, { force: o && o.force === true })),
      previewInstall: makePreviewInstall(baseOpts),
      install: async (it, o) => {
        const r = await hubInstall(it.name, Object.assign({}, baseOpts, { type: it.type, global: !!(o && o.global) }));
        if (r && r.ok && it.type !== 'skill') reloadEnginePlugins(opts.engine);
        return r;
      },
      uninstall: (it) => hubUninstall(it.name, baseOpts),
      getInstalled: () => installedNames(rootDir),
      fetchCommit: (it) => fetchCommitInfo(it, { token: resolveToken(opts) }),
      scanPublishDirs: () => findPublishDirs(opts.publishDir || rootDir),
      inspectPublishDir: (dir) => inspectPublishDir(dir),
      publish: (dir, o) => hubPublish(dir, Object.assign({}, baseOpts, { files: o && o.files, type: o && o.type, name: o && o.name })),
      createPlugin: (o) => {
        const pc = require('./plugin-create');
        const target = path.join(opts.publishDir || rootDir, pc.normalizeName(o && o.name) || 'my-plugin');
        return pc.scaffoldPlugin(target, { name: o && o.name, type: o && o.type, template: o && o.template, description: o && o.desc, author: o && o.author });
      }
    });
  } finally {
    try { ui.resume(); } catch (e) { /* ignore */ }
  }
}

/** /plugin：列出已安装插件，回车启用/停用（持久化），或打开 Hub 安装 */
async function runPluginForUI(ui, opts = {}) {
  const rootDir = opts.rootDir || process.cwd();
  const hasPick = typeof ui.pick === 'function';
  if (!hasPick) {
    const list = mk.loadPlugins(rootDir, { includeDisabled: true });
    if (!list.length) { ui.showInfo('还没有安装任何插件。用 apicode hub 打开插件市场安装，或 /hub 浏览。'); return; }
    for (const p of list) ui.print(`  ${p.enabled ? '✓' : '✗'} ${p.name}${p.version ? '@' + p.version : ''} [${p.scope}] — ${p.description || ''}`);
    ui.showInfo('用法：/plugin enable <名称> | /plugin disable <名称> | /plugin install <名称> | /plugin remove <名称>');
    return;
  }
  for (;;) {
    const list = mk.loadPlugins(rootDir, { includeDisabled: true });
    const items = [];
    items.push({ type: 'choice', id: 'action:hub', label: '打开插件市场（Hub）', desc: '浏览 / 搜索 / 下载 / 安装市场里的插件与技能' });
    items.push({ type: 'choice', id: 'action:reload', label: '重新加载插件（工具 / 命令 / hooks）', desc: '应用启用状态变化，无需重启' });
    for (const p of list) {
      items.push({
        type: 'choice', id: 'toggle:' + p.name,
        label: `${p.enabled ? '✓ 已启用' : '✗ 已停用'}  ${p.name}${p.version ? '@' + p.version : ''}  [${p.scope}]`,
        desc: `${p.description || ''} · 工具 ${p.tools.length} · 命令 ${p.commands.length} · hooks ${Object.keys(p.hooks || {}).length} — 回车${p.enabled ? '停用' : '启用'}`
      });
    }
    if (!list.length) items.push({ type: 'choice', id: 'noop', label: '（还没有安装插件，先打开 Hub 安装）', desc: '' });
    const picked = await ui.pick(items, 'apicode 插件管理 · ↑↓ 选择 · 回车切换启用状态');
    if (!picked) return;
    if (picked.id === 'action:hub') { await runHubFullscreen(ui, opts); continue; }
    if (picked.id === 'action:reload') {
      const n = reloadEnginePlugins(opts.engine);
      ui.showInfo(`已重新加载插件（当前启用 ${mk.loadPlugins(rootDir).length} 个，工具 / hooks 已更新${n ? '：' + n : ''}）`);
      continue;
    }
    if (picked.id === 'noop') continue;
    if (picked.id.startsWith('toggle:')) {
      const name = picked.id.slice(7);
      const cur = mk.isPluginEnabled(name);
      mk.setPluginEnabled(name, !cur);
      const n = reloadEnginePlugins(opts.engine);
      ui.showInfo(`插件 ${name} 已${!cur ? '启用' : '停用'}${n ? '（已热加载）' : ''}；下次启动同样生效`);
    }
  }
}

/** 让当前引擎热重载插件导出的工具 / 命令 / hooks */
function reloadEnginePlugins(engine) {
  try {
    if (engine && typeof engine.reloadPlugins === 'function') return engine.reloadPlugins();
  } catch (e) { /* ignore */ }
  return '';
}

module.exports = {
  gh, resolveToken, inspectLocal, hubPublish, loadCatalog, hubInstall, hubUninstall, installedSummary,
  runHubCli, runHubForUI, runHubFullscreen, runPluginForUI, reloadEnginePlugins, formatItemDetail, itemLabel, validateName,
  fetchCommitInfo, installedNames, findPublishDirs, inspectPublishDir
};

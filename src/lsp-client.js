/**
 * 轻量 LSP 客户端：编辑文件后自动收集诊断（语法/类型错误）回灌给模型。
 *
 * 配置（config.json）：
 *   "lsp": { "enabled": true, "timeoutMs": 4000, "servers": [
 *      { "extensions": [".ts", ".tsx"], "command": "typescript-language-server", "args": ["--stdio"], "languageId": "typescript" },
 *      { "extensions": [".py"], "command": "pyright-langserver", "args": ["--stdio"], "languageId": "python" }
 *   ] }
 * 未配置 servers 时（或 config.lsp.auto !== false）会按项目语言自动探测默认语言服务器：
 *   - 只使用本机已安装的服务器（在 PATH 中能找到）；
 *   - 设置 lsp.autoInstall: true（或环境变量 APICODE_LSP_AUTO_INSTALL=1）时，缺失的 npm 服务器会自动
 *     执行 npm install -g 安装（pyright / typescript-language-server / vscode-langservers-extracted 等）。
 * 也可手动运行 `apicode lsp-install` 一次性安装项目语言对应的服务器。
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const LANG_BY_EXT = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
  '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.cc': 'cpp', '.cs': 'csharp', '.rb': 'ruby', '.php': 'php', '.json': 'json',
  '.css': 'css', '.html': 'html', '.md': 'markdown', '.yml': 'yaml', '.yaml': 'yaml', '.sh': 'shellscript'
};

/** 默认语言服务器表（按顺序匹配扩展名）；packages 为 npm 全局包名，install 为其他安装命令 */
const DEFAULT_SERVERS = [
  { name: 'typescript', extensions: ['.ts', '.tsx', '.mts', '.cts'], command: 'typescript-language-server', args: ['--stdio'], languageId: 'typescript', packages: ['typescript-language-server', 'typescript'] },
  { name: 'javascript', extensions: ['.js', '.jsx', '.mjs', '.cjs'], command: 'typescript-language-server', args: ['--stdio'], languageId: 'javascript', packages: ['typescript-language-server', 'typescript'] },
  { name: 'python', extensions: ['.py'], command: 'pyright-langserver', args: ['--stdio'], languageId: 'python', packages: ['pyright'] },
  { name: 'go', extensions: ['.go'], command: 'gopls', args: ['serve'], languageId: 'go', install: { command: 'go', args: ['install', 'golang.org/x/tools/gopls@latest'] } },
  { name: 'rust', extensions: ['.rs'], command: 'rust-analyzer', args: [], languageId: 'rust', install: { command: 'rustup', args: ['component', 'add', 'rust-analyzer'] } },
  { name: 'json', extensions: ['.json'], command: 'vscode-json-language-server', args: ['--stdio'], languageId: 'json', packages: ['vscode-langservers-extracted'] },
  { name: 'css', extensions: ['.css', '.scss', '.less'], command: 'vscode-css-language-server', args: ['--stdio'], languageId: 'css', packages: ['vscode-langservers-extracted'] },
  { name: 'html', extensions: ['.html', '.htm'], command: 'vscode-html-language-server', args: ['--stdio'], languageId: 'html', packages: ['vscode-langservers-extracted'] }
];

/** 在 PATH 中查找可执行文件（Windows 自动补 .exe/.cmd/.bat） */
function whichBin(bin, env) {
  if (!bin) return null;
  if (path.isAbsolute(bin)) { try { return fs.existsSync(bin) ? bin : null; } catch (e) { return null; } }
  const pathVar = (env || process.env).PATH || (env || process.env).Path || '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (e) { /* ignore */ }
    }
  }
  return null;
}

/** 扫描项目用到的语言（按扩展名计数，忽略依赖/构建目录） */
function detectProjectLanguages(rootDir, opts = {}) {
  const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.cache', 'coverage', '__pycache__', '.venv', 'venv']);
  const counts = {};
  const maxFiles = opts.maxFiles || 4000;
  let seen = 0;
  const stack = [path.resolve(rootDir || process.cwd())];
  while (stack.length && seen < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      if (seen >= maxFiles) break;
      if (ent.isDirectory()) { if (!IGNORE.has(ent.name)) stack.push(path.join(dir, ent.name)); continue; }
      if (!ent.isFile()) continue;
      seen++;
      const ext = path.extname(ent.name).toLowerCase();
      if (LANG_BY_EXT[ext]) counts[ext] = (counts[ext] || 0) + 1;
    }
  }
  return counts;
}

/** 根据项目语言给出默认服务器候选（未安装的也会列出，由调用方决定是否自动安装） */
function defaultServersFor(rootDir, opts = {}) {
  const counts = opts.counts || detectProjectLanguages(rootDir, opts);
  const out = [];
  const seenCmd = new Set();
  for (const srv of DEFAULT_SERVERS) {
    const used = srv.extensions.some(e => counts[e] > 0);
    if (!used) continue;
    const key = srv.command + '|' + srv.languageId;
    if (seenCmd.has(key)) continue;
    seenCmd.add(key);
    out.push({ extensions: srv.extensions, command: srv.command, args: srv.args.slice(), languageId: srv.languageId, name: srv.name, packages: srv.packages || null, install: srv.install || null });
  }
  return out;
}

/** 安装一个语言服务器（npm 全局包或自定义 install 命令） */
function installServer(srv, opts = {}) {
  const run = opts.run || ((cmd, args) => spawnSync(cmd, args, { encoding: 'utf-8', timeout: opts.timeoutMs || 180000, shell: process.platform === 'win32', windowsHide: true }));
  const attempts = [];
  if (Array.isArray(srv.packages) && srv.packages.length) attempts.push({ command: opts.npm || 'npm', args: ['install', '-g'].concat(srv.packages) });
  else if (srv.install && srv.install.command) attempts.push({ command: srv.install.command, args: srv.install.args || [] });
  if (!attempts.length) return { ok: false, installed: false, error: '该服务器没有可用的自动安装方式，请手动安装 ' + srv.command };
  const a = attempts[0];
  const r = run(a.command, a.args);
  const ok = r && r.status === 0;
  return { ok, installed: ok, command: a.command + ' ' + a.args.join(' '), error: ok ? '' : String((r && (r.stderr || r.error || r.stdout)) || '安装失败').slice(0, 500) };
}

/**
 * 计算本次实际生效的 LSP 服务器列表：
 *   - 显式配置的 servers 优先；
 *   - 未显式配置时（且 lsp.auto !== false）按项目语言自动选用本机已安装的默认服务器；
 *   - autoInstall 为真时，对缺失的默认服务器自动安装。
 */
function effectiveServers(lspConfig, rootDir, opts = {}) {
  const cfg = lspConfig || {};
  if (cfg.enabled === false) return [];
  const explicit = Array.isArray(cfg.servers) ? cfg.servers.filter(Boolean) : [];
  const autoInstall = cfg.autoInstall === true || opts.autoInstall === true || process.env.APICODE_LSP_AUTO_INSTALL === '1';
  const which = opts.which || whichBin;
  const list = explicit.slice();
  const covered = new Set();
  for (const s of list) for (const e of (Array.isArray(s.extensions) ? s.extensions : [])) covered.add(String(e).toLowerCase());
  if (cfg.auto !== false) {
    for (const srv of defaultServersFor(rootDir || process.cwd(), opts)) {
      if (srv.extensions.some(e => covered.has(e.toLowerCase()))) continue;
      if (!which(srv.command)) {
        if (!autoInstall) continue;
        const inst = installServer(srv, opts);
        if (!inst.ok || !which(srv.command)) continue;
      }
      list.push({ extensions: srv.extensions, command: srv.command, args: srv.args, languageId: srv.languageId, name: srv.name });
      for (const e of srv.extensions) covered.add(e.toLowerCase());
    }
  }
  return list;
}

function languageIdFor(file) {
  return LANG_BY_EXT[path.extname(String(file || '')).toLowerCase()] || 'plaintext';
}

function pathToUri(p) {
  let abs = path.resolve(String(p)).replace(/\\/g, '/');
  if (!abs.startsWith('/')) abs = '/' + abs;
  return 'file://' + encodeURI(abs).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

function uriToPath(uri) {
  const s = String(uri || '').replace(/^file:\/\//, '');
  let p = decodeURIComponent(s);
  if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
  return p;
}

/** 从字节流缓冲里切出完整 LSP 消息（Content-Length 帧） */
function extractMessages(buffer) {
  const messages = [];
  let buf = buffer;
  while (true) {
    const headerEnd = buf.indexOf('\r\n\r\n');
    if (headerEnd < 0) break;
    const header = buf.slice(0, headerEnd).toString('utf-8');
    const m = /content-length:\s*(\d+)/i.exec(header);
    if (!m) { buf = buf.slice(headerEnd + 4); continue; }
    const len = Number(m[1]);
    const bodyStart = headerEnd + 4;
    if (buf.length < bodyStart + len) break;
    const body = buf.slice(bodyStart, bodyStart + len).toString('utf-8');
    try { messages.push(JSON.parse(body)); } catch (e) { /* skip malformed */ }
    buf = buf.slice(bodyStart + len);
  }
  return { messages, rest: buf };
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf-8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf-8'), body]);
}

class LspClient {
  constructor(opts = {}) {
    this.command = opts.command;
    this.args = opts.args || [];
    this.cwd = opts.cwd || process.cwd();
    this.rootUri = opts.rootUri || pathToUri(this.cwd);
    this.timeoutMs = opts.timeoutMs || 4000;
    this.proc = null;
    this.seq = 0;
    this.pending = new Map();
    this.diagnostics = new Map(); // uri -> {version, items, waiters}
    this.buffer = Buffer.alloc(0);
    this.stderr = '';
    this.exited = false;
  }

  start() {
    if (this.proc) return this;
    this.proc = spawn(this.command, this.args, { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc.stdout.on('data', (chunk) => this._onData(chunk));
    this.proc.stderr.on('data', (c) => { this.stderr += c.toString('utf-8'); if (this.stderr.length > 8000) this.stderr = this.stderr.slice(-8000); });
    this.proc.on('error', () => { this.exited = true; this._rejectAll(new Error('LSP 进程启动失败')); });
    this.proc.on('exit', () => { this.exited = true; this._rejectAll(new Error('LSP 进程已退出')); });
    return this;
  }

  _rejectAll(err) {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const { messages, rest } = extractMessages(this.buffer);
    this.buffer = rest;
    for (const msg of messages) this._dispatch(msg);
  }

  _dispatch(msg) {
    if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'LSP error'));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      const p = msg.params || {};
      const entry = this.diagnostics.get(p.uri) || { items: [], waiters: [], fresh: false };
      entry.items = Array.isArray(p.diagnostics) ? p.diagnostics : [];
      entry.fresh = true;
      this.diagnostics.set(p.uri, entry);
      for (const w of entry.waiters) w(entry.items);
      entry.waiters = [];
    } else if (msg.id !== undefined && msg.method) {
      // 服务端发来的请求：统一回复 null（不支持的能力）
      this._write({ jsonrpc: '2.0', id: msg.id, result: null });
    }
  }

  _write(obj) {
    if (!this.proc || this.exited || !this.proc.stdin.writable) return;
    try { this.proc.stdin.write(frame(obj)); } catch (e) { /* ignore */ }
  }

  request(method, params, timeoutMs) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`LSP 请求超时: ${method}`)); }, timeoutMs || this.timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this._write({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }

  notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params: params || {} });
  }

  async initialize() {
    this.start();
    const res = await this.request('initialize', {
      processId: process.pid,
      rootUri: this.rootUri,
      rootPath: this.cwd,
      capabilities: {
        textDocument: { publishDiagnostics: {}, synchronization: { didSave: true } },
        workspace: {}
      },
      workspaceFolders: [{ uri: this.rootUri, name: path.basename(this.cwd) }]
    });
    this.notify('initialized', {});
    return res;
  }

  didOpen(file, text, languageId) {
    const uri = pathToUri(file);
    // fresh=false：必须等到服务端针对当前内容 publish 过一次诊断才算「最新」
    this.diagnostics.set(uri, { items: [], waiters: [], fresh: false });
    this.notify('textDocument/didOpen', { textDocument: { uri, languageId: languageId || languageIdFor(file), version: 1, text: text == null ? '' : String(text) } });
    return uri;
  }

  didChange(file, text, version) {
    const uri = pathToUri(file);
    // 常驻会话：内容变了，旧诊断立即作废，等待服务端重新 publish（避免把上一次的报错当成本次结果）
    const entry = this.diagnostics.get(uri) || { items: [], waiters: [] };
    entry.items = [];
    entry.fresh = false;
    this.diagnostics.set(uri, entry);
    this.notify('textDocument/didChange', { textDocument: { uri, version: version || 2 }, contentChanges: [{ text: text == null ? '' : String(text) }] });
    return uri;
  }

  didSave(file, text) {
    const uri = pathToUri(file);
    this.notify('textDocument/didSave', { textDocument: { uri }, ...(text != null ? { text: String(text) } : {}) });
  }

  /**
   * 等待某文件的最新诊断：
   *   - 常驻会话里 didChange 后旧诊断已作废（fresh=false），必须等到服务端针对新内容 publish 才返回；
   *   - 首次 didOpen 同理；超时返回当前已有结果（可能为空），不阻塞主流程。
   */
  waitDiagnostics(file, timeoutMs) {
    const uri = pathToUri(file);
    const entry = this.diagnostics.get(uri) || { items: [], waiters: [], fresh: false };
    this.diagnostics.set(uri, entry);
    return new Promise((resolve) => {
      let done = false;
      const finish = (items) => { if (done) return; done = true; clearTimeout(timer); resolve(items || []); };
      const timer = setTimeout(() => finish(entry.items), timeoutMs || this.timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      if (entry.fresh) { finish(entry.items); return; }
      entry.waiters.push(finish);
    });
  }

  async stop() {
    if (!this.proc || this.exited) return;
    try { await this.request('shutdown', {}, 800); } catch (e) { /* ignore */ }
    try { this.notify('exit', {}); } catch (e) { /* ignore */ }
    try { this.proc.kill(); } catch (e) { /* ignore */ }
    this.exited = true;
  }
}

function findServerFor(file, servers) {
  const ext = path.extname(String(file || '')).toLowerCase();
  for (const s of servers || []) {
    if (!s || !s.command) continue;
    const exts = Array.isArray(s.extensions) ? s.extensions : [];
    if (exts.map(x => String(x).toLowerCase()).includes(ext)) return s;
  }
  return null;
}

function formatDiagnostics(file, items) {
  if (!items || !items.length) return '';
  const lines = items.slice(0, 30).map(d => {
    const sev = ['', '错误', '警告', '信息', '提示'][d.severity || 1] || '错误';
    const pos = d.range && d.range.start ? `:${d.range.start.line + 1}:${d.range.start.character + 1}` : '';
    return `  ${path.basename(file)}${pos} [${sev}] ${d.message}`;
  });
  return `诊断（${items.length} 条${items.length > 30 ? '，仅显示前 30 条' : ''}）：\n${lines.join('\n')}`;
}

/** 对单个文件跑一次诊断：启动配置匹配的 LSP server → didOpen → 等诊断 → 关闭 */
async function collectDiagnostics(opts = {}) {
  const file = path.resolve(opts.file || '');
  const servers = (opts.servers || (opts.config && opts.config.servers) || []).filter(Boolean);
  if (opts.enabled === false || !servers.length) return { ok: true, skipped: true, diagnostics: [], text: '' };
  const srv = findServerFor(file, servers);
  if (!srv) return { ok: true, skipped: true, diagnostics: [], text: '' };
  let text = opts.text;
  if (text == null) { try { text = fs.readFileSync(file, 'utf-8'); } catch (e) { return { ok: false, error: '读取文件失败', diagnostics: [], text: '' }; } }
  const client = new LspClient({ command: srv.command, args: srv.args || [], cwd: opts.rootDir || path.dirname(file), timeoutMs: opts.timeoutMs || 4000 });
  try {
    await client.initialize();
    client.didOpen(file, text, srv.languageId);
    const items = await client.waitDiagnostics(file, opts.timeoutMs || 4000);
    return { ok: true, diagnostics: items, text: formatDiagnostics(file, items) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e), diagnostics: [], text: '' };
  } finally {
    try { await client.stop(); } catch (e) { /* ignore */ }
  }
}

module.exports = { LspClient, languageIdFor, pathToUri, uriToPath, extractMessages, frame, findServerFor, formatDiagnostics, collectDiagnostics, DEFAULT_SERVERS, whichBin, detectProjectLanguages, defaultServersFor, installServer, effectiveServers };

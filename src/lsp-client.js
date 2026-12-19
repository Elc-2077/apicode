/**
 * 轻量 LSP 客户端：编辑文件后自动收集诊断（语法/类型错误）回灌给模型。
 *
 * 配置（config.json）：
 *   "lsp": { "enabled": true, "timeoutMs": 4000, "servers": [
 *      { "extensions": [".ts", ".tsx"], "command": "typescript-language-server", "args": ["--stdio"], "languageId": "typescript" },
 *      { "extensions": [".py"], "command": "pyright-langserver", "args": ["--stdio"], "languageId": "python" }
 *   ] }
 * 未配置 servers 时不做任何事（不会自动下载/启动语言服务器）。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const LANG_BY_EXT = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
  '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.cc': 'cpp', '.cs': 'csharp', '.rb': 'ruby', '.php': 'php', '.json': 'json',
  '.css': 'css', '.html': 'html', '.md': 'markdown', '.yml': 'yaml', '.yaml': 'yaml', '.sh': 'shellscript'
};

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
      const entry = this.diagnostics.get(p.uri) || { items: [], waiters: [] };
      entry.items = Array.isArray(p.diagnostics) ? p.diagnostics : [];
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
    this.diagnostics.set(uri, { items: [], waiters: [] });
    this.notify('textDocument/didOpen', { textDocument: { uri, languageId: languageId || languageIdFor(file), version: 1, text: text == null ? '' : String(text) } });
    return uri;
  }

  didChange(file, text, version) {
    const uri = pathToUri(file);
    this.notify('textDocument/didChange', { textDocument: { uri, version: version || 2 }, contentChanges: [{ text: text == null ? '' : String(text) }] });
    return uri;
  }

  didSave(file, text) {
    const uri = pathToUri(file);
    this.notify('textDocument/didSave', { textDocument: { uri }, ...(text != null ? { text: String(text) } : {}) });
  }

  /** 等待某文件的最新诊断（收到 publishDiagnostics 即返回，超时返回已有结果） */
  waitDiagnostics(file, timeoutMs) {
    const uri = pathToUri(file);
    const entry = this.diagnostics.get(uri) || { items: [], waiters: [] };
    this.diagnostics.set(uri, entry);
    return new Promise((resolve) => {
      let done = false;
      const finish = (items) => { if (done) return; done = true; clearTimeout(timer); resolve(items || []); };
      const timer = setTimeout(() => finish(entry.items), timeoutMs || this.timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      if (entry.items && entry.items.length) { finish(entry.items); return; }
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

module.exports = { LspClient, languageIdFor, pathToUri, uriToPath, extractMessages, frame, findServerFor, formatDiagnostics, collectDiagnostics };

/**
 * 轻量 LSP 服务端（stdio，Content-Length 分帧的 JSON-RPC 2.0），供 IDE / 编辑器插件对接 apicode。
 *
 * 支持：
 *   - initialize / initialized / shutdown / exit
 *   - textDocument/didOpen / didChange / didClose（在内存中维护文档全文）
 *   - workspace/executeCommand：命令 `apicode.ask`（参数：[prompt] 或 [{prompt, files?}]）
 *     以及 `apicode.explain` / `apicode.fix`（自动带上当前活动文档或指定文件内容）
 *   - 自定义请求 `apicode/run`：{ prompt, files?: string[], cwd?: string } → { content, usage }
 *   - 服务端通知 `window/logMessage`、`textDocument/publishDiagnostics`（清空）
 *
 * 启动：apicode lsp（或 require('./src/lsp-server').startLspServer()）
 */

const path = require('path');
const { fileURLToPath } = require('url');

const SERVER_NAME = 'apicode-lsp';
const SERVER_VERSION = require('../package.json').version;

/** 创建 Content-Length 分帧的 JSON-RPC 编解码器 */
function createFramer(onMessage) {
  let buf = Buffer.alloc(0);
  return {
    feed(chunk) {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
      while (true) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const header = buf.slice(0, sep).toString('ascii');
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) { buf = buf.slice(sep + 4); continue; }
        const len = parseInt(m[1], 10);
        const start = sep + 4;
        if (buf.length < start + len) return;
        const body = buf.slice(start, start + len).toString('utf8');
        buf = buf.slice(start + len);
        let msg;
        try { msg = JSON.parse(body); } catch (e) { continue; }
        onMessage(msg);
      }
    }
  };
}

function encodeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

function uriToPath(uri) {
  try {
    if (String(uri).startsWith('file://')) return fileURLToPath(uri);
  } catch (e) { /* ignore */ }
  return String(uri || '');
}

/**
 * 创建一个 LSP 服务实例（不自动绑定 stdio，便于测试注入 input/output）。
 * @param {{input?:NodeJS.ReadableStream, output?:NodeJS.WritableStream, getEngine?:Function, cwd?:string, log?:Function}} opts
 *        getEngine(cwd) 返回已就绪的 REPLAgentEngine（或带 sendMessage 的对象），可异步。
 */
function createLspServer(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const documents = new Map();   // uri -> text
  let rootPath = opts.cwd || process.cwd();
  let shutdownRequested = false;
  let initialized = false;
  let chain = Promise.resolve();

  const send = (msg) => { try { output.write(encodeMessage(msg)); } catch (e) { /* ignore */ } };
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  const log = (message, type = 3) => notify('window/logMessage', { type, message: String(message) });

  async function ensureEngine(cwd) {
    if (typeof opts.getEngine === 'function') return await opts.getEngine(cwd || rootPath);
    // 延迟加载，避免仅做协议握手时就读配置
    const { createClient } = require('./sdk');
    const client = await createClient({ cwd: cwd || rootPath });
    return { engine: client.engine, close: client.close };
  }

  async function runPrompt(prompt, extra = {}) {
    const cwd = extra.cwd ? path.resolve(rootPath, extra.cwd) : rootPath;
    const got = await ensureEngine(cwd);
    const engine = got && got.engine ? got.engine : got;
    const prev = process.cwd();
    try { if (cwd && cwd !== prev) { try { process.chdir(cwd); } catch (e) { /* ignore */ } } } catch (e) { /* ignore */ }
    let text = '';
    try {
      const res = await engine.sendMessage(prompt, {
        onText: (t) => { text += t; },
        onNotice: (t) => log(t, 3),
        confirm: async () => false
      });
      return { content: (res && typeof res.content === 'string' && res.content) || text, usage: (res && res.usage) || null };
    } finally {
      if (cwd && cwd !== prev) { try { process.chdir(prev); } catch (e) { /* ignore */ } }
    }
  }

  function activeDocText() {
    // 取最后打开/修改的文档
    let last = null;
    for (const [uri, text] of documents) last = { uri, text };
    return last;
  }

  function buildPromptForCommand(command, args) {
    const first = Array.isArray(args) ? args[0] : args;
    const a = typeof first === 'object' && first ? first : { prompt: first == null ? '' : String(first) };
    const files = [];
    if (Array.isArray(a.files)) files.push(...a.files);
    const base = String(a.prompt || '').trim();
    if (command === 'apicode.explain' || command === 'apicode.fix') {
      const doc = activeDocText();
      const extra = files.length ? files.map(f => uriToPath(f)).join(', ') : (doc ? uriToPath(doc.uri) : '');
      const verb = command === 'apicode.explain' ? '解释下面文件的内容与作用' : '检查并修复下面文件中的问题';
      return { prompt: `${base || verb}${extra ? `：${extra}` : ''}`, files: files.length ? files.map(uriToPath) : (doc ? [uriToPath(doc.uri)] : []) };
    }
    return { prompt: base, files: files.map(uriToPath) };
  }

  async function handleRequest(msg) {
    const { id, method, params } = msg;
    if (method === 'initialize') {
      rootPath = (params && params.rootUri && uriToPath(params.rootUri)) || (params && params.rootPath) || rootPath;
      if (params && Array.isArray(params.workspaceFolders) && params.workspaceFolders[0] && params.workspaceFolders[0].uri) {
        rootPath = uriToPath(params.workspaceFolders[0].uri);
      }
      initialized = true;
      return {
        capabilities: {
          textDocumentSync: 1, // full
          executeCommandProvider: { commands: ['apicode.ask', 'apicode.explain', 'apicode.fix'] }
        },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
      };
    }
    if (method === 'shutdown') { shutdownRequested = true; return null; }
    if (method === 'workspace/executeCommand') {
      const command = params && params.command;
      if (!['apicode.ask', 'apicode.explain', 'apicode.fix'].includes(command)) {
        const err = new Error(`未知命令: ${command}`);
        err.code = -32602;
        throw err;
      }
      const { prompt, files } = buildPromptForCommand(command, params && params.arguments);
      if (!prompt) { const err = new Error('缺少提示词'); err.code = -32602; throw err; }
      const r = await runPrompt(prompt, { files });
      return r.content;
    }
    if (method === 'apicode/run') {
      const prompt = params && params.prompt;
      if (!prompt) { const err = new Error('缺少 prompt'); err.code = -32602; throw err; }
      return await runPrompt(String(prompt), { cwd: params && params.cwd, files: params && params.files });
    }
    if (method === 'textDocument/hover' || method === 'textDocument/completion') return null;
    const err = new Error(`Method not found: ${method}`);
    err.code = -32601;
    throw err;
  }

  function handleNotification(msg) {
    const { method, params } = msg;
    if (method === 'exit') {
      try { if (typeof opts.onExit === 'function') opts.onExit(); } catch (e) { /* ignore */ }
      if (opts.exitOnExit !== false) process.exit(shutdownRequested ? 0 : 1);
      return;
    }
    if (method === 'textDocument/didOpen' && params && params.textDocument) {
      documents.set(params.textDocument.uri, String(params.textDocument.text || ''));
      return;
    }
    if (method === 'textDocument/didChange' && params && params.textDocument) {
      const changes = Array.isArray(params.contentChanges) ? params.contentChanges : [];
      if (changes.length) documents.set(params.textDocument.uri, String(changes[changes.length - 1].text || ''));
      return;
    }
    if (method === 'textDocument/didClose' && params && params.textDocument) {
      documents.delete(params.textDocument.uri);
      return;
    }
    if (method === 'initialized' || method === 'workspace/didChangeConfiguration') return;
  }

  async function dispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    const isRequest = msg.id !== undefined && msg.id !== null && msg.method;
    if (isRequest) {
      try {
        const result = await handleRequest(msg);
        send({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? null : result });
      } catch (e) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: (e && e.code) || -32603, message: String((e && e.message) || e) } });
      }
      return;
    }
    if (msg.method) handleNotification(msg);
    // 客户端发来的响应（本服务端不主动发请求）忽略
  }

  const framer = createFramer((msg) => {
    // 串行处理，避免并发请求打乱引擎状态
    chain = chain.then(() => dispatch(msg)).catch(() => {});
  });
  input.on('data', (chunk) => framer.feed(chunk));

  return {
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    get documents() { return documents; },
    get rootPath() { return rootPath; },
    get initialized() { return initialized; },
    /** 测试用：直接喂入一条消息并等待处理完成 */
    async _handle(msg) { await dispatch(msg); await chain; },
    dispose() { try { input.removeAllListeners('data'); } catch (e) { /* ignore */ } }
  };
}

/** CLI 入口：apicode lsp */
function startLspServer(opts = {}) {
  const server = createLspServer(opts);
  return server;
}

module.exports = { createFramer, encodeMessage, uriToPath, createLspServer, startLspServer, SERVER_NAME, SERVER_VERSION };

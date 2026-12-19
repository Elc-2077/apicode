/**
 * 把 apicode 作为 MCP Server 暴露给其他工具（stdio，newline-delimited JSON-RPC 2.0）。
 * 启动：apicode mcp-serve [--read-only] [--auto]
 *
 * 实现方法：initialize、notifications/initialized、ping、tools/list、tools/call。
 * --read-only：只暴露只读工具（read_file/list_dir/glob/grep/read_image/load_skill/web_search/web_fetch/git_status/git_diff/git_log/git_blame/memory_search）。
 * 默认情况下写操作工具也会暴露，但调用时由调用方传入的 confirm 决定是否执行（--auto 时自动批准）。
 */

const { TOOL_SCHEMAS, executeTool } = require('./agent-tools');
const { EXTRA_SCHEMAS } = require('./tools-extra');

const PROTOCOL_VERSION = '2024-11-05';

const READ_ONLY_TOOLS = new Set([
  'read_file', 'list_dir', 'glob', 'grep', 'read_image', 'load_skill',
  'web_search', 'web_fetch', 'git_status', 'git_diff', 'git_log', 'git_blame', 'memory_search', 'task_status'
]);

function allToolSchemas() {
  const seen = new Set();
  const out = [];
  for (const t of TOOL_SCHEMAS.concat(EXTRA_SCHEMAS)) {
    if (!t || !t.name || seen.has(t.name)) continue;
    seen.add(t.name);
    out.push(t);
  }
  return out;
}

function createMcpServer(opts = {}) {
  const name = opts.name || 'apicode';
  const version = opts.version || require('../package.json').version;
  const readOnly = opts.readOnly === true;
  const schemas = (opts.tools || allToolSchemas()).filter(t => !readOnly || READ_ONLY_TOOLS.has(t.name));
  const ctxFactory = opts.ctxFactory || (() => ({
    rootDir: opts.rootDir || process.cwd(),
    mode: opts.auto ? 'auto' : (opts.mode || 'default'),
    confirm: opts.confirm || (async () => false),
    allowOutside: opts.allowOutside === true
  }));

  async function callTool(toolName, args) {
    const schema = schemas.find(t => t.name === toolName);
    if (!schema) return { content: [{ type: 'text', text: `未知工具: ${toolName}` }], isError: true };
    try {
      const ctx = ctxFactory();
      if (opts.execute) {
        const r = await opts.execute(toolName, args || {}, ctx);
        return { content: [{ type: 'text', text: String(r == null ? '' : r) }] };
      }
      const r = await executeTool(toolName, args || {}, ctx);
      const isError = typeof r === 'string' && (r.startsWith('❌') || r.startsWith('⛔'));
      return { content: [{ type: 'text', text: String(r == null ? '' : r) }], ...(isError ? { isError: true } : {}) };
    } catch (e) {
      return { content: [{ type: 'text', text: `执行 ${toolName} 出错: ${e && e.message ? e.message : e}` }], isError: true };
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    // 通知（无 id）不回复
    const isNotification = msg.id === undefined || msg.id === null;
    if (isNotification) return null;
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: (msg.params && msg.params.protocolVersion) || PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version }
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: schemas.map(t => ({ name: t.name, description: t.description || '', inputSchema: t.parameters || { type: 'object', properties: {} } }))
        });
      case 'tools/call': {
        const p = msg.params || {};
        if (!p.name) return fail(-32602, '缺少 params.name');
        return reply(await callTool(p.name, p.arguments || {}));
      }
      case 'resources/list':
        return reply({ resources: [] });
      case 'prompts/list':
        return reply({ prompts: [] });
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  }

  /** 从输入流读取 newline-delimited JSON，逐条处理并写到输出流 */
  function serve(input, output) {
    return new Promise((resolve) => {
      let buf = '';
      const send = (obj) => { try { output.write(JSON.stringify(obj) + '\n'); } catch (e) { /* ignore */ } };
      const handleLine = async (line) => {
        const s = line.trim();
        if (!s) return;
        let msg;
        try { msg = JSON.parse(s); } catch (e) { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
        if (Array.isArray(msg)) {
          for (const m of msg) { const r = await handleMessage(m); if (r) send(r); }
        } else {
          const r = await handleMessage(msg);
          if (r) send(r);
        }
      };
      let chain = Promise.resolve();
      input.on('data', (chunk) => {
        buf += chunk.toString('utf-8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          chain = chain.then(() => handleLine(line));
        }
      });
      input.on('end', () => {
        if (buf.trim()) chain = chain.then(() => handleLine(buf));
        chain.then(() => resolve());
      });
      input.on('error', () => resolve());
    });
  }

  return { name, version, tools: schemas, handleMessage, callTool, serve };
}

module.exports = { createMcpServer, allToolSchemas, READ_ONLY_TOOLS, PROTOCOL_VERSION };

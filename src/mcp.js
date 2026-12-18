/**
 * MCP（Model Context Protocol）客户端：把外部 MCP 服务（stdio 传输）的工具接入 Agent。
 *
 * 配置文件（按顺序合并，后者覆盖/补充前者）：
 *   1. ~/.api-usage-tracker/mcp.json
 *   2. ~/.api-usage-tracker/config.json 里的 mcpServers 字段
 *   3. <项目根>/.mcp.json
 * 格式与 Claude Code 一致：
 *   { "mcpServers": { "blender": { "command": "uvx", "args": ["blender-mcp"], "env": {}, "cwd": "..." } } }
 * command/args 可以是任意可执行程序或脚本（node/python/npx/uvx/…），
 * 因此任何 IDE、画图软件（Blender/GIMP）、剪辑软件、PCB 制图布线软件只要提供
 * MCP 服务或命令行/脚本接口，都可以在这里接入。
 *
 * 工具命名：mcp__<server>__<tool>（非法字符替换为 _，最长 64 字符）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const PROTOCOL_VERSION = '2024-11-05';
const INIT_TIMEOUT_MS = 20000;
const LIST_TIMEOUT_MS = 15000;
const CALL_TIMEOUT_MS = 180000;

function mcpConfigDir() {
  return path.join(os.homedir(), '.api-usage-tracker');
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    return null;
  }
}

/**
 * 合并读取 mcpServers 配置。
 * @param {string} rootDir 项目根目录
 * @param {object} [savedCfg] 已读取的 config.json（可选）
 * @returns {object} { name: { command, args, env, cwd } }
 */
function loadMcpServers(rootDir, savedCfg) {
  const merged = {};
  const add = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    const servers = obj.mcpServers && typeof obj.mcpServers === 'object' ? obj.mcpServers : obj;
    for (const [name, def] of Object.entries(servers)) {
      if (!def || typeof def !== 'object' || !def.command) continue;
      merged[name] = {
        command: String(def.command),
        args: Array.isArray(def.args) ? def.args.map(String) : [],
        env: def.env && typeof def.env === 'object' ? def.env : {},
        cwd: def.cwd ? String(def.cwd) : '',
        disabled: !!def.disabled
      };
    }
  };
  add(readJsonSafe(path.join(mcpConfigDir(), 'mcp.json')));
  add(savedCfg || readJsonSafe(path.join(mcpConfigDir(), 'config.json')));
  if (rootDir) {
    add(readJsonSafe(path.join(rootDir, '.mcp.json')));
    add(readJsonSafe(path.join(rootDir, '.apicode', 'mcp.json')));
  }
  return merged;
}

function sanitizePart(s) {
  return String(s == null ? '' : s).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function makeToolName(serverName, toolName) {
  const raw = `mcp__${sanitizePart(serverName)}__${sanitizePart(toolName)}`;
  return raw.length > 64 ? raw.slice(0, 64) : raw;
}

/** 把 MCP tools/list 的结果转成内部工具描述 */
function normalizeTools(serverName, list) {
  const out = [];
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || !t.name) continue;
    const schema = t.inputSchema && typeof t.inputSchema === 'object'
      ? t.inputSchema
      : { type: 'object', properties: {} };
    out.push({
      name: makeToolName(serverName, t.name),
      mcpName: String(t.name),
      server: serverName,
      description: `[MCP ${serverName}] ${t.description || t.name}`,
      parameters: schema
    });
  }
  return out;
}

/** 把 MCP tools/call 的 content 数组压成给模型看的文本 */
function flattenContent(result) {
  if (!result || typeof result !== 'object') return String(result == null ? '' : result);
  const parts = [];
  for (const c of Array.isArray(result.content) ? result.content : []) {
    if (!c) continue;
    if (c.type === 'text') parts.push(String(c.text == null ? '' : c.text));
    else if (c.type === 'image') parts.push(`[image ${c.mimeType || ''}${c.data ? ' base64 ' + c.data.length + ' 字符' : ''}]`);
    else if (c.type === 'resource' && c.resource) {
      const r = c.resource;
      parts.push(`[resource ${r.uri || ''}${typeof r.text === 'string' ? ']\n' + r.text : ']'}`);
    } else parts.push(JSON.stringify(c));
  }
  if (!parts.length && result.structuredContent) {
    try { parts.push(JSON.stringify(result.structuredContent)); } catch (e) { /* ignore */ }
  }
  let text = parts.join('\n');
  if (result.isError) text = '❌ MCP 工具返回错误:\n' + text;
  return text;
}

class McpClient {
  constructor(name, def, opts = {}) {
    this.name = name;
    this.def = def;
    this.rootDir = opts.rootDir || process.cwd();
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.tools = [];
    this.status = 'idle';     // idle | starting | ready | error | stopped
    this.error = null;
    this.stderrTail = '';
  }

  _spawnEnv() {
    const env = Object.assign({}, process.env, this.def.env || {});
    return env;
  }

  _send(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch (e) {
      return false;
    }
  }

  _handleLine(line) {
    const s = String(line || '').trim();
    if (!s) return;
    let msg;
    try { msg = JSON.parse(s); } catch (e) { return; }
    if (msg && msg.id != null && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
    // 服务端主动发来的通知 / 请求（如 notifications/message）这里忽略，不影响工具调用
  }

  _onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      this._handleLine(line);
    }
    if (this.buffer.length > 4 * 1024 * 1024) this.buffer = '';
  }

  request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.child) { reject(new Error('MCP 服务未启动')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时（${Math.round((timeoutMs || INIT_TIMEOUT_MS) / 1000)} 秒）`));
      }, timeoutMs || INIT_TIMEOUT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      const ok = this._send({ jsonrpc: '2.0', id, method, params: params || {} });
      if (!ok) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('写入 MCP 服务 stdin 失败'));
      }
    });
  }

  notify(method, params) {
    this._send({ jsonrpc: '2.0', method, params: params || {} });
  }

  async start() {
    if (this.status === 'starting' || this.status === 'ready') return this;
    this.status = 'starting';
    this.error = null;
    try {
      const cwd = this.def.cwd ? path.resolve(this.rootDir, this.def.cwd) : this.rootDir;
      const env = this._spawnEnv();
      const stdio = ['pipe', 'pipe', 'pipe'];
      let child;
      // Windows 上 npx / uvx / *.cmd 需要经 shell 启动；直接可执行文件（node.exe 等）不走 shell，避免参数转义问题
      const cmdStr = String(this.def.command || '');
      const needShell = process.platform === 'win32' && !/\.exe$/i.test(cmdStr);
      if (needShell) {
        const quote = (s) => {
          const t = String(s == null ? '' : s);
          return /[\s"&|<>^()%!]/.test(t) || t === '' ? '"' + t.replace(/"/g, '\\"') + '"' : t;
        };
        const line = [cmdStr, ...(this.def.args || []).map(String)].map(quote).join(' ');
        child = spawn(line, { cwd, env, shell: true, windowsHide: true, stdio });
      } else {
        child = spawn(cmdStr, (this.def.args || []).map(String), { cwd, env, windowsHide: true, stdio });
      }
      this.child = child;
      this.child.stdout.on('data', (c) => this._onData(c));
      this.child.stderr.on('data', (c) => {
        this.stderrTail = (this.stderrTail + c.toString('utf8')).slice(-2000);
      });
      this.child.on('error', (e) => { this.error = e.message; this.status = 'error'; this._rejectAll(new Error('MCP 进程错误: ' + e.message)); });
      this.child.on('exit', (code, signal) => {
        this._rejectAll(new Error(`MCP 服务已退出（code=${code}${signal ? ', signal=' + signal : ''}）`));
        if (this.status !== 'stopped') {
          this.status = 'error';
          this.error = this.error || `服务退出（code=${code ?? 'null'}）${this.stderrTail ? ': ' + this.stderrTail.trim().split('\n').slice(-1)[0] : ''}`;
        }
      });

      const init = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'apicode', version: '1.11.2' }
      }, INIT_TIMEOUT_MS);
      this.serverInfo = init && init.serverInfo ? init.serverInfo : null;
      this.notify('notifications/initialized', {});
      const listed = await this.request('tools/list', {}, LIST_TIMEOUT_MS);
      this.tools = normalizeTools(this.name, listed && listed.tools);
      this.status = 'ready';
      return this;
    } catch (e) {
      this.error = e && e.message ? e.message : String(e);
      this.status = 'error';
      this.stop();
      this.status = 'error';
      return this;
    }
  }

  _rejectAll(err) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      try { p.reject(err); } catch (e) { /* ignore */ }
      this.pending.delete(id);
    }
  }

  async callTool(toolName, args) {
    if (this.status !== 'ready') throw new Error(`MCP 服务 ${this.name} 未就绪（${this.status}${this.error ? ': ' + this.error : ''}）`);
    const res = await this.request('tools/call', { name: toolName, arguments: args && typeof args === 'object' ? args : {} }, CALL_TIMEOUT_MS);
    return flattenContent(res);
  }

  stop() {
    this._rejectAll(new Error('MCP 连接已关闭'));
    const c = this.child;
    this.child = null;
    if (this.status !== 'error') this.status = 'stopped';
    if (!c) return;
    try { c.stdin.end(); } catch (e) { /* ignore */ }
    try { c.kill(); } catch (e) { /* ignore */ }
  }
}

class McpManager {
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || process.cwd();
    this.servers = new Map();   // name -> McpClient
  }

  /**
   * 读取配置并启动所有 MCP 服务（单个失败不影响其他）。
   * @returns {Promise<{connected:number, failed:number, tools:number}>}
   */
  async startAll() {
    this.stopAll();
    this.servers.clear();
    const defs = loadMcpServers(this.rootDir);
    const jobs = [];
    for (const [name, def] of Object.entries(defs)) {
      if (def.disabled) continue;
      const client = new McpClient(name, def, { rootDir: this.rootDir });
      this.servers.set(name, client);
      jobs.push(client.start());
    }
    await Promise.all(jobs);
    let connected = 0, failed = 0, tools = 0;
    for (const c of this.servers.values()) {
      if (c.status === 'ready') { connected++; tools += c.tools.length; }
      else if (c.status === 'error') failed++;
    }
    return { connected, failed, tools };
  }

  stopAll() {
    for (const c of this.servers.values()) {
      try { c.stop(); } catch (e) { /* ignore */ }
    }
  }

  /** 当前所有可用 MCP 工具（内部格式：name/mcpName/server/description/parameters） */
  listTools() {
    const out = [];
    for (const c of this.servers.values()) {
      if (c.status === 'ready') out.push(...c.tools);
    }
    return out;
  }

  /** OpenAI / Anthropic 工具 schema 的公共描述（name/description/parameters） */
  toolSchemas() {
    return this.listTools().map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters || { type: 'object', properties: {} }
    }));
  }

  hasTool(name) {
    return this.listTools().some(t => t.name === name);
  }

  /** 调用 mcp__server__tool 形式的工具 */
  async call(name, args) {
    for (const c of this.servers.values()) {
      if (c.status !== 'ready') continue;
      const t = c.tools.find(x => x.name === name);
      if (t) return c.callTool(t.mcpName, args);
    }
    return `❌ 未找到 MCP 工具 ${name}（可能服务未连接或工具列表已变化，可输入 /mcp 查看）`;
  }

  /** 状态清单（给 /mcp 命令展示） */
  status() {
    const list = [];
    for (const [name, c] of this.servers.entries()) {
      list.push({
        name,
        status: c.status,
        error: c.error || '',
        command: c.def.command,
        args: c.def.args || [],
        tools: c.tools.map(t => ({ name: t.mcpName, tool: t.name, description: t.description })),
        serverInfo: c.serverInfo || null
      });
    }
    return list;
  }
}

module.exports = {
  PROTOCOL_VERSION,
  McpClient,
  McpManager,
  loadMcpServers,
  makeToolName,
  normalizeTools,
  flattenContent
};

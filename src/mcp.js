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
      if (!def || typeof def !== 'object') continue;
      // 远程传输：HTTP（Streamable HTTP）或 SSE，配置里给 url 即可
      if (def.url || /^(http|sse)$/i.test(String(def.type || ''))) {
        if (!def.url) continue;
        const t = String(def.type || 'http').toLowerCase();
        merged[name] = {
          url: String(def.url),
          type: t === 'sse' ? 'sse' : 'http',
          headers: def.headers && typeof def.headers === 'object' ? def.headers : {},
          token: def.token ? String(def.token) : '',
          oauth: def.oauth && typeof def.oauth === 'object' ? def.oauth : null,
          disabled: !!def.disabled
        };
        continue;
      }
      if (!def.command) continue;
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

/** 解析 SSE 文本流（供 HTTP 响应流与 SSE 传输共用） */
function createSseParser(onEvent) {
  let buf = '';
  let event = 'message';
  let dataLines = [];
  const dispatch = () => {
    if (dataLines.length) onEvent(event, dataLines.join('\n'));
    event = 'message';
    dataLines = [];
  };
  return {
    feed(chunk) {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') { dispatch(); continue; }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    },
    end() { if (buf.trim()) { const l = buf.trim(); if (l.startsWith('data:')) dataLines.push(l.slice(5).replace(/^ /, '')); } dispatch(); }
  };
}

/** OAuth：发现受保护资源的授权服务器元数据（RFC 9728 / RFC 8414） */
async function discoverOAuthMetadata(serverUrl, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  let u;
  try { u = new URL(serverUrl); } catch (e) { return null; }
  const tryJson = async (url) => {
    try {
      const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
      if (!res || !res.ok) return null;
      return await res.json();
    } catch (e) { return null; }
  };
  const candidates = [];
  if (opts.resourceMetadataUrl) candidates.push(opts.resourceMetadataUrl);
  candidates.push(`${u.origin}/.well-known/oauth-protected-resource`);
  if (u.pathname && u.pathname !== '/') candidates.push(`${u.origin}/.well-known/oauth-protected-resource${u.pathname.replace(/\/+$/, '')}`);
  let authServer = null;
  for (const c of candidates) {
    const j = await tryJson(c);
    if (!j) continue;
    if (Array.isArray(j.authorization_servers) && j.authorization_servers[0]) { authServer = String(j.authorization_servers[0]); break; }
    if (j.token_endpoint) return { tokenEndpoint: j.token_endpoint, authorizationEndpoint: j.authorization_endpoint || '', registrationEndpoint: j.registration_endpoint || '' };
  }
  const asBase = authServer ? authServer.replace(/\/+$/, '') : u.origin;
  const meta = await tryJson(`${asBase}/.well-known/oauth-authorization-server`) || await tryJson(`${asBase}/.well-known/openid-configuration`);
  if (meta && meta.token_endpoint) return { tokenEndpoint: meta.token_endpoint, authorizationEndpoint: meta.authorization_endpoint || '', registrationEndpoint: meta.registration_endpoint || '' };
  return null;
}

/**
 * 获取 OAuth access token。
 * 支持：静态 token（oauth.token）、client_credentials、refresh_token；tokenUrl 可省略并自动发现。
 */
async function getOAuthToken(def, opts = {}) {
  const o = (def && def.oauth) || {};
  const cache = opts.cache || def;
  if (o.token) return String(o.token);
  if (cache && cache._oauthToken && cache._oauthToken.token && (!cache._oauthToken.expiresAt || cache._oauthToken.expiresAt > Date.now() + 60000)) return cache._oauthToken.token;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 不支持 fetch，无法进行 OAuth 认证');
  let tokenUrl = o.tokenUrl || o.tokenEndpoint || '';
  if (!tokenUrl && o.discover !== false && def && def.url) {
    const meta = await discoverOAuthMetadata(def.url, { fetchImpl, resourceMetadataUrl: o.resourceMetadataUrl });
    if (meta) tokenUrl = meta.tokenEndpoint;
  }
  if (!tokenUrl) throw new Error('OAuth 配置缺少 tokenUrl（且无法自动发现 token_endpoint）');
  const grant = o.grantType || (o.refreshToken ? 'refresh_token' : 'client_credentials');
  const params = new URLSearchParams();
  params.set('grant_type', grant);
  if (grant === 'refresh_token') {
    params.set('refresh_token', String(o.refreshToken || ''));
    if (o.clientId) params.set('client_id', String(o.clientId));
  } else {
    params.set('client_id', String(o.clientId || ''));
    params.set('client_secret', String(o.clientSecret || ''));
  }
  if (o.scope) params.set('scope', String(o.scope));
  if (o.resource || (def && def.url)) params.set('resource', String(o.resource || def.url));
  const headers = Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, o.headers || {});
  if (o.basicAuth && o.clientId) headers.Authorization = 'Basic ' + Buffer.from(`${o.clientId}:${o.clientSecret || ''}`).toString('base64');
  const res = await fetchImpl(tokenUrl, { method: 'POST', headers, body: params.toString() });
  if (!res || !res.ok) throw new Error(`OAuth token 请求失败：HTTP ${res ? res.status : '?'}`);
  const data = await res.json();
  if (!data || !data.access_token) throw new Error('OAuth token 响应缺少 access_token');
  const tok = { token: String(data.access_token), expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : 0 };
  if (cache) cache._oauthToken = tok;
  return tok.token;
}

/** 把 MCP resources/read 的结果压成文本 */
function flattenResource(result) {
  const parts = [];
  for (const c of (result && Array.isArray(result.contents) ? result.contents : [])) {
    if (!c) continue;
    if (typeof c.text === 'string') parts.push(`[${c.uri || ''}${c.mimeType ? ' · ' + c.mimeType : ''}]\n${c.text}`);
    else if (c.blob) parts.push(`[${c.uri || ''} 二进制资源 ${c.mimeType || ''}，base64 ${c.blob.length} 字符]`);
  }
  return parts.join('\n\n') || '(资源为空)';
}

/** 把 MCP prompts/get 的结果压成文本 */
function flattenPrompt(result) {
  const parts = [];
  if (result && result.description) parts.push(result.description);
  for (const m of (result && Array.isArray(result.messages) ? result.messages : [])) {
    if (!m) continue;
    const role = m.role || 'user';
    const c = m.content;
    if (c && typeof c === 'object') {
      if (c.type === 'text') parts.push(`[${role}] ${c.text || ''}`);
      else if (c.type === 'resource' && c.resource) parts.push(`[${role}] [resource ${c.resource.uri || ''}] ${c.resource.text || ''}`);
      else parts.push(`[${role}] ${JSON.stringify(c)}`);
    } else parts.push(`[${role}] ${String(c == null ? '' : c)}`);
  }
  return parts.join('\n') || '(提示词为空)';
}

/**
 * 远程 MCP 客户端：支持 Streamable HTTP（POST JSON / SSE 响应流）与旧版 SSE 传输（GET 事件流 + POST endpoint）。
 * 额外支持 resources / prompts / sampling（服务端向客户端发起的 sampling/createMessage 请求）/ OAuth。
 */
class McpRemoteClient {
  constructor(name, def, opts = {}) {
    this.name = name;
    this.def = def;
    this.transport = String(def.type || 'http').toLowerCase() === 'sse' ? 'sse' : 'http';
    this.url = String(def.url || '');
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    this.resources = [];
    this.prompts = [];
    this.status = 'idle';
    this.error = null;
    this.serverInfo = null;
    this.capabilities = {};
    this.sessionId = null;
    this.endpoint = null;
    this.abort = null;
    this.samplingHandler = opts.samplingHandler || null;
    this._sseAbort = null;
  }

  async _authHeaders(extra) {
    const h = Object.assign({}, extra || {});
    for (const [k, v] of Object.entries(this.def.headers || {})) h[k] = String(v);
    let token = this.def.token || this.def.apiKey || process.env['APICODE_MCP_TOKEN_' + String(this.name).toUpperCase().replace(/[^A-Z0-9]/g, '_')] || '';
    if (!token && this.def.oauth) {
      try { token = await getOAuthToken(this.def, { fetchImpl: this.fetchImpl, cache: this }); } catch (e) { if (!this.def.headers || !this.def.headers.Authorization) throw e; }
    }
    if (!token && this.def.auth && this.def.auth.token) token = this.def.auth.token;
    if (token) h.Authorization = /^bearer /i.test(token) ? token : 'Bearer ' + token;
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    return h;
  }

  _settle(msg) {
    if (!msg || msg.id == null) return false;
    const p = this.pending.get(msg.id);
    if (!p) return false;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else p.resolve(msg.result);
    return true;
  }

  _rejectAll(err) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      try { p.reject(err); } catch (e) { /* ignore */ }
      this.pending.delete(id);
    }
  }

  async _handleMessage(data) {
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    const list = Array.isArray(msg) ? msg : [msg];
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      if (m.id != null && (m.result !== undefined || m.error !== undefined)) { this._settle(m); continue; }
      if (m.method && m.id != null) await this._handleServerRequest(m);
    }
  }

  async _sendRaw(obj) {
    try {
      if (this.transport === 'sse') {
        if (!this.endpoint) return false;
        const headers = await this._authHeaders({ 'Content-Type': 'application/json' });
        await this.fetchImpl(this.endpoint, { method: 'POST', headers, body: JSON.stringify(obj) });
        return true;
      }
      const headers = await this._authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
      await this.fetchImpl(this.url, { method: 'POST', headers, body: JSON.stringify(obj) });
      return true;
    } catch (e) { return false; }
  }

  async _handleServerRequest(msg) {
    const reply = (result, error) => this._sendRaw(Object.assign({ jsonrpc: '2.0', id: msg.id }, error ? { error } : { result }));
    try {
      if (msg.method === 'sampling/createMessage') {
        if (typeof this.samplingHandler !== 'function') return await reply(null, { code: -32601, message: 'sampling 未配置处理器（可在 config.json 的 samplingHandler 中提供）' });
        const r = await this.samplingHandler(msg.params || {}, this);
        return await reply(r);
      }
      if (msg.method === 'roots/list') {
        const root = 'file://' + process.cwd().replace(/\\/g, '/');
        return await reply({ roots: [{ uri: root, name: 'cwd' }] });
      }
      if (msg.method === 'ping') return await reply({});
      return await reply(null, { code: -32601, message: 'Method not found: ' + msg.method });
    } catch (e) {
      return await reply(null, { code: -32000, message: String((e && e.message) || e) });
    }
  }

  async _connectSse() {
    if (typeof this.fetchImpl !== 'function') throw new Error('当前 Node 不支持 fetch，无法使用 SSE 传输');
    const ctrl = new AbortController();
    this._sseAbort = ctrl;
    const headers = await this._authHeaders({ Accept: 'text/event-stream' });
    const res = await this.fetchImpl(this.url, { method: 'GET', headers, signal: ctrl.signal });
    if (!res || !res.ok || !res.body) throw new Error(`SSE 连接失败：HTTP ${res ? res.status : '?'}`);
    let resolveEp, rejectEp;
    const epReady = new Promise((res2, rej2) => { resolveEp = res2; rejectEp = rej2; });
    this._epReady = epReady;
    const parser = createSseParser((event, data) => {
      if (event === 'endpoint') {
        try { this.endpoint = new URL(data.trim(), this.url).toString(); resolveEp(this.endpoint); } catch (e) { rejectEp(new Error('SSE endpoint 地址无效: ' + data)); }
      } else if (event === 'message' || !event) {
        this._handleMessage(data);
      }
    });
    const reader = res.body.getReader ? res.body.getReader() : null;
    if (!reader) throw new Error('SSE 响应不支持流式读取');
    const dec = new TextDecoder();
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.feed(dec.decode(value, { stream: true }));
        }
        parser.end();
      } catch (e) { /* aborted / closed */ }
      this._rejectAll(new Error('MCP SSE 连接已断开'));
    })();
    let timer = null;
    await Promise.race([
      epReady,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('等待 SSE endpoint 超时')), INIT_TIMEOUT_MS); if (timer.unref) timer.unref(); })
    ]).finally(() => { if (timer) clearTimeout(timer); });
  }

  async _httpPost(body, timeoutMs, retried) {
    const headers = await this._authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeoutMs || INIT_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    try {
      const res = await this.fetchImpl(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
      const sid = res.headers && typeof res.headers.get === 'function' ? res.headers.get('mcp-session-id') : null;
      if (sid) this.sessionId = sid;
      if (res.status === 401 && this.def.oauth && !retried) {
        this._oauthToken = null; this.def._oauthToken = null;
        return await this._httpPost(body, timeoutMs, true);
      }
      if (res.status === 202 || res.status === 204) return null;
      const ct = (res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '') || '';
      if (!res.ok) {
        let txt = '';
        try { txt = await res.text(); } catch (e) { /* ignore */ }
        throw new Error(`HTTP ${res.status}${txt ? ': ' + txt.slice(0, 300) : ''}`);
      }
      if (ct.includes('text/event-stream') && res.body && res.body.getReader) {
        const wantId = body && body.id;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let found = null;
        const parser = createSseParser((event, data) => {
          if (found) return;
          let msg;
          try { msg = JSON.parse(data); } catch (e) { return; }
          const list = Array.isArray(msg) ? msg : [msg];
          for (const m of list) {
            if (!m || typeof m !== 'object') continue;
            if (m.id != null && (m.result !== undefined || m.error !== undefined) && m.id === wantId) { found = m; return; }
            if (m.method && m.id != null) this._handleServerRequest(m);
            else if (m.id != null && (m.result !== undefined || m.error !== undefined)) this._settle(m);
          }
        });
        while (!found) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.feed(dec.decode(value, { stream: true }));
        }
        parser.end();
        try { reader.cancel(); } catch (e) { /* ignore */ }
        return found;
      }
      const text = await res.text();
      if (!text.trim()) return null;
      try { return JSON.parse(text); } catch (e) { throw new Error('MCP 响应不是合法 JSON'); }
    } finally {
      clearTimeout(timer);
    }
  }

  _transmit(body, timeoutMs) {
    if (this.transport === 'sse') {
      if (!this.endpoint) return Promise.reject(new Error('MCP SSE 连接尚未就绪'));
      return this._authHeaders({ 'Content-Type': 'application/json' }).then(async (headers) => {
        const res = await this.fetchImpl(this.endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return null;
      });
    }
    return this._httpPost(body, timeoutMs, false);
  }

  request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (typeof this.fetchImpl !== 'function') { reject(new Error('当前 Node 不支持 fetch，无法使用 HTTP/SSE MCP 传输')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 超时（${Math.round((timeoutMs || INIT_TIMEOUT_MS) / 1000)} 秒）`));
      }, timeoutMs || INIT_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      const body = { jsonrpc: '2.0', id, method, params: params || {} };
      this._transmit(body, timeoutMs).then((msg) => {
        if (msg) this._settle(msg);
      }).catch((e) => {
        const p = this.pending.get(id);
        if (p) { this.pending.delete(id); clearTimeout(p.timer); reject(e); }
      });
    });
  }

  notify(method, params) {
    const body = { jsonrpc: '2.0', method, params: params || {} };
    this._transmit(body).catch(() => {});
  }

  async start() {
    if (this.status === 'starting' || this.status === 'ready') return this;
    this.status = 'starting';
    this.error = null;
    try {
      if (typeof this.fetchImpl !== 'function') throw new Error('当前 Node 不支持 fetch，无法使用 HTTP/SSE MCP 传输');
      if (!this.url) throw new Error('MCP HTTP/SSE 服务缺少 url');
      if (this.transport === 'sse') await this._connectSse();
      const init = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { sampling: {}, roots: {} },
        clientInfo: { name: 'apicode', version: '1.12.0' }
      }, INIT_TIMEOUT_MS);
      this.serverInfo = init && init.serverInfo ? init.serverInfo : null;
      this.capabilities = (init && init.capabilities) || {};
      this.notify('notifications/initialized', {});
      const listed = await this.request('tools/list', {}, LIST_TIMEOUT_MS);
      this.tools = normalizeTools(this.name, listed && listed.tools);
      if (this.capabilities.resources) {
        try { const r = await this.request('resources/list', {}, LIST_TIMEOUT_MS); this.resources = (r && Array.isArray(r.resources)) ? r.resources : []; } catch (e) { /* ignore */ }
      }
      if (this.capabilities.prompts) {
        try { const p = await this.request('prompts/list', {}, LIST_TIMEOUT_MS); this.prompts = (p && Array.isArray(p.prompts)) ? p.prompts : []; } catch (e) { /* ignore */ }
      }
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

  async callTool(toolName, args) {
    if (this.status !== 'ready') throw new Error(`MCP 服务 ${this.name} 未就绪（${this.status}${this.error ? ': ' + this.error : ''}）`);
    const res = await this.request('tools/call', { name: toolName, arguments: args && typeof args === 'object' ? args : {} }, CALL_TIMEOUT_MS);
    return flattenContent(res);
  }

  async listResources() {
    const r = await this.request('resources/list', {}, LIST_TIMEOUT_MS);
    this.resources = (r && Array.isArray(r.resources)) ? r.resources : [];
    return this.resources;
  }

  async readResource(uri) {
    if (this.status !== 'ready') throw new Error(`MCP 服务 ${this.name} 未就绪`);
    const res = await this.request('resources/read', { uri: String(uri || '') }, CALL_TIMEOUT_MS);
    return flattenResource(res);
  }

  async listPrompts() {
    const r = await this.request('prompts/list', {}, LIST_TIMEOUT_MS);
    this.prompts = (r && Array.isArray(r.prompts)) ? r.prompts : [];
    return this.prompts;
  }

  async getPrompt(name, args) {
    if (this.status !== 'ready') throw new Error(`MCP 服务 ${this.name} 未就绪`);
    const res = await this.request('prompts/get', { name: String(name || ''), arguments: args && typeof args === 'object' ? args : {} }, CALL_TIMEOUT_MS);
    return flattenPrompt(res);
  }

  stop() {
    this._rejectAll(new Error('MCP 连接已关闭'));
    if (this._sseAbort) { try { this._sseAbort.abort(); } catch (e) { /* ignore */ } this._sseAbort = null; }
    this.endpoint = null;
    this.sessionId = null;
    if (this.status !== 'error') this.status = 'stopped';
  }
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
    this.serverInfo = null;
    this.capabilities = {};
    this.resources = [];
    this.prompts = [];
    this.samplingHandler = opts.samplingHandler || null;
  }

  async _handleServerRequest(msg) {
    const reply = (result, error) => { this._send(Object.assign({ jsonrpc: '2.0', id: msg.id }, error ? { error } : { result })); };
    try {
      if (msg.method === 'sampling/createMessage') {
        if (typeof this.samplingHandler !== 'function') return reply(null, { code: -32601, message: 'sampling 未配置处理器' });
        const r = await this.samplingHandler(msg.params || {}, this);
        return reply(r);
      }
      if (msg.method === 'roots/list') return reply({ roots: [{ uri: 'file://' + process.cwd().replace(/\\/g, '/'), name: 'cwd' }] });
      if (msg.method === 'ping') return reply({});
      return reply(null, { code: -32601, message: 'Method not found: ' + msg.method });
    } catch (e) {
      return reply(null, { code: -32000, message: String((e && e.message) || e) });
    }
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
      return;
    }
    // 服务端主动发来的请求（sampling/createMessage、roots/list、ping 等）
    if (msg && msg.method && msg.id != null) this._handleServerRequest(msg);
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
        capabilities: { sampling: {}, roots: {} },
        clientInfo: { name: 'apicode', version: '1.12.0' }
      }, INIT_TIMEOUT_MS);
      this.serverInfo = init && init.serverInfo ? init.serverInfo : null;
      this.capabilities = (init && init.capabilities) || {};
      this.notify('notifications/initialized', {});
      const listed = await this.request('tools/list', {}, LIST_TIMEOUT_MS);
      this.tools = normalizeTools(this.name, listed && listed.tools);
      if (this.capabilities.resources) {
        try { const r = await this.request('resources/list', {}, LIST_TIMEOUT_MS); this.resources = (r && Array.isArray(r.resources)) ? r.resources : []; } catch (e) { /* ignore */ }
      }
      if (this.capabilities.prompts) {
        try { const p = await this.request('prompts/list', {}, LIST_TIMEOUT_MS); this.prompts = (p && Array.isArray(p.prompts)) ? p.prompts : []; } catch (e) { /* ignore */ }
      }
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

  async listResources() {
    const r = await this.request('resources/list', {}, LIST_TIMEOUT_MS);
    this.resources = (r && Array.isArray(r.resources)) ? r.resources : [];
    return this.resources;
  }

  async readResource(uri) {
    if (this.status !== 'ready') throw new Error(`MCP 服务 ${this.name} 未就绪`);
    const res = await this.request('resources/read', { uri: String(uri || '') }, CALL_TIMEOUT_MS);
    return flattenResource(res);
  }

  async listPrompts() {
    const r = await this.request('prompts/list', {}, LIST_TIMEOUT_MS);
    this.prompts = (r && Array.isArray(r.prompts)) ? r.prompts : [];
    return this.prompts;
  }

  async getPrompt(name, args) {
    if (this.status !== 'ready') throw new Error(`MCP 服务 ${this.name} 未就绪`);
    const res = await this.request('prompts/get', { name: String(name || ''), arguments: args && typeof args === 'object' ? args : {} }, CALL_TIMEOUT_MS);
    return flattenPrompt(res);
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
    this.servers = new Map();   // name -> McpClient | McpRemoteClient
    this.samplingHandler = opts.samplingHandler || null;
    this.fetchImpl = opts.fetchImpl || null;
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
      const client = def.url
        ? new McpRemoteClient(name, def, { rootDir: this.rootDir, samplingHandler: this.samplingHandler, fetchImpl: this.fetchImpl || undefined })
        : new McpClient(name, def, { rootDir: this.rootDir, samplingHandler: this.samplingHandler });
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

  /** 由 resources / prompts 能力派生的工具（list_resources / read_resource / list_prompts / get_prompt） */
  _syntheticTools(c) {
    const out = [];
    const caps = c.capabilities || {};
    if (caps.resources) {
      out.push({ name: makeToolName(c.name, 'list_resources'), synthetic: 'list_resources', mcpName: 'list_resources', server: c.name, description: `[MCP ${c.name}] 列出该服务提供的 resources`, parameters: { type: 'object', properties: {} } });
      out.push({ name: makeToolName(c.name, 'read_resource'), synthetic: 'read_resource', mcpName: 'read_resource', server: c.name, description: `[MCP ${c.name}] 读取指定 URI 的 resource 内容`, parameters: { type: 'object', properties: { uri: { type: 'string', description: '资源 URI' } }, required: ['uri'] } });
    }
    if (caps.prompts) {
      out.push({ name: makeToolName(c.name, 'list_prompts'), synthetic: 'list_prompts', mcpName: 'list_prompts', server: c.name, description: `[MCP ${c.name}] 列出该服务提供的 prompts`, parameters: { type: 'object', properties: {} } });
      out.push({ name: makeToolName(c.name, 'get_prompt'), synthetic: 'get_prompt', mcpName: 'get_prompt', server: c.name, description: `[MCP ${c.name}] 获取指定 prompt 的渲染结果`, parameters: { type: 'object', properties: { name: { type: 'string', description: 'prompt 名称' }, arguments: { type: 'object', description: 'prompt 参数' } }, required: ['name'] } });
    }
    return out;
  }

  /** 当前所有可用 MCP 工具（内部格式：name/mcpName/server/description/parameters） */
  listTools() {
    const out = [];
    for (const c of this.servers.values()) {
      if (c.status === 'ready') out.push(...c.tools, ...this._syntheticTools(c));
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
      const syn = this._syntheticTools(c).find(x => x.name === name);
      if (syn) return this._callSynthetic(c, syn.synthetic, args || {});
    }
    return `❌ 未找到 MCP 工具 ${name}（可能服务未连接或工具列表已变化，可输入 /mcp 查看）`;
  }

  async _callSynthetic(c, kind, args) {
    try {
      if (kind === 'list_resources') {
        const list = await c.listResources();
        if (!list.length) return `（MCP ${c.name} 没有可用 resources）`;
        return list.map(r => `- ${r.uri}${r.name ? ' · ' + r.name : ''}${r.mimeType ? ' (' + r.mimeType + ')' : ''}${r.description ? ' — ' + r.description : ''}`).join('\n');
      }
      if (kind === 'read_resource') return await c.readResource(args.uri);
      if (kind === 'list_prompts') {
        const list = await c.listPrompts();
        if (!list.length) return `（MCP ${c.name} 没有可用 prompts）`;
        return list.map(p => `- ${p.name}${p.description ? ' — ' + p.description : ''}${Array.isArray(p.arguments) && p.arguments.length ? '（参数：' + p.arguments.map(a => a.name + (a.required ? '*' : '')).join(', ') + '）' : ''}`).join('\n');
      }
      if (kind === 'get_prompt') return await c.getPrompt(args.name, args.arguments || {});
      return `未知的 MCP 资源操作: ${kind}`;
    } catch (e) {
      return `❌ MCP ${kind} 失败：${e && e.message ? e.message : e}`;
    }
  }

  /** 所有已连接服务的 resources / prompts 汇总（供 /mcp 展示） */
  listResources() {
    const out = [];
    for (const c of this.servers.values()) if (c.status === 'ready') for (const r of (c.resources || [])) out.push(Object.assign({ server: c.name }, r));
    return out;
  }

  listPrompts() {
    const out = [];
    for (const c of this.servers.values()) if (c.status === 'ready') for (const p of (c.prompts || [])) out.push(Object.assign({ server: c.name }, p));
    return out;
  }

  /** 设置 sampling 处理器：服务端发起 sampling/createMessage 时调用 (params, client) => { model, role:'assistant', content:{type:'text',text} } */
  setSamplingHandler(fn) {
    this.samplingHandler = typeof fn === 'function' ? fn : null;
    for (const c of this.servers.values()) c.samplingHandler = this.samplingHandler;
  }

  /** 状态清单（给 /mcp 命令展示） */
  status() {
    const list = [];
    for (const [name, c] of this.servers.entries()) {
      list.push({
        name,
        status: c.status,
        error: c.error || '',
        transport: c.def.url ? (c.transport || 'http') : 'stdio',
        command: c.def.command,
        url: c.def.url || '',
        args: c.def.args || [],
        tools: c.tools.map(t => ({ name: t.mcpName, tool: t.name, description: t.description })),
        resources: (c.resources || []).map(r => ({ uri: r.uri, name: r.name, mimeType: r.mimeType })),
        prompts: (c.prompts || []).map(p => ({ name: p.name, description: p.description })),
        serverInfo: c.serverInfo || null
      });
    }
    return list;
  }
}

module.exports = {
  PROTOCOL_VERSION,
  McpClient,
  McpRemoteClient,
  McpManager,
  loadMcpServers,
  makeToolName,
  normalizeTools,
  flattenContent,
  flattenResource,
  flattenPrompt,
  createSseParser,
  discoverOAuthMetadata,
  getOAuthToken
};

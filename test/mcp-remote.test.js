const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const mcp = require('../src/mcp');

/** 构造一个按 JSON-RPC method 路由的假 fetch */
function makeFetch(handlers, opts = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const headers = init.headers || {};
    calls.push({ url, method: init.method || 'GET', headers, body: init.body ? JSON.parse(init.body) : null });
    if (typeof opts.onCall === 'function') { const r = await opts.onCall(url, init, calls.length); if (r) return r; }
    if (!init.body) return new Response('', { status: 200 });
    const msg = JSON.parse(init.body);
    const h = handlers[msg.method];
    const result = typeof h === 'function' ? await h(msg.params, msg) : h;
    if (msg.id == null) return new Response('', { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: result === undefined ? {} : result }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  fn.calls = calls;
  return fn;
}

const HANDLERS = {
  initialize: (p) => ({
    protocolVersion: p.protocolVersion,
    capabilities: { tools: {}, resources: {}, prompts: {}, sampling: {} },
    serverInfo: { name: 'mock', version: '1.0.0' }
  }),
  'tools/list': () => ({ tools: [{ name: 'echo', description: '回显', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] }),
  'tools/call': (p) => ({ content: [{ type: 'text', text: 'echo:' + (p.arguments && p.arguments.text) }] }),
  'resources/list': () => ({ resources: [{ uri: 'file:///a.txt', name: 'a', mimeType: 'text/plain' }] }),
  'resources/read': (p) => ({ contents: [{ uri: p.uri, text: 'resource-body', mimeType: 'text/plain' }] }),
  'prompts/list': () => ({ prompts: [{ name: 'review', description: '代码评审' }] }),
  'prompts/get': (p) => ({ description: 'desc', messages: [{ role: 'user', content: { type: 'text', text: 'prompt:' + p.name } }] })
};

test('mcp: createSseParser 解析 event/data/多行与注释', () => {
  const events = [];
  const p = mcp.createSseParser((event, data) => events.push([event, data]));
  p.feed('event: endpoint\ndata: /msg?x=1\n\n');
  p.feed(': comment\n');
  p.feed('data: line1\r\ndata: line2\r\n\r\n');
  p.feed('event: custom\ndata: tail');
  p.end();
  assert.deepStrictEqual(events, [
    ['endpoint', '/msg?x=1'],
    ['message', 'line1\nline2'],
    ['custom', 'tail']
  ]);
});

test('mcp: McpRemoteClient (HTTP JSON) 初始化、工具、资源、提示词', async () => {
  const fetchImpl = makeFetch(HANDLERS);
  const c = new mcp.McpRemoteClient('mock', { url: 'https://mcp.example.com/mcp', token: 'tok' }, { fetchImpl });
  await c.start();
  assert.strictEqual(c.status, 'ready', c.error);
  assert.strictEqual(c.serverInfo.name, 'mock');
  assert.strictEqual(c.tools.length, 1);
  assert.ok(c.tools[0].name.startsWith('mcp__mock__'));
  assert.strictEqual(c.resources.length, 1);
  assert.strictEqual(c.prompts.length, 1);
  // 认证头与 initialize 参数
  const first = fetchImpl.calls[0];
  assert.strictEqual(first.headers.Authorization, 'Bearer tok');
  const initCall = fetchImpl.calls.find(x => x.body && x.body.method === 'initialize');
  assert.ok(initCall.body.params.capabilities.sampling);

  const echo = await c.callTool('echo', { text: 'hi' });
  assert.ok(echo.includes('echo:hi'), echo);
  const res = await c.readResource('file:///a.txt');
  assert.ok(res.includes('resource-body'), res);
  assert.deepStrictEqual(await c.listResources(), [{ uri: 'file:///a.txt', name: 'a', mimeType: 'text/plain' }]);
  assert.deepStrictEqual(await c.listPrompts(), [{ name: 'review', description: '代码评审' }]);
  const pr = await c.getPrompt('review', { file: 'a.js' });
  assert.ok(pr.includes('prompt:review'), pr);
  c.stop();
  assert.strictEqual(c.status, 'stopped');
});

test('mcp: McpRemoteClient 支持 SSE 响应流与会话 ID', async () => {
  let sidSeen = [];
  const fetchImpl = async (url, init) => {
    const msg = JSON.parse(init.body);
    sidSeen.push(init.headers['Mcp-Session-Id'] || null);
    if (msg.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {}, serverInfo: { name: 's' } } }), {
        status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }
      });
    }
    if (msg.method === 'tools/list') {
      const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't1', inputSchema: { type: 'object' } }] } })}\n\n`;
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('', { status: 202 });
  };
  const c = new mcp.McpRemoteClient('s', { url: 'https://mcp.example.com/mcp' }, { fetchImpl });
  await c.start();
  assert.strictEqual(c.status, 'ready', c.error);
  assert.strictEqual(c.sessionId, 'sess-1');
  assert.strictEqual(c.tools.length, 1);
  assert.ok(sidSeen.includes('sess-1'));
  c.stop();
});

test('mcp: sampling/createMessage 由客户端处理器响应', async () => {
  const replies = [];
  let asked = null;
  const fetchImpl = async (url, init) => {
    const msg = JSON.parse(init.body);
    if (!msg.method && (msg.result !== undefined || msg.error !== undefined)) { replies.push(msg); return new Response('', { status: 202 }); }
    if (msg.method === 'initialize') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { sampling: {} } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (msg.method === 'tools/list') return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('', { status: 202 });
  };
  const c = new mcp.McpRemoteClient('s', { url: 'https://mcp.example.com/mcp' }, {
    fetchImpl,
    samplingHandler: async (params) => { asked = params; return { role: 'assistant', content: { type: 'text', text: 'sampled' }, model: 'mock-model' }; }
  });
  await c._handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: 10 } }));
  assert.ok(asked && Array.isArray(asked.messages));
  assert.strictEqual(replies.length, 1);
  assert.strictEqual(replies[0].id, 77);
  assert.strictEqual(replies[0].result.content.text, 'sampled');
  assert.strictEqual(replies[0].result.model, 'mock-model');
  // 未配置处理器时返回 -32601 错误
  const c2 = new mcp.McpRemoteClient('s2', { url: 'https://x/mcp' }, { fetchImpl });
  await c2._handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 78, method: 'sampling/createMessage', params: {} }));
  const err = replies.find(r => r.id === 78);
  assert.ok(err && err.error && err.error.code === -32601);
});

test('mcp: discoverOAuthMetadata 与 getOAuthToken（静态 / client_credentials / 自动发现 / 缓存）', async () => {
  const tokenCalls = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('.well-known/oauth-protected-resource')) {
      return new Response(JSON.stringify({ authorization_servers: ['https://auth.example.com'] }), { status: 200 });
    }
    if (String(url).includes('.well-known/oauth-authorization-server')) {
      return new Response(JSON.stringify({ token_endpoint: 'https://auth.example.com/token', authorization_endpoint: 'https://auth.example.com/authorize' }), { status: 200 });
    }
    if (String(url) === 'https://auth.example.com/token') {
      tokenCalls.push({ body: init.body, headers: init.headers });
      return new Response(JSON.stringify({ access_token: 'at-1', expires_in: 3600 }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const meta = await mcp.discoverOAuthMetadata('https://mcp.example.com/mcp', { fetchImpl });
  assert.strictEqual(meta.tokenEndpoint, 'https://auth.example.com/token');

  // 静态 token
  assert.strictEqual(await mcp.getOAuthToken({ url: 'https://x', oauth: { token: 'static' } }, { fetchImpl }), 'static');
  // 自动发现 + client_credentials
  const def = { url: 'https://mcp.example.com/mcp', oauth: { clientId: 'cid', clientSecret: 'sec', scope: 'read' } };
  const t1 = await mcp.getOAuthToken(def, { fetchImpl });
  assert.strictEqual(t1, 'at-1');
  assert.ok(tokenCalls.length === 1);
  const body = String(tokenCalls[0].body);
  assert.ok(body.includes('grant_type=client_credentials') && body.includes('client_id=cid') && body.includes('client_secret=sec') && body.includes('scope=read'));
  // 缓存命中
  const t2 = await mcp.getOAuthToken(def, { fetchImpl });
  assert.strictEqual(t2, 'at-1');
  assert.strictEqual(tokenCalls.length, 1);
  // refresh_token 授权
  const def2 = { url: 'https://x', oauth: { tokenUrl: 'https://auth.example.com/token', refreshToken: 'rt', clientId: 'cid' } };
  await mcp.getOAuthToken(def2, { fetchImpl });
  assert.strictEqual(tokenCalls.length, 2);
  assert.ok(String(tokenCalls[1].body).includes('grant_type=refresh_token') && String(tokenCalls[1].body).includes('refresh_token=rt'));
  // 缺 tokenUrl 且无法发现
  await assert.rejects(() => mcp.getOAuthToken({ url: 'https://no-such.invalid/x', oauth: { clientId: 'a', clientSecret: 'b' } }, { fetchImpl: async () => new Response('', { status: 404 }) }), /tokenUrl/);
  // HTTP 失败
  await assert.rejects(() => mcp.getOAuthToken({ url: 'https://x', oauth: { tokenUrl: 'https://auth.example.com/fail', clientId: 'a', clientSecret: 'b' } }, { fetchImpl: async () => new Response('nope', { status: 500 }) }), /HTTP 500/);
});

test('mcp: McpRemoteClient 遇到 401 时刷新 OAuth token 重试', async () => {
  let tokenCalls = 0;
  let mcpCalls = 0;
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/token')) {
      tokenCalls++;
      return new Response(JSON.stringify({ access_token: 'tok-' + tokenCalls, expires_in: 3600 }), { status: 200 });
    }
    const msg = JSON.parse(init.body);
    if (msg.method === 'initialize') {
      mcpCalls++;
      if (init.headers.Authorization === 'Bearer tok-1') return new Response('unauthorized', { status: 401 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  // 注意：首次调用 getOAuthToken 会缓存 tok-1，401 后会清空缓存重新换取
  const c = new mcp.McpRemoteClient('o', { url: 'https://mcp.example.com/mcp', oauth: { tokenUrl: 'https://auth.example.com/token', clientId: 'a', clientSecret: 'b' } }, { fetchImpl });
  await c.start();
  assert.strictEqual(c.status, 'ready', c.error);
  assert.ok(tokenCalls >= 2, 'tokenCalls=' + tokenCalls);
  c.stop();
});

test('mcp: loadMcpServers 支持 stdio 与远程定义（http/sse）', () => {
  const os = require('os');
  const path = require('path');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-mcp-'));
  fs.mkdirSync(path.join(rootDir, '.apicode'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, '.apicode', 'mcp.json'), JSON.stringify({ mcpServers: {
    local: { command: 'node', args: ['srv.js'] },
    remote: { url: 'https://mcp.example.com/mcp', type: 'http', headers: { 'x-k': 'v' } },
    legacy: { url: 'https://mcp.example.com/sse', type: 'sse', token: 't' }
  } }), 'utf8');
  const defs = mcp.loadMcpServers(rootDir, { mcpServers: { ignored: {} } });
  assert.ok(defs.local && defs.local.command === 'node');
  assert.ok(defs.remote && defs.remote.url === 'https://mcp.example.com/mcp');
  assert.ok(defs.legacy && defs.legacy.type === 'sse');
});

test('mcp: McpManager 暴露 resources / prompts 合成工具', async () => {
  const fetchImpl = makeFetch(HANDLERS);
  const os = require('os');
  const path = require('path');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-mcp-mgr-'));
  fs.writeFileSync(path.join(rootDir, '.mcp.json'), JSON.stringify({ mcpServers: { mock: { url: 'https://mcp.example.com/mcp', token: 'tok' } } }), 'utf8');
  const mgr = new mcp.McpManager({ rootDir, fetchImpl });
  const started = await mgr.startAll();
  assert.strictEqual(started.connected, 1, JSON.stringify(started));
  try {
    const tools = mgr.listTools();
    const names = tools.map(t => t.name);
    assert.ok(names.includes('mcp__mock__echo'));
    assert.ok(names.includes('mcp__mock__list_resources'));
    assert.ok(names.includes('mcp__mock__read_resource'));
    assert.ok(names.includes('mcp__mock__list_prompts'));
    assert.ok(names.includes('mcp__mock__get_prompt'));
    const schemas = mgr.toolSchemas().map(s => s.name);
    assert.ok(schemas.includes('mcp__mock__read_resource'));
    const rr = await mgr.call('mcp__mock__read_resource', { uri: 'file:///a.txt' });
    assert.ok(rr.includes('resource-body'), rr);
    const gp = await mgr.call('mcp__mock__get_prompt', { name: 'review' });
    assert.ok(gp.includes('prompt:review'), gp);
    const lr = await mgr.call('mcp__mock__list_resources', {});
    assert.ok(lr.includes('file:///a.txt'), lr);
    const unknown = await mgr.call('mcp__mock__nope', {});
    assert.ok(unknown.includes('未找到'));
  } finally {
    mgr.stopAll();
  }
});

test('mcp: hmac/签名辅助不影响；flattenResource / flattenPrompt', () => {
  assert.ok(mcp.flattenResource({ contents: [{ uri: 'u', text: 't' }] }).includes('t'));
  assert.ok(mcp.flattenResource({ contents: [{ uri: 'u', blob: Buffer.from('x').toString('base64') }] }).includes('二进制资源'));
  assert.ok(mcp.flattenPrompt({ messages: [{ role: 'assistant', content: { type: 'text', text: 'yo' } }] }).includes('[assistant] yo'));
  assert.strictEqual(crypto.createHash('sha256').update('x').digest('hex').length, 64);
});

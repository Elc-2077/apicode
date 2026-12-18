const test = require('node:test');
const assert = require('node:assert');
const prov = require('../src/providers');

class FakeOpenAI {
  constructor(opts) { this.opts = opts; this.ctor = 'OpenAI'; }
}
class FakeAnthropic {
  constructor(opts) { this.opts = opts; this.ctor = 'Anthropic'; }
}

test('providers: azureOptions 生成 Azure 客户端参数', () => {
  const cfg = { baseUrl: 'https://res.openai.azure.com/', deployment: 'my-dep', apiVersion: '2025-01-01', apiKey: 'k1' };
  const r = prov.azureOptions({ ...cfg, model: 'gpt-4o' }, FakeOpenAI);
  assert.strictEqual(r.model, 'my-dep'); // deployment 优先于 model
  assert.strictEqual(r.client.opts.baseURL, 'https://res.openai.azure.com/openai/deployments/my-dep');
  const rModelOnly = prov.azureOptions({ baseUrl: 'https://res.openai.azure.com', model: 'gpt-4o', apiKey: 'k' }, FakeOpenAI);
  assert.strictEqual(rModelOnly.model, 'gpt-4o');
  assert.strictEqual(r.client.opts.defaultHeaders['api-key'], 'k1');
  assert.strictEqual(r.client.opts.defaultQuery['api-version'], '2025-01-01');
  const r2 = prov.azureOptions({ baseUrl: 'https://r.openai.azure.com', deployment: 'd', apiVersion: '2025-01-01', apiKey: 'x' }, FakeOpenAI);
  assert.strictEqual(r2.client.opts.defaultQuery['api-version'], '2025-01-01');
  assert.throws(() => prov.azureOptions({}, FakeOpenAI), /baseUrl/);
  assert.throws(() => prov.azureOptions({ baseUrl: 'https://r.openai.azure.com' }, FakeOpenAI), /deployment/);
});

test('providers: exchangeCopilotToken（注入 fetch）', async () => {
  let called = null;
  const fetchImpl = async (url, opts) => {
    called = { url, opts };
    return { ok: true, status: 200, json: async () => ({ token: 'cop-tok', expires_at: 2000000000, endpoints: { api: 'https://api.example.com/' } }) };
  };
  const tok = await prov.exchangeCopilotToken('gh-token', { fetchImpl });
  assert.strictEqual(tok.token, 'cop-tok');
  assert.strictEqual(tok.apiBase, 'https://api.example.com');
  assert.strictEqual(tok.expiresAt, 2000000000 * 1000);
  assert.strictEqual(called.url, prov.COPILOT_TOKEN_URL);
  assert.strictEqual(called.opts.headers.Authorization, 'token gh-token');

  await assert.rejects(() => prov.exchangeCopilotToken('', { fetchImpl }), /GitHub token/);
  await assert.rejects(
    () => prov.exchangeCopilotToken('t', { fetchImpl: async () => ({ ok: false, status: 401 }) }),
    /HTTP 401/
  );
  await assert.rejects(
    () => prov.exchangeCopilotToken('t', { fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }),
    /缺少 token/
  );
});

test('providers: resolveProvider copilot 使用短期 token 与默认 baseUrl', async () => {
  const cfg = { type: 'copilot', apiKey: 'gh', model: 'gpt-4o' };
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ token: 'short', expires_at: 2000000000 }) });
  const r = await prov.resolveProvider(cfg, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic, fetchImpl });
  assert.strictEqual(r.kind, 'openai');
  assert.strictEqual(r.provider, 'copilot');
  assert.strictEqual(r.client.opts.apiKey, 'short');
  assert.strictEqual(r.client.opts.baseURL, prov.COPILOT_DEFAULT_API);
  assert.ok(r.client.opts.defaultHeaders['Copilot-Integration-Id']);
  // 缓存命中：不再调用 fetch
  let called = 0;
  const r2 = await prov.resolveProvider({ ...cfg, _copilotToken: { token: 'cached', expiresAt: Date.now() + 3600000 } }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic, fetchImpl: async () => { called++; throw new Error('no'); } });
  assert.strictEqual(r2.client.opts.apiKey, 'cached');
  assert.strictEqual(called, 0);
});

test('providers: resolveProvider azure / 直连 openai / anthropic', async () => {
  const az = await prov.resolveProvider({ type: 'azure', baseUrl: 'https://r.openai.azure.com', deployment: 'dep', apiKey: 'k' }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic });
  assert.strictEqual(az.kind, 'openai');
  assert.strictEqual(az.provider, 'azure');
  assert.strictEqual(az.model, 'dep');

  const oa = await prov.resolveProvider({ type: 'openai', apiKey: 'k', model: 'm', baseUrl: 'https://api.example.com' }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic });
  assert.strictEqual(oa.kind, 'openai');
  assert.strictEqual(oa.client.opts.baseURL, 'https://api.example.com/v1');
  assert.strictEqual(oa.client.opts.apiKey, 'k');

  const oa2 = await prov.resolveProvider({ type: 'openai', apiKey: 'k', model: 'm', baseUrl: 'api.example.com/v1' }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic });
  assert.strictEqual(oa2.client.opts.baseURL, 'https://api.example.com/v1');

  const an = await prov.resolveProvider({ type: 'anthropic', apiKey: 'ak', model: 'claude-sonnet-5-5' }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic });
  assert.strictEqual(an.kind, 'anthropic');
  assert.strictEqual(an.provider, 'anthropic');
  assert.strictEqual(an.client.opts.apiKey, 'ak');
  assert.strictEqual(an.client.opts.baseURL, 'https://api.anthropic.com');

  const an2 = await prov.resolveProvider({ type: 'anthropic', apiKey: 'ak', model: 'm', baseUrl: 'https://proxy.example.com/v1', headers: { 'x-a': '1' } }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic });
  assert.strictEqual(an2.client.opts.baseURL, 'https://proxy.example.com');
  assert.deepStrictEqual(an2.client.opts.defaultHeaders, { 'x-a': '1' });
});

test('providers: bedrock / vertex 缺少可选依赖时给出安装提示', async () => {
  let bedrockErr = null;
  try { prov.createBedrockClient({ region: 'us-east-1' }); } catch (e) { bedrockErr = e; }
  assert.ok(bedrockErr && /bedrock-sdk/.test(bedrockErr.message));
  let vertexErr = null;
  try { prov.createVertexClient({ projectId: 'p', region: 'us-east5' }); } catch (e) { vertexErr = e; }
  if (vertexErr) assert.ok(/vertex-sdk/.test(vertexErr.message));
  await assert.rejects(() => prov.resolveProvider({ type: 'bedrock', model: 'claude' }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic }), /bedrock-sdk/);
  await assert.rejects(() => prov.resolveProvider({ type: 'vertex', model: 'claude' }, { OpenAI: FakeOpenAI, Anthropic: FakeAnthropic }), /vertex-sdk|projectId/);
});

test('providers: hmacHex', () => {
  // RFC 4231 test case 2
  assert.strictEqual(prov.hmacHex('Jefe', 'what do ya want for nothing?'), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
});

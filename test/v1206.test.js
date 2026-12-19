/**
 * v1.20.6：大仓库语义向量索引（embeddings 分块索引、增量更新、余弦检索、跨文件 import 关联、TF-IDF 回退）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const vi = require('../src/vector-index');
const { runExtraTool, EXTRA_SCHEMAS } = require('../src/tools-extra');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-1206-'));
}

/** 确定性“嵌入”：按关键词分桶的 8 维向量（不依赖真实模型） */
function fakeEmbed(texts) {
  const topics = [
    ['auth', 'login', 'password', '登录', '认证'],
    ['cache', 'cachex', '缓存', 'memo'],
    ['payment', 'invoice', 'billing', '支付', '账单'],
    ['render', 'ui', 'view', '渲染'],
  ];
  return texts.map(t => {
    const low = String(t).toLowerCase();
    const v = new Array(8).fill(0.01);
    topics.forEach((ws, i) => { if (ws.some(w => low.includes(w))) v[i] = 1; });
    // 少量词面哈希，避免所有块向量完全相同
    v[4] = (low.length % 7) / 7;
    return v;
  });
}

function makeRepo() {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'auth.js'), [
    '// 登录认证模块',
    'function loginWithPassword(user, password) {',
    '  return verifyPassword(user, password);',
    '}',
    'function logout(session) { return null; }',
    'module.exports = { loginWithPassword, logout };',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'cache.js'), [
    '// 缓存工具',
    'function getFromCache(key) { return store[key]; }',
    'function setToCache(key, val) { store[key] = val; }',
    'const store = {};',
    'module.exports = { getFromCache, setToCache };',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), [
    "const auth = require('./auth');",
    "const cache = require('./cache');",
    'function handleLogin(req) {',
    '  return auth.loginWithPassword(req.user, req.password);',
    '}',
    'module.exports = { handleLogin };',
    '',
  ].join('\n'));
  return dir;
}

test('vector v1.20.6: resolveEmbeddingConfig 继承当前 API / 关闭 / 环境变量', () => {
  const saved = process.env.APICODE_EMBEDDINGS_API_KEY;
  delete process.env.APICODE_EMBEDDINGS_API_KEY;
  try {
    assert.strictEqual(vi.resolveEmbeddingConfig({}).available, false);
    const cfg = vi.resolveEmbeddingConfig({ apiKey: 'sk-1', baseUrl: 'https://x.test/v1', type: 'openai' });
    assert.strictEqual(cfg.available, true);
    assert.strictEqual(cfg.model, 'text-embedding-3-small');
    assert.strictEqual(cfg.baseUrl, 'https://x.test/v1');
    assert.strictEqual(cfg.inherited, true);
    assert.strictEqual(vi.resolveEmbeddingConfig({ apiKey: 'sk', embeddings: { enabled: false } }).available, false);
    const own = vi.resolveEmbeddingConfig({ apiKey: 'sk-chat', embeddings: { apiKey: 'sk-emb', baseUrl: 'https://emb.test', model: 'bge-m3', dimensions: 1024 } });
    assert.strictEqual(own.apiKey, 'sk-emb');
    assert.strictEqual(own.baseUrl, 'https://emb.test/v1');
    assert.strictEqual(own.model, 'bge-m3');
    assert.strictEqual(own.dimensions, 1024);
    assert.strictEqual(own.inherited, false);
    // anthropic 主 API 不共享 key 给 embeddings
    assert.strictEqual(vi.resolveEmbeddingConfig({ apiKey: 'sk-ant', type: 'anthropic' }).available, false);
    assert.strictEqual(vi.embeddingsUrl('http://127.0.0.1:1/v1'), 'http://127.0.0.1:1/v1/embeddings');
  } finally {
    if (saved != null) process.env.APICODE_EMBEDDINGS_API_KEY = saved;
  }
});

test('vector v1.20.6: encodeVec/decodeVec 紧凑存储且单位化后点积=余弦', () => {
  const v = vi.normalizeVec([3, 4]);
  const s = vi.encodeVec(v);
  const d = vi.decodeVec(s);
  assert.strictEqual(d.length, 2);
  assert.ok(Math.abs(d[0] - 0.6) < 1e-5 && Math.abs(d[1] - 0.8) < 1e-5);
  assert.ok(Math.abs(vi.dot(v, v) - 1) < 1e-5);
  assert.ok(Math.abs(vi.dot(vi.normalizeVec([1, 0]), vi.normalizeVec([0, 1]))) < 1e-5);
  assert.strictEqual(vi.dot(vi.normalizeVec([1, 2]), vi.normalizeVec([1, 2, 3])), 0);
});

test('vector v1.20.6: chunkSource 按函数切块并带行号范围', () => {
  const src = [
    '// header comment',
    'function alpha() {',
    '  return 1;',
    '}',
    'function beta() {',
    '  return 2;',
    '}',
  ].join('\n');
  const chunks = vi.chunkSource('a.js', src, 'js');
  assert.ok(chunks.length >= 2);
  const syms = chunks.map(c => c.symbol);
  assert.ok(syms.some(s => /alpha/.test(s)));
  assert.ok(syms.some(s => /beta/.test(s)));
  for (const c of chunks) {
    assert.ok(c.start >= 1 && c.end >= c.start);
    assert.ok(c.hash && c.input.includes('a.js'));
  }
  // 超大函数按行窗口切分
  const big = 'function huge() {\n' + Array.from({ length: 400 }, (_, i) => `  const v${i} = ${i};`).join('\n') + '\n}';
  const bigChunks = vi.chunkSource('big.js', big, 'js');
  assert.ok(bigChunks.length > 1, '超大函数应切为多个窗口');
  assert.ok(bigChunks.every(c => c.end - c.start + 1 <= 60));
  // 空文件
  assert.deepStrictEqual(vi.chunkSource('e.js', '  \n', 'js'), []);
});

test('vector v1.20.6: updateVectorIndex 建立索引 + 增量复用 + 文件修改后只重嵌变化块', async () => {
  const dir = makeRepo();
  const cacheDir = path.join(dir, '.cache');
  const calls = [];
  const embedFn = async (inputs) => { calls.push(inputs.length); return fakeEmbed(inputs); };

  const info = await vi.updateVectorIndex(dir, { cacheDir, config: { apiKey: 'k', baseUrl: 'http://x/v1' }, embedFn });
  assert.strictEqual(info.ok, true);
  assert.strictEqual(info.files, 3);
  assert.ok(info.chunks >= 3);
  assert.strictEqual(info.embeddedChunks, info.chunks);
  assert.ok(fs.existsSync(vi.indexFileFor(dir, { cacheDir })));

  // 第二次：无变化，不调用 embeddings
  const callsBefore = calls.length;
  const info2 = await vi.updateVectorIndex(dir, { cacheDir, config: { apiKey: 'k', baseUrl: 'http://x/v1' }, embedFn });
  assert.strictEqual(info2.embeddedChunks, 0);
  assert.strictEqual(info2.reusedChunks, info.chunks);
  assert.strictEqual(calls.length, callsBefore);

  // 修改 cache.js 的一个函数体：只有该文件的块需要重嵌
  const cf = path.join(dir, 'src', 'cache.js');
  fs.writeFileSync(cf, fs.readFileSync(cf, 'utf8').replace('return store[key];', 'return store[key] /* changed */;'));
  const info3 = await vi.updateVectorIndex(dir, { cacheDir, config: { apiKey: 'k', baseUrl: 'http://x/v1' }, embedFn });
  assert.ok(info3.embeddedChunks >= 1 && info3.embeddedChunks < info.chunks, `只应重嵌变化的块，实际 ${info3.embeddedChunks}/${info3.chunks}`);
  assert.strictEqual(info3.chunks, info.chunks);
});

test('vector v1.20.6: 单次块数预算 maxChunksPerRun 分批构建，pending 逐次收敛', async () => {
  const dir = makeRepo();
  const cacheDir = path.join(dir, '.cache');
  const embedFn = async (inputs) => fakeEmbed(inputs);
  const cfg = { apiKey: 'k', baseUrl: 'http://x/v1' };
  const a = await vi.updateVectorIndex(dir, { cacheDir, config: cfg, embedFn, maxChunksPerRun: 1 });
  assert.strictEqual(a.embeddedChunks, 1);
  assert.ok(a.pending > 0);
  const b = await vi.updateVectorIndex(dir, { cacheDir, config: cfg, embedFn, maxChunksPerRun: 100 });
  assert.strictEqual(b.embeddedChunks, a.pending);
  assert.strictEqual(b.chunks, a.chunks + a.pending);
  assert.strictEqual(b.reusedChunks, a.chunks);
  assert.strictEqual(b.pending, 0);
});

test('vector v1.20.6: searchVector 语义排序 + 跨文件 import 关联 + 格式化输出', async () => {
  const dir = makeRepo();
  const cacheDir = path.join(dir, '.cache');
  const embedFn = async (inputs) => fakeEmbed(inputs);
  const cfg = { apiKey: 'k', baseUrl: 'http://x/v1' };

  const r = await vi.searchVector(dir, '用户登录密码校验', { cacheDir, config: cfg, embedFn, limit: 5 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.mode, 'vector');
  assert.ok(r.results.length >= 1);
  assert.strictEqual(r.results[0].file, 'src/auth.js', '认证相关查询应把 auth.js 排第一，实际：' + r.results.map(x => x.file).join(','));
  const auth = r.results[0];
  assert.ok(auth.hits.length >= 1 && auth.hits[0].line >= 1 && auth.hits[0].end >= auth.hits[0].line);
  // app.js imports auth.js，应作为相关文件出现
  const app = r.results.find(x => x.file === 'src/app.js');
  if (app) assert.ok(app.related.includes('src/auth.js'));

  const text = vi.formatVectorResults(r);
  assert.ok(text.includes('src/auth.js'));
  assert.ok(text.includes('相似度'));

  // 缓存查询：第二次不再构建索引（update 为 undefined）
  const r2 = await vi.searchVector(dir, 'cache 缓存工具', { cacheDir, config: cfg, embedFn });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.update, undefined);
  assert.strictEqual(r2.results[0].file, 'src/cache.js', '缓存查询应把 cache.js 排第一');
});

test('vector v1.20.6: 未配置时 searchVector 返回 no-api-key，不抛错', async () => {
  const dir = makeRepo();
  const saved = process.env.APICODE_EMBEDDINGS_API_KEY;
  delete process.env.APICODE_EMBEDDINGS_API_KEY;
  try {
    const r = await vi.searchVector(dir, 'login', { cacheDir: path.join(dir, '.cache'), config: {} });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, 'no-api-key');
    assert.deepStrictEqual(r.results, []);
  } finally {
    if (saved != null) process.env.APICODE_EMBEDDINGS_API_KEY = saved;
  }
});

test('vector v1.20.6: HTTP embeddings 端点端到端（含鉴权头、批量、错误处理）+ search_code/vector_index 工具', async () => {
  const dir = makeRepo();
  const cacheDir = path.join(dir, '.cache');
  let badKey = false;
  let requests = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      requests++;
      if (req.url !== '/v1/embeddings' || req.method !== 'POST') { res.writeHead(404); res.end('{}'); return; }
      if (badKey || req.headers.authorization !== 'Bearer test-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad key' } }));
        return;
      }
      let data;
      try { data = JSON.parse(body); } catch (e) { res.writeHead(400); res.end('{}'); return; }
      const inputs = Array.isArray(data.input) ? data.input : [data.input];
      const vecs = fakeEmbed(inputs);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: vecs.map((v, index) => ({ object: 'embedding', index, embedding: v })) }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const cfg = { type: 'openai', apiKey: 'test-key', baseUrl: `http://127.0.0.1:${port}/v1` };
    const ctx = { rootDir: dir, cacheDir, config: cfg };

    // 工具已注册
    assert.ok(EXTRA_SCHEMAS.some(t => t.name === 'vector_index'));
    const sc = EXTRA_SCHEMAS.find(t => t.name === 'search_code');
    assert.ok(/向量/.test(sc.description));

    // 未建立索引时 status
    const st0 = await runExtraTool('vector_index', { action: 'status' }, ctx);
    assert.ok(st0.includes('尚未建立'));

    // build
    const built = await runExtraTool('vector_index', { action: 'build' }, ctx);
    assert.ok(/向量索引已更新/.test(built), built);
    const st1 = await runExtraTool('vector_index', { action: 'status' }, ctx);
    assert.ok(/维度 8/.test(st1), st1);

    // search_code 自动走向量
    const out = await runExtraTool('search_code', { query: '登录认证 login password' }, ctx);
    assert.ok(out.includes('语义向量检索'), out);
    assert.ok(out.includes('src/auth.js'), out);

    // keyword 模式仍走 TF-IDF
    const kw = await runExtraTool('search_code', { query: 'loginWithPassword', mode: 'keyword' }, ctx);
    assert.ok(!kw.includes('语义向量检索'), kw);
    assert.ok(kw.includes('src/auth.js'), kw);

    // 鉴权失败：vector 模式报错，auto 模式回退关键字
    badKey = true;
    fs.unlinkSync(vi.indexFileFor(dir, { cacheDir }));
    const vfail = await runExtraTool('search_code', { query: 'login', mode: 'vector' }, ctx);
    assert.ok(vfail.startsWith('❌'), vfail);
    const afail = await runExtraTool('search_code', { query: 'loginWithPassword' }, ctx);
    assert.ok(afail.includes('loginWithPassword'), afail);
    badKey = false;

    // 重建后 clear
    await runExtraTool('vector_index', { action: 'build' }, ctx);
    const cleared = await runExtraTool('vector_index', { action: 'clear' }, ctx);
    assert.ok(cleared.includes('已清空'), cleared);
    assert.ok(!fs.existsSync(vi.indexFileFor(dir, { cacheDir })));
    assert.ok(requests > 0);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('vector v1.20.6: 无 embedding 配置时 search_code 回退 TF-IDF 并提示', async () => {
  const dir = makeRepo();
  const cacheDir = path.join(dir, '.cache');
  const saved = process.env.APICODE_EMBEDDINGS_API_KEY;
  delete process.env.APICODE_EMBEDDINGS_API_KEY;
  try {
    const out = await runExtraTool('search_code', { query: 'loginWithPassword' }, { rootDir: dir, cacheDir, config: {} });
    assert.ok(out.includes('src/auth.js'), out);
    assert.ok(out.includes('TF-IDF'), out);
    const out2 = await runExtraTool('search_code', { query: 'login', mode: 'vector' }, { rootDir: dir, cacheDir, config: {} });
    assert.ok(out2.startsWith('❌') && out2.includes('未配置 embedding'), out2);
  } finally {
    if (saved != null) process.env.APICODE_EMBEDDINGS_API_KEY = saved;
  }
});

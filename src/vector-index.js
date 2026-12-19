/**
 * 语义向量索引（embeddings）：让大仓库检索真正理解语义，并增强跨文件理解。
 *
 * - 按符号边界把源码切成带行号的块（函数/类/方法为一块，其余按窗口切分）
 * - 调用 OpenAI 兼容的 /embeddings 接口生成向量（默认 text-embedding-3-small）
 * - 向量与块元数据持久化到 ~/.api-usage-tracker/cache/vector-index/<rootHash>.json
 *   （Float32 以 base64 存储，体积小、读取快）
 * - 增量更新：按文件 mtimeMs + size 复用；单次运行有块数上限，剩余的留到下次继续
 * - 检索：余弦相似度取 Top-K 块，按文件聚合，并沿 import 依赖补充相关文件（跨文件理解）
 * - 未配置 embedding（无 apiKey）或接口失败时返回 { ok:false, reason }，调用方回退 TF-IDF
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const symbolIndex = require('./symbol-index');
const repoMap = require('./repo-map');

const INDEX_VERSION = 1;
const DEFAULT_MODEL = 'text-embedding-3-small';
const MAX_CHUNK_CHARS = 2000;
const WINDOW_LINES = 60;
const WINDOW_OVERLAP = 10;

function cacheDirFor(opts = {}) {
  const base = opts.cacheDir || path.join(os.homedir(), '.api-usage-tracker', 'cache');
  return path.join(base, 'vector-index');
}

function indexFileFor(rootDir, opts = {}) {
  return path.join(cacheDirFor(opts), repoMap.rootHash(rootDir) + '.json');
}

/** 解析 embedding 配置：config.embeddings > 环境变量 > 当前对话 API（仅 OpenAI 兼容端点） */
function resolveEmbeddingConfig(config, opts = {}) {
  const c = (config && typeof config === 'object') ? config : {};
  const emb = (c.embeddings && typeof c.embeddings === 'object') ? c.embeddings : {};
  const env = process.env || {};
  if (emb.enabled === false) return { available: false, reason: 'disabled' };
  let apiKey = opts.apiKey || emb.apiKey || env.APICODE_EMBEDDINGS_API_KEY || '';
  let baseUrl = opts.baseUrl || emb.baseUrl || env.APICODE_EMBEDDINGS_BASE_URL || '';
  let model = opts.model || emb.model || env.APICODE_EMBEDDINGS_MODEL || '';
  let inherited = false;
  if (!apiKey && c.apiKey && (!c.type || c.type === 'openai' || c.type === 'custom')) {
    apiKey = c.apiKey;
    inherited = true;
    if (!baseUrl && c.baseUrl) baseUrl = c.baseUrl;
  }
  if (!apiKey) return { available: false, reason: 'no-api-key' };
  if (!model) model = DEFAULT_MODEL;
  baseUrl = normalizeEmbeddingBaseUrl(baseUrl);
  const dimensions = Number.isFinite(Number(opts.dimensions || emb.dimensions)) && Number(opts.dimensions || emb.dimensions) > 0
    ? Math.floor(Number(opts.dimensions || emb.dimensions)) : undefined;
  const batchSize = Math.max(1, Math.min(256, Number(emb.batchSize) || 64));
  const maxChunksPerRun = Math.max(1, Number(opts.maxChunksPerRun || emb.maxChunksPerRun) || 600);
  const timeoutMs = Math.max(1000, Number(emb.timeoutMs) || 30000);
  const retries = Number.isFinite(Number(emb.retries)) ? Math.max(0, Number(emb.retries)) : 2;
  return { available: true, apiKey, baseUrl, model, dimensions, batchSize, maxChunksPerRun, timeoutMs, retries, inherited };
}

function normalizeEmbeddingBaseUrl(baseUrl) {
  let b = String(baseUrl || '').trim();
  if (!b) return 'https://api.openai.com/v1';
  if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
  b = b.replace(/\/+$/, '');
  if (/\/embeddings$/i.test(b)) return b;
  b = b.replace(/\/embeddings$/i, '');
  if (/\/v1$/i.test(b)) return b;
  return b + '/v1';
}

function embeddingsUrl(baseUrl) {
  const b = normalizeEmbeddingBaseUrl(baseUrl);
  return /\/embeddings$/i.test(b) ? b : b + '/embeddings';
}

/** Float32 向量 ↔ base64 紧凑存储 */
function encodeVec(arr) {
  const f = arr instanceof Float32Array ? arr : Float32Array.from(arr);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString('base64');
}

function decodeVec(str) {
  const buf = Buffer.from(String(str || ''), 'base64');
  const f = new Float32Array(buf.length / 4);
  for (let i = 0; i < f.length; i++) f[i] = buf.readFloatLE(i * 4);
  return f;
}

function normalizeVec(arr) {
  let norm = 0;
  for (let i = 0; i < arr.length; i++) norm += arr[i] * arr[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / norm;
  return out;
}

function dot(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function hashText(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

/**
 * 把源码切成带行号的块：优先按顶层符号（函数/类/方法）边界，空隙与超大符号按行窗口切分。
 * @returns {Array<{start:number,end:number,symbol:string,text:string,hash:string}>}
 */
function chunkSource(rel, text, lang) {
  const src = String(text || '');
  if (!src.trim()) return [];
  const lines = src.split(/\r?\n/);
  let syms = [];
  try {
    if (lang) syms = symbolIndex.extractSymbolsFromText(src, rel, lang) || [];
  } catch (e) { syms = []; }
  const marks = [];
  const seenLine = new Set();
  for (const s of syms) {
    if (!s || !s.name || !Number.isFinite(s.line)) continue;
    const ln = Math.max(1, Math.min(lines.length, Math.floor(s.line)));
    if (seenLine.has(ln)) continue;
    seenLine.add(ln);
    marks.push({ line: ln, name: String(s.name) });
  }
  marks.sort((a, b) => a.line - b.line);
  const ranges = [];
  if (!marks.length || marks[0].line > 1) ranges.push({ start: 1, end: marks.length ? marks[0].line - 1 : lines.length, symbol: '' });
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].line;
    const end = i + 1 < marks.length ? marks[i + 1].line - 1 : lines.length;
    if (end >= start) ranges.push({ start, end, symbol: marks[i].name });
  }
  const out = [];
  for (const r of ranges) {
    if (r.start > r.end) continue;
    const totalLines = r.end - r.start + 1;
    const totalChars = lineSlice(lines, r.start, r.end).length;
    if (totalLines <= WINDOW_LINES * 2 && totalChars <= MAX_CHUNK_CHARS) {
      pushChunk(out, rel, lines, r.start, r.end, r.symbol);
      continue;
    }
    // 大块：按行窗口切分，保留重叠
    const step = Math.max(1, WINDOW_LINES - WINDOW_OVERLAP);
    for (let s = r.start; s <= r.end; s += step) {
      const e = Math.min(r.end, s + WINDOW_LINES - 1);
      const label = r.symbol ? `${r.symbol} (${s}-${e})` : '';
      pushChunk(out, rel, lines, s, e, label);
      if (e >= r.end) break;
    }
  }
  return out;
}

function lineSlice(lines, start, end) {
  return lines.slice(start - 1, end).join('\n');
}

function pushChunk(out, rel, lines, start, end, symbol) {
  let body = lineSlice(lines, start, end);
  if (body.length > MAX_CHUNK_CHARS * 2) body = body.slice(0, MAX_CHUNK_CHARS * 2);
  const header = `// ${rel}:${start}-${end}${symbol ? ' ' + symbol : ''}\n`;
  const input = header + body;
  out.push({ start, end, symbol: symbol || '', hash: hashText(input), input });
}

/** 调用 OpenAI 兼容的 embeddings 接口（支持自定义 client 便于测试） */
async function requestEmbeddings(cfg, inputs, opts = {}) {
  if (typeof opts.embedFn === 'function') {
    const r = await opts.embedFn(inputs, cfg);
    // 测试桩可直接返回向量数组，也兼容 OpenAI 的 { data:[{ embedding }] } 结构
    if (Array.isArray(r) && r.length === inputs.length && Array.isArray(r[0]) && typeof r[0][0] === 'number') {
      return r.map(v => normalizeVec(v));
    }
    return validateEmbeddings(r, inputs.length);
  }
  let axios;
  try { axios = require('axios'); } catch (e) { throw new Error('缺少 axios 依赖'); }
  const url = embeddingsUrl(cfg.baseUrl);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` };
  if (cfg.proxy) headers['X-Proxy-Configured'] = '1';
  let lastErr;
  for (let attempt = 0; attempt <= (cfg.retries || 0); attempt++) {
    try {
      const body = { model: cfg.model, input: inputs };
      if (cfg.dimensions) body.dimensions = cfg.dimensions;
      const res = await axios.post(url, body, {
        headers,
        timeout: cfg.timeoutMs || 30000,
        validateStatus: () => true,
        ...(opts.axiosConfig || {})
      });
      if (res.status < 200 || res.status >= 300) {
        const msg = res.data && res.data.error && res.data.error.message ? res.data.error.message : JSON.stringify(res.data || '').slice(0, 200);
        const err = new Error(`embeddings HTTP ${res.status}: ${msg}`);
        err.status = res.status;
        if (res.status >= 400 && res.status < 500 && res.status !== 429) throw err;
        throw err;
      }
      return validateEmbeddings(res.data, inputs.length);
    } catch (e) {
      lastErr = e;
      if (e && e.status >= 400 && e.status < 500 && e.status !== 429) break;
      if (attempt < (cfg.retries || 0)) await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  throw lastErr || new Error('embeddings 请求失败');
}

function validateEmbeddings(data, expected) {
  const arr = data && Array.isArray(data.data) ? data.data : null;
  if (!arr) throw new Error('embeddings 响应格式无效');
  const list = arr.slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  if (list.length !== expected) throw new Error(`embeddings 返回数量不符：期望 ${expected}，实际 ${list.length}`);
  return list.map(item => {
    const emb = item && item.embedding;
    if (!Array.isArray(emb) || !emb.length) throw new Error('embeddings 响应缺少向量');
    return normalizeVec(emb);
  });
}

function readIndex(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || data.version !== INDEX_VERSION || !data.files) return null;
    return data;
  } catch (e) { return null; }
}

function writeIndex(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(file + '.tmp'); } catch (_) {}
    return false;
  }
}

/**
 * 构建/增量更新向量索引。
 * @param {string} rootDir
 * @param {{config?:object, cacheDir?:string, force?:boolean, maxChunksPerRun?:number, embedFn?:Function, model?:string, apiKey?:string, baseUrl?:string, event?:Function}} opts
 */
async function updateVectorIndex(rootDir, opts = {}) {
  const root = path.resolve(rootDir || process.cwd());
  const cfg = opts._cfg || resolveEmbeddingConfig(opts.config, opts);
  if (!cfg.available) return { ok: false, reason: cfg.reason || 'no-api-key' };
  const file = indexFileFor(root, opts);
  const prev = !opts.force ? readIndex(file) : null;
  const sameModel = prev && prev.model === cfg.model && (!cfg.dimensions || prev.dimensions === cfg.dimensions);
  const prevFiles = sameModel ? prev.files : {};
  const map = opts.map || repoMap.buildRepoMap(root, { cacheDir: opts.cacheDir, maxFiles: opts.maxFiles || 3000 });
  const limit = Math.max(1, Math.floor(opts.maxChunksPerRun || cfg.maxChunksPerRun));

  const nextFiles = {};
  let reusedFiles = 0;
  let reusedChunks = 0;
  let embeddedChunks = 0;
  let pending = 0;
  let failed = 0;
  let lastError = '';
  const toEmbed = []; // { abs, rel, chunk }

  for (const f of map.files) {
    const abs = path.resolve(f.file);
    let st;
    try { st = fs.statSync(abs); } catch (e) { continue; }
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
    const lang = f.lang || symbolIndex.langFor(f.rel);
    const chunks = chunkSource(f.rel, text.slice(0, 200000), lang);
    const old = prevFiles[abs];
    const oldByHash = new Map();
    if (old && Array.isArray(old.chunks)) {
      for (const c of old.chunks) if (c && c.hash && c.vec) oldByHash.set(c.hash, c);
    }
    const recChunks = [];
    let allHave = true;
    for (const c of chunks) {
      const hit = oldByHash.get(c.hash);
      if (hit) {
        recChunks.push({ start: c.start, end: c.end, symbol: c.symbol, hash: c.hash, vec: hit.vec });
        reusedChunks++;
      } else {
        const slot = { start: c.start, end: c.end, symbol: c.symbol, hash: c.hash, vec: null, _input: c.input };
        recChunks.push(slot);
        allHave = false;
        toEmbed.push({ abs, slot });
      }
    }
    nextFiles[abs] = { mtimeMs: st.mtimeMs, size: st.size, rel: f.rel, chunks: recChunks };
    if (allHave && old && old.mtimeMs === st.mtimeMs && old.size === st.size) reusedFiles++;
  }

  // 同一轮里内容相同的块（如多个文件里的相似小片段）只请求一次
  const queue = [];
  const seenInput = new Map();
  for (const item of toEmbed) {
    const input = item.slot._input;
    if (seenInput.has(input)) { seenInput.get(input).push(item); continue; }
    const grp = [item];
    seenInput.set(input, grp);
    queue.push({ input, items: grp });
  }
  const budget = Math.max(0, limit - embeddedChunks);
  const runQueue = queue.slice(0, budget);
  pending = queue.length - runQueue.length;

  const cfgWithProxy = cfg;
  for (let i = 0; i < runQueue.length; i += cfg.batchSize) {
    const batch = runQueue.slice(i, i + cfg.batchSize);
    try {
      const vecs = await requestEmbeddings(cfgWithProxy, batch.map(b => b.input), opts);
      for (let k = 0; k < batch.length; k++) {
        const v = vecs[k];
        const encoded = encodeVec(v);
        for (const item of batch[k].items) {
          item.slot.vec = encoded;
          embeddedChunks++;
        }
      }
      if (typeof opts.event === 'function') {
        try { opts.event({ done: Math.min(runQueue.length, i + batch.length), total: queue.length, embedded: embeddedChunks }); } catch (e) {}
      }
    } catch (e) {
      failed += batch.reduce((n, b) => n + b.items.length, 0);
      lastError = String(e && e.message || e);
      // 4xx（鉴权/模型不存在等）后续批次也会失败，直接停
      if (e && e.status >= 400 && e.status < 500 && e.status !== 429) {
        pending += runQueue.length - (i + batch.length);
        break;
      }
    }
  }

  // 去掉未拿到向量的块
  let chunkCount = 0;
  for (const abs of Object.keys(nextFiles)) {
    const rec = nextFiles[abs];
    rec.chunks = rec.chunks.filter(c => c.vec).map(c => ({ start: c.start, end: c.end, symbol: c.symbol, hash: c.hash, vec: c.vec }));
    if (!rec.chunks.length) { delete nextFiles[abs]; continue; }
    chunkCount += rec.chunks.length;
  }

  const dims = (() => {
    for (const abs of Object.keys(nextFiles)) {
      const c = nextFiles[abs].chunks[0];
      if (c && c.vec) return decodeVec(c.vec).length;
    }
    return prev ? prev.dimensions : 0;
  })();

  // 如果本次一个块都没成功且之前也没有索引，不写空缓存
  const anyVec = chunkCount > 0;
  const data = {
    version: INDEX_VERSION,
    model: cfg.model,
    dimensions: dims,
    updatedAt: Date.now(),
    files: nextFiles
  };
  // 部分失败/超预算时仍保存已完成的进度（下次增量继续）
  if (anyVec || prev) writeIndex(file, data);

  return {
    ok: anyVec || (failed === 0 && pending === 0),
    model: cfg.model,
    dimensions: dims,
    files: Object.keys(nextFiles).length,
    chunks: chunkCount,
    reusedFiles,
    reusedChunks,
    embeddedChunks,
    pending,
    failed,
    error: lastError || undefined,
    reason: !anyVec && failed > 0 ? 'embed-failed' : undefined
  };
}

/** 读取已有索引并解码为可检索的内存结构（不触发网络） */
function loadIndex(rootDir, opts = {}) {
  const file = indexFileFor(rootDir, opts);
  const data = readIndex(file);
  if (!data) return null;
  const entries = [];
  for (const abs of Object.keys(data.files)) {
    const rec = data.files[abs];
    if (!rec || !Array.isArray(rec.chunks)) continue;
    for (const c of rec.chunks) {
      if (!c || !c.vec) continue;
      entries.push({ abs, file: rec.rel || abs, start: c.start, end: c.end, symbol: c.symbol || '', vec: decodeVec(c.vec) });
    }
  }
  return { model: data.model, dimensions: data.dimensions, updatedAt: data.updatedAt, entries, data };
}

function buildImportRelations(rootDir, opts = {}) {
  const map = opts.map || repoMap.buildRepoMap(rootDir, { cacheDir: opts.cacheDir, maxFiles: opts.maxFiles || 3000 });
  const imports = new Map();   // rel -> [rel]
  const importedBy = new Map(); // rel -> [rel]
  for (const e of map.edges || []) {
    if (!imports.has(e.from)) imports.set(e.from, []);
    if (!imports.get(e.from).includes(e.to)) imports.get(e.from).push(e.to);
    if (!importedBy.has(e.to)) importedBy.set(e.to, []);
    if (!importedBy.get(e.to).includes(e.from)) importedBy.get(e.to).push(e.from);
  }
  return { map, imports, importedBy };
}

/**
 * 向量语义检索：返回最相关的代码块与文件，并沿 import 关系给出相关文件。
 * @param {string} rootDir
 * @param {string} query
 * @param {{config?:object, cacheDir?:string, limit?:number, refresh?:boolean, maxChunksPerRun?:number, embedFn?:Function, map?:object}} opts
 */
async function searchVector(rootDir, query, opts = {}) {
  const root = path.resolve(rootDir || process.cwd());
  const q = String(query == null ? '' : query).trim();
  if (!q) return { ok: false, reason: 'empty-query', error: '缺少 query', results: [] };
  const cfg = resolveEmbeddingConfig(opts.config, opts);
  if (!cfg.available) return { ok: false, reason: cfg.reason || 'no-api-key', results: [] };
  const limit = Math.max(1, Math.min(30, opts.limit || 8));

  let idx = loadIndex(root, opts);
  const stale = idx && idx.model !== cfg.model;
  const needUpdate = opts.refresh === true || !idx || !idx.entries.length || stale;
  let updateInfo = null;
  if (needUpdate) {
    updateInfo = await updateVectorIndex(root, Object.assign({}, opts, { _cfg: cfg }));
    if (!updateInfo.ok && !updateInfo.chunks) {
      return { ok: false, reason: updateInfo.reason || 'embed-failed', error: updateInfo.error, results: [], update: updateInfo };
    }
    idx = loadIndex(root, opts);
  }
  if (!idx || !idx.entries.length) return { ok: false, reason: 'empty-index', results: [] };

  let qvecList;
  try {
    qvecList = await requestEmbeddings(cfg, [q], opts);
  } catch (e) {
    return { ok: false, reason: 'embed-failed', error: String(e && e.message || e), results: [] };
  }
  const qvec = qvecList[0];
  const scored = [];
  for (const ent of idx.entries) {
    if (ent.vec.length !== qvec.length) continue;
    scored.push({ ent, score: dot(qvec, ent.vec) });
  }
  scored.sort((a, b) => b.score - a.score);

  // 按文件聚合：取文件内最高分块，第二高分块给少量加分
  const byFile = new Map();
  for (const s of scored) {
    let f = byFile.get(s.ent.abs);
    if (!f) { f = { file: s.ent.file, abs: s.ent.abs, top: s.score, scores: [], chunks: [] }; byFile.set(s.ent.abs, f); }
    f.scores.push(s.score);
    f.chunks.push(s);
  }
  const files = Array.from(byFile.values()).map(f => {
    f.chunks.sort((a, b) => b.score - a.score);
    const second = f.chunks.length > 1 ? Math.max(0, f.chunks[1].score) : 0;
    const agg = f.top + Math.min(0.05, second * 0.25);
    return Object.assign(f, { agg });
  }).sort((a, b) => b.agg - a.agg).slice(0, limit);

  const minScore = Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : 0.2;

  let relations = null;
  try { relations = buildImportRelations(root, opts); } catch (e) { relations = null; }
  const results = files.map(f => {
    const hits = f.chunks
      .filter(c => c.score >= Math.min(minScore, f.top * 0.7))
      .slice(0, 3)
      .map(c => ({ line: c.ent.start, end: c.ent.end, symbol: c.ent.symbol, score: Number(c.score.toFixed(3)) }));
    let related = [];
    if (relations) {
      const deps = relations.imports.get(f.file) || [];
      const users = relations.importedBy.get(f.file) || [];
      related = Array.from(new Set(users.concat(deps))).slice(0, 6);
    }
    return {
      file: f.file,
      score: Number(f.top.toFixed(3)),
      agg: Number(f.agg.toFixed(3)),
      hits,
      related
    };
  }).filter(r => r.score >= minScore || r.hits.length > 0);

  return {
    ok: true,
    mode: 'vector',
    query: q,
    model: idx.model,
    results,
    update: updateInfo || undefined,
    // 供内部/测试检查
    _scoredCount: scored.length
  };
}

/** 渲染向量检索结果（带块行号范围、符号名、相关文件） */
function formatVectorResults(r) {
  if (!r || !r.ok) return `❌ ${(r && (r.error || r.reason)) || '语义检索失败'}`;
  if (!r.results || !r.results.length) return `未找到与「${r.query}」语义相关的代码。`;
  const head = `语义向量检索（${r.model}，余弦相似度）：`;
  const body = r.results.map((x, i) => {
    const top = x.hits && x.hits[0];
    const range = top ? `:${top.line}-${top.end}` : '';
    const sym = top && top.symbol ? `  [${top.symbol}]` : '';
    let line = `${i + 1}. ${x.file}${range}${sym}  (相似度 ${x.score})`;
    if (x.hits && x.hits.length > 1) {
      line += '\n' + x.hits.slice(1).map(h => `     L${h.line}-${h.end}${h.symbol ? ' ' + h.symbol : ''}  (${h.score})`).join('\n');
    }
    if (x.related && x.related.length) line += `\n     ↳ 相关文件（import 关联）: ${x.related.join(', ')}`;
    return line;
  }).join('\n');
  const note = r.update && r.update.pending ? `\n（索引仍有 ${r.update.pending} 个块待建立，已优先检索当前已索引部分）` : '';
  return head + '\n' + body + note;
}

module.exports = {
  INDEX_VERSION,
  DEFAULT_MODEL,
  cacheDirFor,
  indexFileFor,
  resolveEmbeddingConfig,
  normalizeEmbeddingBaseUrl,
  embeddingsUrl,
  encodeVec,
  decodeVec,
  normalizeVec,
  dot,
  chunkSource,
  requestEmbeddings,
  updateVectorIndex,
  loadIndex,
  searchVector,
  formatVectorResults
};

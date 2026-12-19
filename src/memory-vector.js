/**
 * 记忆语义检索：零依赖的 TF-IDF 向量（词袋 + 中文二元组）余弦相似度。
 *
 * 不依赖 embedding 模型：把每条记忆和查询切成「英文单词 / 数字」与「中文二元组 + 单字」，
 * 按 TF-IDF 加权后计算余弦相似度，再与关键字包含得分融合排序。
 * 对中英文混合的短记忆（偏好、约定、结论）效果足够好，且完全离线、零额外依赖。
 */

const STOP_WORDS = new Set(['the', 'a', 'an', 'is', 'are', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'it', 'this', 'that', 'with', 'be', 'as', 'at', 'by', 'from']);

/** 分词：英文/数字按词，中文按二元组（长度 1 时取单字） */
function tokenize(text) {
  const s = String(text == null ? '' : text).toLowerCase();
  const tokens = [];
  const re = /[a-z0-9_]+|[\u4e00-\u9fff]+/g;
  let m;
  while ((m = re.exec(s))) {
    const part = m[0];
    if (/^[a-z0-9_]+$/.test(part)) {
      if (part.length >= 2 && !STOP_WORDS.has(part)) tokens.push(part);
    } else {
      if (part.length === 1) { tokens.push(part); continue; }
      for (let i = 0; i < part.length - 1; i++) tokens.push(part.slice(i, i + 2));
      // 同时保留单字，缓解「记忆/记住」这类二元组不重叠的问题
      for (const ch of part) tokens.push(ch);
    }
  }
  return tokens;
}

/** 文本 → 稀疏词频向量 { term: count } */
function termFreq(text) {
  const tf = Object.create(null);
  for (const t of tokenize(text)) tf[t] = (tf[t] || 0) + 1;
  return tf;
}

function buildIdf(docs) {
  const df = Object.create(null);
  for (const d of docs) {
    for (const t of Object.keys(termFreq(d))) df[t] = (df[t] || 0) + 1;
  }
  const idf = Object.create(null);
  const n = docs.length;
  for (const t of Object.keys(df)) idf[t] = Math.log(1 + n / (1 + df[t]));
  return idf;
}

function vectorize(text, idf) {
  const tf = termFreq(text);
  const vec = Object.create(null);
  let norm = 0;
  for (const t of Object.keys(tf)) {
    const w = (1 + Math.log(tf[t])) * (idf && idf[t] != null ? idf[t] : 1);
    vec[t] = w;
    norm += w * w;
  }
  return { vec, norm: Math.sqrt(norm) };
}

function cosine(a, b) {
  if (!a || !b || !a.norm || !b.norm) return 0;
  let dot = 0;
  const [small, big] = Object.keys(a.vec).length <= Object.keys(b.vec).length ? [a.vec, b.vec] : [b.vec, a.vec];
  for (const t of Object.keys(small)) if (big[t] != null) dot += small[t] * big[t];
  return dot / (a.norm * b.norm);
}

/**
 * 对候选文本按语义相似度排序。
 * @param {string[]} texts
 * @param {string} query
 * @param {{keywordBonus?:number}} [opts]
 * @returns {Array<{index:number, score:number, semantic:number, keyword:boolean}>} 按 score 降序
 */
function rankBySimilarity(texts, query, opts = {}) {
  const list = Array.isArray(texts) ? texts.map(t => String(t == null ? '' : t)) : [];
  const q = String(query == null ? '' : query).trim().toLowerCase();
  if (!list.length) return [];
  if (!q) return list.map((_, index) => ({ index, score: 0, semantic: 0, keyword: false }));
  const idf = buildIdf(list.concat([q]));
  const qv = vectorize(q, idf);
  const keywordBonus = opts.keywordBonus != null ? opts.keywordBonus : 0.6;
  const rows = list.map((text, index) => {
    const semantic = cosine(qv, vectorize(text, idf));
    const keyword = text.toLowerCase().includes(q);
    // 关键字命中的精确子串给固定加成，语义相近但措辞不同的条目也能被召回
    const score = semantic + (keyword ? keywordBonus : 0);
    return { index, score, semantic, keyword };
  });
  rows.sort((a, b) => b.score - a.score || a.index - b.index);
  return rows;
}

module.exports = { tokenize, termFreq, buildIdf, vectorize, cosine, rankBySimilarity, STOP_WORDS };

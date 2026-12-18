/**
 * Tokenizer - 精确 token 计数（优先真实 BPE 分词库，失败时回退到校准后的估算）
 *
 * 使用 gpt-tokenizer（纯 JS，无原生依赖）：
 *   - o200k_base：GPT-4o / GPT-4.1 / GPT-5 等新模型
 *   - cl100k_base：GPT-4 / GPT-3.5 / 多数 OpenAI 兼容网关 / DeepSeek
 *   - Anthropic 系列没有公开的本地分词器，cl100k_base 的计数误差通常在 ±5% 以内，
 *     作为近似比按字符估算准确得多。
 * 可用环境变量 APICODE_TOKENIZER=cl100k|o200k 强制指定编码。
 */

let encCache = {};
function loadEncoding(name) {
  if (name in encCache) return encCache[name];
  let enc = null;
  try {
    if (name === 'o200k') enc = require('gpt-tokenizer/encoding/o200k_base');
    else enc = require('gpt-tokenizer/encoding/cl100k_base');
  } catch (e) {
    enc = null;
  }
  encCache[name] = enc;
  return enc;
}

/** 根据模型名选择编码：o200k（gpt-4o/4.1/5、o1/o3/o4）/ cl100k（其余） */
function encodingForModel(model) {
  const forced = String(process.env.APICODE_TOKENIZER || '').toLowerCase();
  if (forced === 'cl100k') return 'cl100k';
  if (forced === 'o200k') return 'o200k';
  const m = String(model || '').toLowerCase();
  if (/\b(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o1|o3|o4|chatgpt-4o)/.test(m)) return 'o200k';
  return 'cl100k';
}

/** 回退估算（分词库不可用时）：CJK 约 1 字 1 token，其余约 4 字符 1 token */
function fallbackEstimate(text) {
  const s = String(text == null ? '' : text);
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

/** 是否使用真实分词器 */
function isExact(model) {
  return !!loadEncoding(encodingForModel(model));
}

/** 统计一段文本的 token 数 */
function countTokens(text, model) {
  const s = String(text == null ? '' : text);
  if (!s) return 0;
  const enc = loadEncoding(encodingForModel(model));
  if (enc && typeof enc.encode === 'function') {
    try { return enc.encode(s).length; } catch (e) { /* fallthrough */ }
  }
  if (enc && typeof enc.countTokens === 'function') {
    try { return enc.countTokens(s); } catch (e) { /* fallthrough */ }
  }
  return fallbackEstimate(s);
}

module.exports = { countTokens, fallbackEstimate, encodingForModel, isExact };

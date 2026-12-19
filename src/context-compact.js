/**
 * 上下文压缩（/compact 与自动压缩）。
 *
 * 估算对话 token 数，超过阈值（默认 726K，可用环境变量 APICODE_COMPACT_AT 或
 * config.compactThreshold 覆盖）时，让模型把历史对话压成结构化摘要，
 * 用「摘要用户消息 + 助手确认」替换旧历史，只保留 system 提示。
 */

const DEFAULT_COMPACT_THRESHOLD = 726000;
const { countTokens } = require('./tokenizer');
const { getModelLimits } = require('./model-limits');

const SUMMARY_PREFIX = '【上下文压缩摘要】此前的对话因上下文过长已被压缩为以下摘要，请基于摘要与后续消息继续工作（不要重复已完成的操作，也不要向用户索要已列在摘要里的信息）：\n\n';
const SUMMARY_SUFFIX = '\n\n（以上是压缩前的对话历史摘要，原始消息已从上下文中移除。）';
const SUMMARY_ACK = '已了解上下文摘要，我会基于摘要继续之前的任务。';

const SUMMARIZER_SYSTEM = '你是一个对话摘要器。请把用户提供的对话历史压缩成一份信息密度高、结构清晰的中文摘要，供编码助手继续工作使用。只输出摘要正文，不要调用工具，不要寒暄。';

const SUMMARY_INSTRUCTIONS = `请把下面的对话历史压缩成结构化摘要，必须保留以下信息：
1. 用户的原始需求、目标与约束（包括明确说过的偏好/禁止事项）；
2. 已完成的修改：涉及的文件路径、改动要点（新增/删除/重命名了什么）；
3. 关键技术决策与原因、遇到的错误及解决办法；
4. 已执行的构建/测试命令及结果（通过/失败、失败原因）；
5. 尚未完成的任务、下一步计划、当前正在处理的文件或问题；
6. 重要的工具结果、数据、接口/配置细节（只保留结论，不复述大段原文）。
要求：用 Markdown 分节（## 用户需求 / ## 已完成工作 / ## 关键决策与发现 / ## 测试与构建 / ## 待办与下一步），简洁但不要遗漏关键路径和标识符。`;

/**
 * 解析自动压缩阈值（token 数）：
 *   1. 显式 config.compactThreshold 优先；
 *   2. 环境变量 APICODE_COMPACT_AT；
 *   3. 否则按模型真实上下文窗口自适应：取 min(726K, 窗口 × 0.8)，避免小窗口模型还没触发压缩就爆上下文。
 */
function resolveCompactThreshold(value, model) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  const env = Number(process.env.APICODE_COMPACT_AT);
  if (Number.isFinite(env) && env > 0) return Math.floor(env);
  if (model) {
    try {
      const win = getModelLimits(model).context;
      if (win > 0) return Math.max(4096, Math.min(DEFAULT_COMPACT_THRESHOLD, Math.floor(win * 0.8)));
    } catch (e) { /* ignore */ }
  }
  return DEFAULT_COMPACT_THRESHOLD;
}

/**
 * 估算一段文本的 token 数：
 *  - CJK 字符（中文/日文/韩文）约 1 字符 ≈ 1 token
 *  - 其他字符（英文、数字、符号）约 4 字符 ≈ 1 token
 * 这是一个不依赖 tokenizer 的保守近似值（宁高勿低，保证 726K 阈值可靠触发）。
 */
// 使用真实 BPE 分词器（gpt-tokenizer）；不可用时自动回退到按字符估算
function estimateTextTokens(text, model) {
  return countTokens(text, model);
}

function contentText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const b of content) {
      if (!b) continue;
      if (typeof b === 'string') parts.push(b);
      else if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'thinking' && typeof b.thinking === 'string') parts.push(b.thinking);
      else if (b.type === 'tool_use') parts.push(JSON.stringify(b.input || {}));
      else if (b.type === 'tool_result') parts.push(contentText(b.content));
      else if (b.type === 'image' || b.type === 'image_url') parts.push('[image]');
    }
    return parts.join('\n');
  }
  if (typeof content === 'object') {
    try { return JSON.stringify(content); } catch (e) { return String(content); }
  }
  return String(content);
}

function messageText(m) {
  if (!m || typeof m !== 'object') return '';
  let s = contentText(m.content);
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      const fn = tc && tc.function;
      if (fn) s += '\n[tool_call] ' + (fn.name || '') + ' ' + (fn.arguments || '');
    }
  }
  return s;
}

/** 估算消息数组 + system 提示的 token 总数（每条消息加少量协议开销） */
function estimateTokens(messages, systemPrompt, model) {
  let total = estimateTextTokens(systemPrompt || '', model);
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    if (!m) continue;
    if (m.role === 'system') { total += estimateTextTokens(contentText(m.content), model); continue; }
    total += 4 + estimateTextTokens(messageText(m), model);
  }
  return total;
}

/**
 * 局部压缩：只把较早的、体积较大的工具输出替换为占位摘要，保留最近 keepLast 条消息与全部对话文本。
 * 用于在达到整体压缩阈值之前先低成本回收上下文。
 * @returns {{messages:Array, changed:number, savedChars:number, beforeTokens:number, afterTokens:number}}
 */
function partialCompactMessages(messages, opts = {}) {
  const keepLast = Number.isFinite(Number(opts.keepLast)) && Number(opts.keepLast) >= 0 ? Math.floor(Number(opts.keepLast)) : 8;
  const maxChars = Number(opts.maxChars) > 0 ? Math.floor(Number(opts.maxChars)) : 600;
  const model = opts.model;
  const list = Array.isArray(messages) ? messages : [];
  const beforeTokens = estimateTokens(list, '', model);
  const cutoff = Math.max(0, list.length - keepLast);
  let changed = 0;
  let savedChars = 0;
  const placeholder = (len) => `[较早的工具输出已省略，原长 ${len} 字符；如仍需请重新调用相应工具]`;
  const out = list.map((m, idx) => {
    if (!m || idx >= cutoff) return m;
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > maxChars) {
      savedChars += m.content.length; changed++;
      return Object.assign({}, m, { content: placeholder(m.content.length) });
    }
    if (Array.isArray(m.content)) {
      let touched = false;
      const blocks = m.content.map(b => {
        if (!b || typeof b !== 'object') return b;
        if (b.type === 'tool_result') {
          const txt = contentText(b.content);
          if (txt.length > maxChars) { touched = true; savedChars += txt.length; return Object.assign({}, b, { content: placeholder(txt.length) }); }
        }
        if (b.type === 'text' && typeof b.text === 'string' && b.text.length > maxChars * 4) {
          touched = true; savedChars += b.text.length; return Object.assign({}, b, { text: b.text.slice(0, 200) + '…' + placeholder(b.text.length) });
        }
        return b;
      });
      if (touched) { changed++; return Object.assign({}, m, { content: blocks }); }
    }
    return m;
  });
  const afterTokens = estimateTokens(out, '', model);
  return { messages: out, changed, savedChars, beforeTokens, afterTokens };
}

function shouldCompact(messages, systemPrompt, threshold, model) {
  const limit = resolveCompactThreshold(threshold, model);
  return estimateTokens(messages, systemPrompt, model) >= limit;
}

function clip(s, n) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n) + `\n... [截断，原长 ${s.length} 字符]` : s;
}

const MAX_TRANSCRIPT_CHARS = 2000000;

/**
 * 把消息数组压成给摘要器看的纯文本记录。
 * 每条消息按角色做上限截断（工具结果最容易膨胀），总长超过上限时保留头尾。
 */
function buildTranscript(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const blocks = [];
  for (const m of list) {
    if (!m) continue;
    const role = m.role || '?';
    if (role === 'system') continue;
    let text = messageText(m).trim();
    if (!text) continue;
    let label = role;
    if (role === 'user') { text = clip(text, 40000); label = '用户'; }
    else if (role === 'assistant') { text = clip(text, 12000); label = '助手'; }
    else if (role === 'tool') { text = clip(text, 8000); label = `工具结果${m.tool_call_id ? ' ' + m.tool_call_id : ''}`; }
    blocks.push(`### [${label}]\n${text}`);
  }
  let out = blocks.join('\n\n');
  if (out.length > MAX_TRANSCRIPT_CHARS) {
    const half = Math.floor(MAX_TRANSCRIPT_CHARS / 2);
    out = out.slice(0, half) + '\n\n... [中间部分因过长已省略] ...\n\n' + out.slice(-half);
  }
  return out;
}

function buildSummaryPrompt(messages) {
  return SUMMARY_INSTRUCTIONS + '\n\n以下是对话历史：\n\n' + buildTranscript(messages);
}

/** 压缩后替换历史用的消息（OpenAI 含 system 在前；Anthropic 不含 system） */
function buildCompactedMessages(summary, type, systemPrompt) {
  const body = SUMMARY_PREFIX + String(summary || '').trim() + SUMMARY_SUFFIX;
  const hist = [
    { role: 'user', content: body },
    { role: 'assistant', content: SUMMARY_ACK }
  ];
  if (type === 'anthropic') return hist;
  return [{ role: 'system', content: systemPrompt || '' }, ...hist];
}

function countMessages(messages) {
  return Array.isArray(messages) ? messages.length : 0;
}

module.exports = {
  DEFAULT_COMPACT_THRESHOLD,
  SUMMARY_PREFIX,
  SUMMARY_SUFFIX,
  SUMMARY_ACK,
  SUMMARIZER_SYSTEM,
  SUMMARY_INSTRUCTIONS,
  resolveCompactThreshold,
  estimateTextTokens,
  estimateTokens,
  shouldCompact,
  buildTranscript,
  buildSummaryPrompt,
  buildCompactedMessages,
  countMessages,
  messageText,
  partialCompactMessages
};

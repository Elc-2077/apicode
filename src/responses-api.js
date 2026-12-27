/**
 * OpenAI Responses API（/responses）支持：
 *   - toResponsesRequest：把 Chat Completions 风格的 messages/tools 转成 Responses 请求
 *   - parseResponsesEvent：把 SSE 事件转成统一增量 { text, reasoning, toolCall, usage, done }
 *   - streamResponses：用 fetch 发起流式请求，逐事件回调（不依赖 openai SDK）
 * 在 config.json 中设置 "protocol": "responses"（或 apiType/apiFormat 为 responses）即启用。
 */

const crypto = require('crypto');

function toResponsesTools(tools) {
  return (Array.isArray(tools) ? tools : []).map(t => {
    if (t && t.type === 'function' && t.function) {
      return { type: 'function', name: t.function.name, description: t.function.description || '', parameters: t.function.parameters || { type: 'object', properties: {} } };
    }
    return t;
  });
}

function contentToParts(content) {
  if (content == null) return [];
  if (typeof content === 'string') return [{ type: 'input_text', text: content }];
  if (!Array.isArray(content)) return [{ type: 'input_text', text: String(content) }];
  const parts = [];
  for (const c of content) {
    if (typeof c === 'string') { parts.push({ type: 'input_text', text: c }); continue; }
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text') parts.push({ type: 'input_text', text: c.text || '' });
    else if (c.type === 'image_url') {
      const url = c.image_url && c.image_url.url ? c.image_url.url : c.image_url;
      if (url) parts.push({ type: 'input_image', image_url: url });
    } else if (c.type === 'file' && c.file?.file_data) {
      parts.push({ type: 'input_file', filename: c.file.filename, file_data: c.file.file_data });
    }
  }
  return parts;
}

/**
 * Chat Completions 风格 messages → Responses 请求字段 { instructions, input }
 */
function toResponsesInput(messages) {
  const instructions = [];
  const input = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || !m.role) continue;
    if (m.role === 'system') {
      const text = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map(c => c.text || '').join('\n') : '');
      if (text) instructions.push(text);
      continue;
    }
    if (m.role === 'user') {
      input.push({ role: 'user', content: contentToParts(m.content) });
      continue;
    }
    if (m.role === 'assistant') {
      if (typeof m.content === 'string' && m.content) {
        input.push({ role: 'assistant', content: [{ type: 'output_text', text: m.content }] });
      } else if (Array.isArray(m.content)) {
        const texts = m.content.map(c => (typeof c === 'string' ? c : c && c.text) || '').filter(Boolean).join('\n');
        if (texts) input.push({ role: 'assistant', content: [{ type: 'output_text', text: texts }] });
      }
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        input.push({ type: 'function_call', call_id: tc.id || tc.call_id || '', name: (tc.function && tc.function.name) || tc.name || '', arguments: (tc.function && tc.function.arguments) || tc.arguments || '{}' });
      }
      continue;
    }
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.tool_call_id || m.call_id || '', output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
    }
  }
  return { instructions: instructions.join('\n\n'), input };
}

function toResponsesRequest(opts = {}) {
  const { instructions, input } = toResponsesInput(opts.messages || []);
  const req = {
    model: opts.model,
    input,
    stream: opts.stream !== false
  };
  if (instructions) req.instructions = instructions;
  if (Array.isArray(opts.tools) && opts.tools.length) { req.tools = toResponsesTools(opts.tools); req.tool_choice = opts.tool_choice || 'auto'; }
  if (opts.max_tokens) req.max_output_tokens = opts.max_tokens;
  if (opts.reasoning_effort && opts.reasoning_effort !== 'off') {
    req.reasoning = { effort: opts.reasoning_effort };
    if (opts.reasoning_summary !== false) req.reasoning.summary = 'auto';
  }
  if (opts.temperature != null) req.temperature = opts.temperature;
  return req;
}

/**
 * 解析单个 Responses SSE 事件，返回增量对象：
 *   { type:'text', delta } | { type:'reasoning', delta } | { type:'tool_call', item } |
 *   { type:'usage', usage } | { type:'done', finishReason } | { type:'error', message } | null
 */
function parseResponsesEvent(evt) {
  if (!evt || typeof evt !== 'object') return null;
  const t = evt.type;
  if (t === 'response.output_text.delta') return { type: 'text', delta: evt.delta || '' };
  if (t === 'response.reasoning_summary_text.delta' || t === 'response.reasoning_text.delta') return { type: 'reasoning', delta: evt.delta || '' };
  if (t === 'response.output_item.done') {
    const item = evt.item;
    if (item && item.type === 'function_call') {
      return { type: 'tool_call', item: { id: item.call_id || item.id || '', name: item.name || '', arguments: item.arguments || '{}' } };
    }
    return null;
  }
  if (t === 'response.completed' || t === 'response.incomplete') {
    const resp = evt.response || {};
    const usage = resp.usage ? {
      inputTokens: resp.usage.input_tokens || 0,
      outputTokens: resp.usage.output_tokens || 0,
      totalTokens: resp.usage.total_tokens || (resp.usage.input_tokens || 0) + (resp.usage.output_tokens || 0),
      cachedTokens: resp.usage.input_tokens_details && resp.usage.input_tokens_details.cached_tokens || 0,
      reasoningTokens: (resp.usage.output_tokens_details && (resp.usage.output_tokens_details.reasoning_tokens || resp.usage.output_tokens_details.thinking_tokens))
        || (resp.usage.completion_tokens_details && (resp.usage.completion_tokens_details.reasoning_tokens || resp.usage.completion_tokens_details.thinking_tokens)) || 0
    } : null;
    const finishReason = t === 'response.incomplete'
      ? (resp.incomplete_details?.reason || 'incomplete') : 'stop';
    return { type: 'done', finishReason, usage, response: resp };
  }
  if (t === 'response.failed') return { type: 'error', message: (evt.response && evt.response.error && evt.response.error.message) || 'Response failed' };
  if (t === 'error') return { type: 'error', message: evt.message || (evt.error && evt.error.message) || 'error' };
  return null;
}

/** 把 SSE 文本流按空行切事件，解析 data: 行 */
function parseSseChunk(buffer) {
  const events = [];
  const parts = String(buffer).split(/\r?\n\r?\n/);
  const rest = parts.pop() || '';
  for (const part of parts) {
    const dataLines = part.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
    if (!dataLines.length) continue;
    const data = dataLines.join('\n');
    if (data === '[DONE]') continue;
    try { events.push(JSON.parse(data)); } catch (e) { /* ignore */ }
  }
  return { events, rest };
}

/**
 * 发起流式 Responses 请求；onEvent 收到 parseResponsesEvent 的结果。
 * 返回 { text, reasoning, toolCalls, usage, finishReason }
 */
async function streamResponses(opts = {}) {
  const fetchImpl = opts.fetchImpl || global.fetch;
  const base = String(opts.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '').replace(/\/v1$/i, '');
  const url = /\/responses$/.test(base) ? base : base + '/v1/responses';
  const req = toResponsesRequest(opts);
  const headers = Object.assign({ 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey || ''}` }, opts.headers || {});
  const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(req), signal: opts.signal });
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch (e) { /* ignore */ }
    const err = new Error(`Responses API 请求失败（HTTP ${res.status}）: ${body.slice(0, 500)}`);
    err.status = res.status;
    err.headers = res.headers;
    throw err;
  }
  const out = { text: '', reasoning: '', toolCalls: [], usage: null, finishReason: null, model: null };
  if (!req.stream) {
    const data = await res.json();
    for (const item of data.output || []) {
      if (item.type === 'message') for (const c of item.content || []) if (c.type === 'output_text') out.text += c.text || '';
      if (item.type === 'function_call') out.toolCalls.push({ id: item.call_id || item.id || ('call_' + crypto.randomBytes(4).toString('hex')), type: 'function', function: { name: item.name || '', arguments: item.arguments || '{}' } });
    }
    if (data.usage) out.usage = {
      inputTokens: data.usage.input_tokens || 0,
      outputTokens: data.usage.output_tokens || 0,
      totalTokens: data.usage.total_tokens || 0,
      cachedTokens: data.usage.input_tokens_details && data.usage.input_tokens_details.cached_tokens || 0,
      reasoningTokens: (data.usage.output_tokens_details && (data.usage.output_tokens_details.reasoning_tokens || data.usage.output_tokens_details.thinking_tokens))
        || (data.usage.completion_tokens_details && (data.usage.completion_tokens_details.reasoning_tokens || data.usage.completion_tokens_details.thinking_tokens)) || 0
    };
    out.model = data.model || null;
    out.finishReason = data.status === 'incomplete' ? (data.incomplete_details?.reason || 'incomplete') : 'stop';
    return out;
  }
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) {
    // 非流式 body（部分网关忽略 stream）
    const txt = await res.text();
    for (const evt of parseSseChunk(txt + '\n\n').events) {
      const inc = parseResponsesEvent(evt);
      if (inc && opts.onEvent) opts.onEvent(inc);
      applyIncrement(out, inc);
    }
    return out;
  }
  const dec = new TextDecoder('utf-8');
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parsed = parseSseChunk(buf);
    buf = parsed.rest;
    for (const evt of parsed.events) {
      const inc = parseResponsesEvent(evt);
      if (!inc) continue;
      if (opts.onEvent) opts.onEvent(inc);
      applyIncrement(out, inc);
      if (inc.type === 'error') { const err = new Error(inc.message); throw err; }
    }
  }
  if (buf.trim()) {
    for (const evt of parseSseChunk(buf + '\n\n').events) {
      const inc = parseResponsesEvent(evt);
      if (!inc) continue;
      if (opts.onEvent) opts.onEvent(inc);
      applyIncrement(out, inc);
      if (inc.type === 'error') { const err = new Error(inc.message); throw err; }
    }
  }
  return out;
}

function applyIncrement(out, inc) {
  if (!inc) return;
  if (inc.type === 'text') out.text += inc.delta;
  else if (inc.type === 'reasoning') out.reasoning += inc.delta;
  else if (inc.type === 'tool_call') {
    const id = inc.item.id || ('call_' + crypto.randomBytes(4).toString('hex'));
    out.toolCalls.push({ id, type: 'function', function: { name: inc.item.name, arguments: inc.item.arguments || '{}' } });
  } else if (inc.type === 'usage') out.usage = inc.usage;
  else if (inc.type === 'done') { out.finishReason = inc.finishReason; if (inc.usage) out.usage = inc.usage; if (inc.response && inc.response.model) out.model = inc.response.model; }
}

module.exports = { toResponsesTools, toResponsesInput, toResponsesRequest, parseResponsesEvent, parseSseChunk, streamResponses };

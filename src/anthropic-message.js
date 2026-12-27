'use strict';

// SDK 要求大输出走流式。部分托管模型的非流式上限只有 8192。
// 短请求保持原行为，长请求复用 SDK 的消息组装，避免自行拼接签名、工具参数和用量。
const MAX_NONSTREAMING_TOKENS = 8192;

async function requestAnthropic(messages, { signal, ...body }) {
  if (body.max_tokens <= MAX_NONSTREAMING_TOKENS) return messages.create(body, {signal});
  const pending = messages.create({...body, stream:true}, {signal});
  // 一些兼容客户端只实现 create()，没有 SDK 的 APIPromise。
  if (typeof pending.withResponse !== 'function') return pending;
  const {data, response} = await pending.withResponse();
  // 有的网关接受 stream 却只返回一条完整 JSON。直接消费同一响应，禁止重复请求。
  if (/\bjson\b/i.test(response.headers.get('content-type') || '')) {
    const message = await response.json();
    if (!Array.isArray(message?.content)) throw new Error('Anthropic 未返回有效消息');
    return message;
  }
  return data;
}

// 在参数兼容和网络重试之外读取流。收到部分内容后断线，不能自动重发或执行半截工具调用。
async function readAnthropicMessage(raw, signal, touch) {
  signal?.throwIfAborted();
  if (typeof raw?.toReadableStream !== 'function') return raw;
  const { MessageStream } = require('@anthropic-ai/sdk/lib/MessageStream');
  const stream = MessageStream.fromReadableStream(raw.toReadableStream());
  const fragments = new Map();
  stream.on('streamEvent', event => {
    touch?.();
    if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') {
      const pieces = fragments.get(event.index) || [];
      pieces.push(event.delta.partial_json);
      fragments.set(event.index, pieces);
    }
  });
  const message = await stream.finalMessage();
  signal?.throwIfAborted();
  // SDK 允许预览不完整的工具参数。只有正常结束、参数完整的工具调用才可以执行。
  if (message.stop_reason === 'tool_use') {
    for (const [index, parts] of fragments) {
      if (message.content[index]?.type !== 'tool_use') continue;
      try {
        const input = JSON.parse(parts.join(''));
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
        message.content[index].input = input;
      } catch {
        throw new Error('Anthropic 工具参数不完整，已停止执行');
      }
    }
  }
  return message;
}

module.exports = { requestAnthropic, readAnthropicMessage };

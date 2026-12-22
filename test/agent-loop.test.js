/**
 * Agent 对话循环测试（不访问网络，mock 模型客户端）：
 *   - OpenAI 兼容：工具调用 → 本地执行 → 结果回灌 → 最终回答
 *   - 工具权限：deny 规则拦截、确认框拒绝时不落盘
 *   - Anthropic：tool_use → tool_result → 最终回答
 *   - 子 Agent / hooks 等主路径之外的基本错误处理（中止信号）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Agent = require('../src/agent');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-loop-'));
}

function makeAgent(overrides = {}) {
  const rootDir = overrides.rootDir || tmpDir();
  return new Agent(Object.assign({
    type: 'openai', apiKey: 'test-key', model: 'gpt-4o', baseUrl: 'https://api.example.com',
    rootDir, reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false,
    retry: { retries: 0, baseDelayMs: 1, maxDelayMs: 2 }
  }, overrides));
}

/** 生成一段 OpenAI 流式 chunk 序列：先给工具调用（或文本），最后一个 chunk 带 usage */
function openAIToolCallChunk(id, name, args) {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
  ];
}
function openAITextChunk(text) {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }
  ];
}

/** 按顺序返回预设响应的 OpenAI mock client，并记录每次请求 */
function mockOpenAIClient(responses) {
  const requests = [];
  const client = {
    chat: {
      completions: {
        create: async (opts) => {
          requests.push(opts);
          const next = responses.shift();
          if (!next) throw new Error('mock: 没有更多预设响应');
          if (typeof next === 'function') return next(opts);
          return next;
        }
      }
    }
  };
  return { client, requests };
}

test('agent loop (OpenAI): 工具调用 → 本地执行 → 结果回灌 → 最终回答', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'hello world', 'utf8');
  const a = makeAgent({ rootDir });
  const { client, requests } = mockOpenAIClient([
    openAIToolCallChunk('call_1', 'read_file', { path: 'a.txt' }),
    openAITextChunk('文件内容是 hello world')
  ]);
  a.client = client;

  const events = { texts: [], starts: [], results: [], notices: [] };
  const res = await a.run('读取 a.txt', {
    onText: (t) => events.texts.push(t),
    onToolStart: (e) => events.starts.push(e),
    onToolResult: (e) => events.results.push(e),
    onNotice: (n) => events.notices.push(n)
  });

  assert.strictEqual(res.content, '文件内容是 hello world');
  assert.strictEqual(requests.length, 2, '工具调用后应再请求一次模型');
  // 第二次请求携带了工具结果
  const secondMsgs = requests[1].messages;
  const toolMsg = secondMsgs.find(m => m.role === 'tool' && m.tool_call_id === 'call_1');
  assert.ok(toolMsg, '历史里应有 tool 消息');
  assert.match(toolMsg.content, /hello world/);
  // 助手消息记录了 tool_calls，内容为 null
  const asst = secondMsgs.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.ok(asst && asst.content === null);
  assert.strictEqual(asst.tool_calls[0].function.name, 'read_file');
  // hooks 回调
  assert.deepStrictEqual(events.starts.map(e => e.name), ['read_file']);
  assert.deepStrictEqual(events.results.map(e => e.name), ['read_file']);
  assert.match(events.results[0].result, /hello world/);
  assert.strictEqual(events.texts.join(''), '文件内容是 hello world');
  // usage 累计
  assert.strictEqual(res.usage.totalTokens, 30);
  assert.strictEqual(res.usage.inputTokens, 22);
  assert.strictEqual(res.usage.outputTokens, 8);
  // 请求带上了工具 schema 与系统消息
  assert.ok(requests[0].tools.some(t => t.function.name === 'read_file'));
  assert.strictEqual(requests[0].messages[0].role, 'system');
});

test('agent loop (OpenAI): 权限规则 deny 拦截工具调用，不弹确认', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'secret.txt'), 'original', 'utf8');
  const a = makeAgent({ rootDir, permissions: { deny: ['write_file(secret.txt)'] } });
  const { client } = mockOpenAIClient([
    openAIToolCallChunk('call_w', 'write_file', { path: 'secret.txt', content: 'hacked' }),
    openAITextChunk('被权限规则拒绝了')
  ]);
  a.client = client;
  let confirmCalled = 0;
  const results = [];
  const res = await a.run('改文件', {
    confirm: async () => { confirmCalled++; return true; },
    onToolResult: (e) => results.push(e)
  });
  assert.strictEqual(res.content, '被权限规则拒绝了');
  assert.strictEqual(confirmCalled, 0, 'deny 规则不应触发确认框');
  assert.strictEqual(results.length, 1);
  assert.match(results[0].result, /权限规则拒绝/);
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'secret.txt'), 'utf8'), 'original', '被拒绝的写入不能落盘');
});

test('agent loop (OpenAI): 确认框拒绝时不落盘，同意时落盘', async () => {
  const rootDir = tmpDir();
  const a = makeAgent({ rootDir });
  const { client } = mockOpenAIClient([
    openAIToolCallChunk('c1', 'write_file', { path: 'new.txt', content: 'v1' }),
    openAITextChunk('好的，不写'),
    openAIToolCallChunk('c2', 'write_file', { path: 'new.txt', content: 'v2' }),
    openAITextChunk('已写入')
  ]);
  a.client = client;

  const asked = [];
  const r1 = await a.run('写 new.txt', { confirm: async (req) => { asked.push(req); return false; } });
  assert.strictEqual(r1.content, '好的，不写');
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(asked[0].name, 'write_file');
  assert.ok(!fs.existsSync(path.join(rootDir, 'new.txt')), '拒绝确认后不应创建文件');

  const r2 = await a.run('再写 new.txt', { confirm: async (req) => { asked.push(req); return true; } });
  assert.strictEqual(r2.content, '已写入');
  assert.strictEqual(fs.readFileSync(path.join(rootDir, 'new.txt'), 'utf8'), 'v2');
});

test('agent loop (OpenAI): 并行工具调用一次执行多个工具', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'x.txt'), 'X', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'y.txt'), 'Y', 'utf8');
  const a = makeAgent({ rootDir });
  const chunks = [
    { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'p1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'x.txt' }) } },
      { index: 1, id: 'p2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'y.txt' }) } }
    ] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }
  ];
  const { client } = mockOpenAIClient([chunks, openAITextChunk('读完了')]);
  a.client = client;
  const results = [];
  const res = await a.run('同时读两个文件', { onToolResult: (e) => results.push(e) });
  assert.strictEqual(res.content, '读完了');
  assert.strictEqual(results.length, 2);
  const byId = Object.fromEntries(results.map(e => [e.id, e.result]));
  assert.match(byId.p1, /X/);
  assert.match(byId.p2, /Y/);
});

test('agent loop (OpenAI): 用户中止（AbortSignal）返回中断结果', async () => {
  const rootDir = tmpDir();
  const a = makeAgent({ rootDir });
  const ctrl = new AbortController();
  const { client } = mockOpenAIClient([
    async (opts) => {
      ctrl.abort();
      const err = new Error('aborted'); err.name = 'AbortError';
      throw err;
    }
  ]);
  a.client = client;
  const res = await a.run('会被中断', { signal: ctrl.signal });
  assert.match(res.content, /中断/);
});

test('agent loop (Anthropic): tool_use → tool_result → 最终回答', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'n.txt'), '42', 'utf8');
  const a = makeAgent({ rootDir, type: 'anthropic', model: 'claude-sonnet-5-5' });
  const requests = [];
  const responses = [
    {
      content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'n.txt' } }],
      stop_reason: 'tool_use', usage: { input_tokens: 7, output_tokens: 3 }
    },
    {
      content: [{ type: 'text', text: '答案是 42' }],
      stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 4 }
    }
  ];
  a.client = { messages: { create: async (opts) => { requests.push(opts); return responses.shift(); } } };
  const results = [];
  const res = await a.run('读取 n.txt', { onToolResult: (e) => results.push(e) });
  assert.strictEqual(res.content, '答案是 42');
  assert.strictEqual(requests.length, 2);
  const second = requests[1].messages;
  const tr = second.find(m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result'));
  assert.ok(tr, '第二次请求应包含 tool_result');
  assert.match(tr.content[0].content, /42/);
  assert.strictEqual(results[0].name, 'read_file');
  assert.strictEqual(res.usage.totalTokens, 23);
});

test('agent loop (OpenAI): 工具调用前的说明文字保留在助手消息 content 中', async () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'hi', 'utf8');
  const a = makeAgent({ rootDir });
  const first = [
    { choices: [{ delta: { content: '我先读取文件。' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
  ];
  const { client, requests } = mockOpenAIClient([first, openAITextChunk('完成')]);
  a.client = client;
  const res = await a.run('读文件', {});
  assert.strictEqual(res.content, '完成');
  const asst = requests[1].messages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.ok(asst);
  assert.strictEqual(asst.content, '我先读取文件。');
  assert.strictEqual(asst.tool_calls[0].function.name, 'read_file');
});

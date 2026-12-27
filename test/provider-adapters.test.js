// ProviderAdapter 适配层测试：usage 归一化、executeRequest（成功 / 重试 / 中断 / 超时 / max_tokens 调低 / 诊断记账）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Agent = require('../src/agent');
const adapters = require('../src/provider-adapters');
const { openaiAdapter, anthropicAdapter, responsesAdapter, executeRequest, executeToolBatch } = adapters;

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-adapter-')); }

function makeAgent(extra = {}) {
  const rootDir = extra.rootDir || tmpDir();
  return new Agent(Object.assign({
    type: 'openai', apiKey: 'test-key', model: 'gpt-4o', baseUrl: 'https://api.example.com/v1',
    rootDir, reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false,
    sessionState: { todos: [], memoryNotes: [] }, retry: { retries: 1, baseDelayMs: 1, maxDelayMs: 5 }
  }, extra));
}

function streamOf(chunks) {
  return (async function* () { for (const c of chunks) yield c; })();
}

test('adapter: usageTotals 三端归一化', () => {
  assert.deepEqual(openaiAdapter.usageTotals({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } }),
    { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedTokens: 60, cacheWriteTokens: 0, cost: { inputTokens: 100, outputTokens: 20, cachedTokens: 60 } });
  assert.deepEqual(anthropicAdapter.usageTotals({ input_tokens: 80, output_tokens: 10, cache_read_input_tokens: 40, cache_creation_input_tokens: 5 }),
    { inputTokens: 80, outputTokens: 10, totalTokens: 90, cachedTokens: 40, cacheWriteTokens: 5, cost: { inputTokens: 80, outputTokens: 10, cachedTokens: 40 } });
  const r = responsesAdapter.usageTotals({ inputTokens: 11, outputTokens: 7, totalTokens: 18, cachedTokens: 3 });
  assert.equal(r.inputTokens, 11); assert.equal(r.outputTokens, 7); assert.equal(r.totalTokens, 18); assert.equal(r.cachedTokens, 3);
  assert.equal(openaiAdapter.usageTotals(null).inputTokens, 0);
  assert.equal(adapters.getAdapter('anthropic'), anthropicAdapter);
  assert.equal(adapters.getAdapter('responses'), responsesAdapter);
  assert.equal(adapters.getAdapter('whatever'), openaiAdapter);
});

test('adapter: executeRequest(openai) 汇总文本 / 思考 / 工具调用 / 用量 / 诊断', async () => {
  const a = makeAgent();
  const seen = [];
  a._recordTurnDiagnostics = (e) => { seen.push(e); return e; };
  a.client = { chat: { completions: { create: async (opts) => {
    assert.equal(opts.model, 'gpt-4o');
    assert.equal(opts.stream, true);
    assert.equal(opts.tool_choice, 'auto');
    return streamOf([
      { model: 'gpt-4o-2024-08-06', choices: [{ delta: { reasoning_content: '先想' } }] },
      { choices: [{ delta: { content: '你好' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.js"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 8, total_tokens: 58, prompt_tokens_details: { cached_tokens: 20 } } }
    ]);
  } } } };
  const texts = []; const reasonings = [];
  const r = await executeRequest(a, { onText: d => texts.push(d), onReasoning: d => reasonings.push(d) }, 0, openaiAdapter);
  assert.equal(r.kind, 'ok');
  assert.equal(r.result.text, '你好');
  assert.equal(r.result.reasoningText, '先想');
  assert.equal(r.result.toolCalls.length, 1);
  assert.equal(r.result.toolCalls[0].function.name, 'read_file');
  assert.equal(r.result.toolCalls[0].function.arguments, '{"path":"a.js"}');
  assert.equal(r.result.actualModel, 'gpt-4o-2024-08-06');
  assert.equal(r.result.finishReason, 'tool_calls');
  assert.deepEqual(texts, ['你好']); assert.deepEqual(reasonings, ['先想']);
  assert.equal(a.usage.inputTokens, 50); assert.equal(a.usage.outputTokens, 8); assert.equal(a.usage.totalTokens, 58);
  assert.equal(r.totals.cachedTokens, 20);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].protocol, 'openai');
  assert.equal(seen[0].actualModel, 'gpt-4o-2024-08-06');
  assert.equal(typeof seen[0].latencyMs, 'number');
  assert.equal(r.result.maxTokens, r.ctx.requestOptions.max_tokens);
});

test('adapter: executeRequest(anthropic) 解析 text / thinking / tool_use 与缓存用量', async () => {
  const a = makeAgent({ type: 'anthropic', model: 'claude-sonnet-5-6', baseUrl: 'https://api.anthropic.com' });
  a.client = { messages: { create: async (opts) => {
    // 提示缓存默认开启：system 是带 cache_control 的块数组
    const sysText = typeof opts.system === 'string' ? opts.system : (opts.system || []).map(b => b.text).join('');
    assert.ok(sysText.includes('专业的编码助手'));
    assert.ok(opts.tools.length > 0);
    return {
      model: 'claude-sonnet-5-6', stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: '分析一下', signature: 'sig' },
        { type: 'text', text: '我来读文件' },
        { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'x.js' } }
      ],
      usage: { input_tokens: 30, output_tokens: 12, cache_read_input_tokens: 100 }
    };
  } } };
  const r = await executeRequest(a, {}, 0, anthropicAdapter);
  assert.equal(r.kind, 'ok');
  assert.equal(r.result.text, '我来读文件');
  assert.equal(r.result.reasoningText, '分析一下');
  assert.equal(r.result.hadThinking, true);
  assert.equal(r.result.toolCalls.length, 1);
  assert.equal(r.result.toolCalls[0].name, 'read_file');
  assert.equal(r.result.stopReason, 'tool_use');
  assert.equal(r.result.content.length, 3);
  assert.equal(a.usage.inputTokens, 30); assert.equal(a.usage.outputTokens, 12); assert.equal(a.usage.totalTokens, 42);
  assert.equal(r.totals.cachedTokens, 100);
});

test('adapter: executeRequest 可重试错误会重试并提示', async () => {
  const a = makeAgent();
  let calls = 0;
  a.client = { chat: { completions: { create: async () => {
    calls++;
    if (calls === 1) { const e = new Error('rate limited'); e.status = 429; throw e; }
    return streamOf([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
  } } } };
  const notices = [];
  const r = await executeRequest(a, { onNotice: n => notices.push(n) }, 0, openaiAdapter);
  assert.equal(r.kind, 'ok');
  assert.equal(calls, 2);
  assert.ok(notices.some(n => n.includes('重试')));
  assert.equal(r.result.text, 'ok');
});

test('adapter: executeRequest 中断返回 aborted，超时抛统一超时错误', async () => {
  const a = makeAgent();
  a.client = { chat: { completions: { create: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } } } };
  const r = await executeRequest(a, {}, 0, openaiAdapter);
  assert.equal(r.kind, 'aborted');

  // 超时：流一直没数据，空闲计时器触发中止
  const b = makeAgent({ streamIdleMs: 25 });
  b.client = { chat: { completions: { create: async (body, opts) => (async function* () {
    assert.ok(!('signal' in body));
    await new Promise((_, rej) => {
      if (opts.signal.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; return rej(e); }
      opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
    });
  })() } } };
  await assert.rejects(() => executeRequest(b, {}, 0, openaiAdapter), /超时/);
});

test('adapter: executeRequest 遇到 max_tokens 不被接受时自动调低（shrink）', async () => {
  const a = makeAgent({ maxOutputTokens: 8000 });
  let first = true;
  a.client = { chat: { completions: { create: async (opts) => {
    if (first) { first = false; const e = new Error('max_tokens is too large: maximum is 4096'); e.status = 400; throw e; }
    assert.ok(opts.max_tokens <= 4096, '调低后的 max_tokens=' + opts.max_tokens);
    return streamOf([{ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }]);
  } } } };
  const notices = [];
  const r1 = await executeRequest(a, { onNotice: n => notices.push(n) }, 0, openaiAdapter);
  assert.equal(r1.kind, 'shrink');
  assert.ok(a._autoMaxTokensCap > 0 && a._autoMaxTokensCap <= 4096);
  assert.ok(notices.some(n => n.includes('自动调低')));
  const r2 = await executeRequest(a, {}, 0, openaiAdapter);
  assert.equal(r2.kind, 'ok');
  assert.equal(r2.result.text, 'done');
});

test('adapter: executeToolBatch 并行执行并回传 span / onToolStart / onToolResult', async () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello', 'utf8');
  const a = makeAgent({ rootDir: root, maxParallelTools: 2 });
  const starts = []; const results = [];
  const hooks = { onToolStart: s => starts.push(s), onToolResult: r => results.push(r) };
  const out = await executeToolBatch(a, [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }, { id: 'c2', name: 'list_dir', args: { path: '.' } }], hooks, (c) => ({ id: c.id, name: c.name, args: c.args }));
  assert.equal(out.length, 2);
  assert.ok(out[0].result.includes('hello'));
  assert.ok(out[1].result.includes('a.txt'));
  assert.equal(starts.length, 2);
  assert.equal(results.length, 2);
  assert.deepEqual(starts.map(s => s.id).sort(), ['c1', 'c2']);
});

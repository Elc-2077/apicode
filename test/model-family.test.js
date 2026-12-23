// 按模型家族（Claude / GPT / DeepSeek）差异化提示词与失败自纠偏测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-mf-home-'));
process.env.APICODE_FAMILY_TUNING = '';
process.env.APICODE_FAMILY_CORRECTION = '';
const mf = require('../src/model-family');
const Agent = require('../src/agent');
const { buildSystemPrompt } = require('../src/agent-prompt');
const { executeToolBatch } = require('../src/provider-adapters');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-mf-')); }
function streamOf(chunks) { return (async function* () { for (const c of chunks) yield c; })(); }
function textChunks(text) {
  return [
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }
  ];
}
function toolChunks(id, name, rawArgs) {
  return [
    { choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: rawArgs } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }
  ];
}
function makeAgent(extra = {}) {
  const rootDir = extra.rootDir || tmpDir();
  return new Agent(Object.assign({
    type: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://api.example.com/v1', rootDir,
    reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false,
    sessionState: { todos: [], memoryNotes: [] }, retry: { retries: 0, baseDelayMs: 1, maxDelayMs: 2 }, maxSteps: 8
  }, extra));
}
function mockClient(responses) {
  const requests = [];
  const client = { chat: { completions: { create: async (opts) => {
    requests.push(opts);
    const next = responses.shift();
    if (!next) throw new Error('mock: 没有更多预设响应');
    return streamOf(next);
  } } } };
  return { client, requests };
}

test('model-family: classifyFamily 识别 Claude / GPT / DeepSeek / 通用', () => {
  assert.equal(mf.classifyFamily('claude-sonnet-5-6', 'openai'), 'claude');
  assert.equal(mf.classifyFamily('anthropic/claude-opus-5-6', 'openai'), 'claude');
  assert.equal(mf.classifyFamily('gpt-4o', 'openai'), 'gpt');
  assert.equal(mf.classifyFamily('gpt-5.1-codex', 'responses'), 'gpt');
  assert.equal(mf.classifyFamily('o3-mini', 'openai'), 'gpt');
  assert.equal(mf.classifyFamily('openai/o4-mini', 'openai'), 'gpt');
  assert.equal(mf.classifyFamily('deepseek-chat', 'openai'), 'deepseek');
  assert.equal(mf.classifyFamily('deepseek-reasoner', 'openai'), 'deepseek');
  assert.equal(mf.classifyFamily('qwen-max', 'openai'), 'generic');
  assert.equal(mf.classifyFamily('glm-4.6', 'openai'), 'generic');
  // 模型名看不出家族时按协议兜底
  assert.equal(mf.classifyFamily('', 'anthropic'), 'claude');
  assert.equal(mf.classifyFamily('', 'openai'), 'generic');
  assert.equal(mf.getFamilyProfile('claude-sonnet-5-6').label, 'Claude');
  assert.equal(mf.getFamilyProfile('deepseek-chat').label, 'DeepSeek');
});

test('model-family: 系统提示词按家族追加不同调优段落，通用模型 / 关闭开关不追加', () => {
  const claude = buildSystemPrompt('claude-sonnet-5-6', [], 'code', { mode: 'default' });
  const gpt = buildSystemPrompt('gpt-4o', [], 'code', { mode: 'default' });
  const ds = buildSystemPrompt('deepseek-chat', [], 'code', { mode: 'default' });
  const other = buildSystemPrompt('qwen-max', [], 'code', { mode: 'default' });
  assert.ok(claude.includes('【模型调优 · Claude】'));
  assert.ok(gpt.includes('【模型调优 · GPT】'));
  assert.ok(ds.includes('【模型调优 · DeepSeek】'));
  assert.ok(!other.includes('【模型调优'));
  assert.ok(!claude.includes('【模型调优 · GPT】') && !gpt.includes('【模型调优 · DeepSeek】'));
  assert.notEqual(claude, gpt);
  // 段落位置在风格段落之前、AGENTS.md 之后
  const withAgents = buildSystemPrompt('deepseek-chat', [], 'code', { mode: 'default', agentsMd: { files: ['AGENTS.md'], text: '# 规范\n使用 node:test', chars: 20 } });
  assert.ok(withAgents.indexOf('使用 node:test') < withAgents.indexOf('【模型调优 · DeepSeek】'));
  // 关闭调优：与通用模型一致的提示词
  const off = buildSystemPrompt('gpt-4o', [], 'code', { mode: 'default', familyTuning: false });
  assert.ok(!off.includes('【模型调优'));
  assert.equal(off.replace(/gpt-4o/g, 'qwen-max'), other);
  // Agent 集成：按模型名自动附加；config.familyTuning=false 可关闭
  const a = makeAgent({ model: 'deepseek-chat' });
  assert.ok(a.systemPrompt.includes('【模型调优 · DeepSeek】'));
  const b = makeAgent({ model: 'deepseek-chat', familyTuning: false });
  assert.ok(!b.systemPrompt.includes('【模型调优'));
  // 同一提示词重复构建逐字节一致（不影响 Prompt Cache 前缀）
  assert.equal(buildSystemPrompt('gpt-4o', [], 'code', { mode: 'default' }), gpt);
});

test('model-family: familyNudge 按家族给出不同纠偏文案并替换占位符', () => {
  const g = mf.familyNudge('malformedArgs', 'gpt-4o', 'openai', { name: 'edit_file', error: 'Unexpected token' });
  const d = mf.familyNudge('malformedArgs', 'deepseek-chat', 'openai', { name: 'edit_file', error: 'Unexpected token' });
  const c = mf.familyNudge('malformedArgs', 'claude-sonnet-5-6', 'openai', { name: 'edit_file', error: 'Unexpected token' });
  for (const s of [g, d, c]) {
    assert.ok(s.includes('edit_file') && s.includes('Unexpected token') && s.includes('JSON'));
  }
  assert.notEqual(g, d);
  assert.notEqual(d, c);
  assert.ok(d.includes('arguments'), 'DeepSeek 提示强调 arguments 必须是合法 JSON');
  const loop = mf.familyNudge('toolLoop', 'deepseek-chat', 'openai', { name: 'grep', count: 2 });
  assert.ok(loop.includes('自纠偏') && loop.includes('grep') && loop.includes('2'));
  const e = mf.familyNudge('empty', 'claude-sonnet-5-6', 'openai');
  assert.ok(e.includes('没有返回正文'));
  assert.ok(mf.familyNudge('empty', 'qwen-max', 'openai').includes('没有返回正文'));
  // 重复调用计数：相同参数累计、不同参数重置；DeepSeek 阈值 2，GPT 阈值 3
  const a = { model: 'deepseek-chat', type: 'openai' };
  assert.deepEqual(mf.trackToolRepeat(a, 'read_file', { path: 'a.js' }), { count: 1, repeated: false });
  assert.deepEqual(mf.trackToolRepeat(a, 'read_file', { path: 'a.js' }), { count: 2, repeated: true });
  assert.deepEqual(mf.trackToolRepeat(a, 'read_file', { path: 'b.js' }), { count: 1, repeated: false });
  assert.deepEqual(mf.trackToolRepeat(a, 'read_file', { path: 'b.js' }), { count: 2, repeated: true });
  assert.equal(mf.stableArgsKey({ b: 1, a: 2 }), mf.stableArgsKey({ a: 2, b: 1 }));
});

test('model-family: 工具参数不是合法 JSON 时不执行工具，返回按家族定制的纠偏结果', async () => {
  const root = tmpDir();
  const a = makeAgent({ model: 'deepseek-chat', rootDir: root });
  const results = [];
  const out = await executeToolBatch(a, [{ id: 'c1', name: 'write_file', args: {} }], { onToolResult: r => results.push(r) },
    () => ({ id: 'c1', name: 'write_file', args: {}, parseError: new SyntaxError('Expected } in JSON') }));
  const res = String(out[0].result);
  assert.ok(res.startsWith('❌'));
  assert.ok(res.includes('write_file') && res.includes('Expected } in JSON'));
  assert.ok(res.includes('arguments'), '应使用 DeepSeek 的纠偏文案');
  assert.equal(results.length, 1);
  assert.ok(!fs.existsSync(path.join(root, 'x.txt')), '参数解析失败时不应执行工具');
});

test('model-family (OpenAI runner): 非法 JSON 参数、空响应与重复调用都触发对应的家族纠偏', async () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello', 'utf8');
  // 1) 第一次工具调用参数是坏 JSON → 不执行，回灌纠偏结果；模型随后重复相同坏调用；再给最终文本
  const a = makeAgent({ model: 'deepseek-chat', rootDir: root });
  const { client, requests } = mockClient([
    toolChunks('c1', 'read_file', '{"path": "a.txt"'),
    textChunks('已修正'),
  ]);
  a.client = client;
  const toolResults = [];
  const r1 = await a.run('读 a.txt', { onToolResult: e => toolResults.push(e) });
  assert.equal(r1.content, '已修正');
  const toolMsg = requests[1].messages.find(m => m.role === 'tool' && m.tool_call_id === 'c1');
  assert.ok(toolMsg && toolMsg.content.includes('不是合法 JSON'));
  assert.ok(toolMsg.content.includes('arguments'), 'DeepSeek 家族文案');
  assert.equal(toolResults.length, 1);

  // 2) 相同参数连续重复调用：DeepSeek 第 2 次即触发 [自纠偏]；GPT 第 3 次才触发
  for (const [model, expectFrom] of [['deepseek-chat', 2], ['gpt-4o', 3]]) {
    const b = makeAgent({ model, rootDir: root });
    const streams = [];
    for (let i = 0; i < 4; i++) streams.push(toolChunks('r' + i, 'read_file', '{"path":"a.txt"}'));
    streams.push(textChunks('结束'));
    const m = mockClient(streams);
    b.client = m.client;
    const results = [];
    const res = await b.run('反复读', { onToolResult: e => results.push(String(e.result)) });
    assert.equal(res.content, '结束');
    assert.equal(results.length, 4);
    for (let i = 0; i < 4; i++) {
      const hasLoop = results[i].includes('【自纠偏】');
      assert.equal(hasLoop, i + 1 >= expectFrom, `${model} 第 ${i + 1} 次调用循环提醒=${hasLoop}`);
    }
    // 新一轮用户输入后计数重置
    b._toolCallRepeat = null;
    b.client = mockClient([toolChunks('z1', 'read_file', '{"path":"a.txt"}'), textChunks('好')]).client;
    const again = [];
    await b.run('再读一次', { onToolResult: e => again.push(String(e.result)) });
    assert.ok(!again[0].includes('【自纠偏】'), '新一轮不应沿用上一轮的重复计数');
  }

  // 3) 空响应 / 只返回思考：注入的纠偏消息按家族定制
  const c = makeAgent({ model: 'deepseek-chat', rootDir: root });
  const m2 = mockClient([
    [{ choices: [{ delta: { reasoning_content: '想一想' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }],
    textChunks('结论')
  ]);
  c.client = m2.client;
  const res3 = await c.run('给结论', {});
  assert.equal(res3.content, '结论');
  const lastUser = m2.requests[1].messages.filter(m => m.role === 'user').pop();
  assert.ok(lastUser && typeof lastUser.content === 'string');
  assert.ok(lastUser.content.includes('只输出了思考内容'), 'DeepSeek 只思考不回答的纠偏文案：' + lastUser.content);
});

test('model-family: familyCorrection=false 关闭家族纠偏（重复调用不再附带提醒）', async () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hi', 'utf8');
  const a = makeAgent({ model: 'deepseek-chat', rootDir: root, familyCorrection: false });
  const streams = [toolChunks('1', 'read_file', '{"path":"a.txt"}'), toolChunks('2', 'read_file', '{"path":"a.txt"}'), toolChunks('3', 'read_file', '{"path":"a.txt"}'), textChunks('done')];
  const m = mockClient(streams);
  a.client = m.client;
  const results = [];
  const res = await a.run('读', { onToolResult: e => results.push(String(e.result)) });
  assert.equal(res.content, 'done');
  assert.ok(results.every(r => !r.includes('【自纠偏】')));
});

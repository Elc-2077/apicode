const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-125-'));
process.env.APICODE_HOME = home;
const Agent = require('../src/agent');
const ts = require('../src/task-state');
const { compatibleRequest } = require('../src/request-compat');
const { contextReport, deduplicateResults } = require('../src/context-report');
const { executeToolBatch } = require('../src/provider-adapters');

function agent(extra = {}) {
  return new Agent({ type: 'openai', model: 'qwen-max', apiKey: 'test', rootDir: home,
    agentsMd: null, memory: null, hooksEnabled: false, sandbox: 'soft', ...extra });
}
function chat(a, chunks) {
  const models = [];
  a.client = { chat: { completions: { async *create(opts) {
    models.push(opts.model);
    const delta = chunks.shift() || { content: 'done' };
    yield { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
  } } } };
  return models;
}

test('build failure survives later successful tests, other commands and directories', () => {
  const s = ts.createTaskState('fix');
  ts.recordEdit(s, ['src/a.js']);
  const build = { kind: 'build', cmd: 'npm run build', cwd: 'web' };
  ts.recordTestResult(s, { ...build, ok: false });
  ts.recordTestResult(s, { ...build, cwd: 'backend', ok: true });
  ts.recordTestResult(s, { kind: 'test', cmd: 'npm test', ok: true });
  assert.match(ts.evaluateAcceptance(s).nudge, /npm run build/);
  ts.recordTestResult(s, { ...build, ok: true });
  assert.equal(ts.evaluateAcceptance(s).ok, true);
  ts.recordEdit(s, ['src/b.js']);
  ts.recordTestResult(s, { kind: 'test', cmd: 'npm test', ok: true });
  assert.match(ts.evaluateAcceptance(s).nudge, /重新构建/);
});

test('reject stale completions, unrelated passing tests and unfinished todos', () => {
  const s = ts.createTaskState('fix');
  ts.recordEdit(s, ['a.js']);
  const revision = s.revision;
  ts.recordEdit(s, ['a.js']);
  ts.recordTestResult(s, { revision, cmd: 'npm test', ok: true });
  assert.equal(ts.evaluateAcceptance(s).ok, false);
  ts.recordTestResult(s, { cmd: 'npm test', ok: false });
  ts.recordTestResult(s, { cmd: 'node --test test/a.js', ok: true });
  assert.equal(ts.evaluateAcceptance(s).ok, false);
  ts.recordTestResult(s, { cmd: 'npm test', ok: true });
  ts.syncTodos(s, [{ status: 'pending', content: 'finish documentation' }]);
  assert.match(ts.evaluateAcceptance(s).nudge, /finish documentation/);
  ts.syncTodos(s, [{ status: 'completed', content: 'finish documentation' }]);
  assert.equal(ts.evaluateAcceptance(s).ok, true);
});

test('recognize shell verification commands without accepting chains or help', () => {
  assert.equal(ts.shellCheckKind('npm run typecheck'), 'build');
  assert.equal(ts.shellCheckKind('node --test test/a.js'), 'test');
  for (const c of ['npm test || echo ok', 'node --test --help', 'echo npm test']) assert.equal(ts.shellCheckKind(c), null);
});

test('unverified CLI output exits nonzero in JSON mode', async () => {
  const { runPrint } = require('../src/print-mode');
  let out = '';
  const resolved = { cwd: home, config: { model: 'm', type: 'openai', apiKey: 'test', rootDir: home } };
  const engine = { sendMessage: async () => ({ content: 'done', verification: { ok: false, reasons: ['failed'] } }) };
  const r = await runPrint({ resolved, engine, promptParts: ['x'], stdinText: '', outputFormat: 'json',
    noSignals: true, stdout: { write: s => { out += s; } }, stderr: { write() {} } });
  assert.notEqual(r.code, 0);
  assert.equal(JSON.parse(out).ok, false);
  assert.deepEqual(JSON.parse(out).verification.reasons, ['failed']);
});

test('legacy routing and agent metadata cannot select another model', async () => {
  const a = agent({ routing: { enabled: true, simple: 'wrong', default: 'wrong' } });
  const models = chat(a, []);
  await a.run('hi');
  let child;
  a.subagentFactory = cfg => {
    child = new Agent(cfg);
    chat(child, []);
    return child;
  };
  await a._execSubagent({ prompt: 'test', allowedTools: ['read_file','write_file'] },
    { model: 'wrong', tools: ['read_file'] }, 'reader');
  assert.deepEqual(models, ['qwen-max']);
  assert.equal(child.model, a.model);
  assert.deepEqual(child.allowedTools, ['read_file']);
});

test('same model on optional parameter retry and later requests', async () => {
  const seen = new Set(), notices = [];
  const req = { model: 'kimi-k2', max_tokens: 8192, stream_options: {}, reasoning_effort: 'high' };
  let attempts = 0;
  async function send(o) {
    attempts++;
    assert.equal(o.model, req.model);
    if (o.stream_options) throw Object.assign(new Error('unsupported stream_options'), { status: 400 });
    if (o.max_tokens) throw Object.assign(new Error('use max_completion_tokens'), { status: 422 });
    assert.equal(o.max_completion_tokens, 8192);
    assert.equal(o.reasoning_effort, 'high');
    return true;
  }
  await compatibleRequest(send, req, seen, s => notices.push(s));
  await compatibleRequest(send, req, seen);
  assert.equal(attempts, 4);
  assert.equal(notices.length, 2);
  assert.equal(req.max_tokens, 8192);
  await assert.rejects(compatibleRequest(async () => { throw Object.assign(new Error('invalid messages'), { status: 400 }); }, req, seen), /invalid messages/);
});

test('tool calls without index and with object arguments work across compatible endpoints', async () => {
  for (const model of ['qwen-max', 'glm-4.6', 'kimi-k2', 'deepseek-chat']) {
    const a = agent({ model });
    chat(a, [{ tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] }]);
    await a.run('list');
    assert.ok(a.messages.find(m => m.role === 'tool').tool_call_id);
    assert.match(a.systemPrompt, /模型调优/);
  }
});

test('repeated failed tool stops before another confirmation and changes reset it', async () => {
  const a = agent();
  let confirmations = 0;
  const hooks = { confirm: () => { confirmations++; return false; } };
  const once = p => executeToolBatch(a, [{ name: 'write_file', args: { path: p, content: 'x' } }], hooks, c => c);
  await once('a'); await once('a');
  const [r] = await once('a');
  assert.match(r.result, /未重新执行/);
  assert.equal(confirmations, 2);
  await once('b');
  assert.equal(confirmations, 3);
});

test('identical large tool results are deduplicated, preserving latest text, IDs and user input', () => {
  const text = 'abc'.repeat(600);
  const messages = [{ role: 'user', content: text }, { role: 'tool', tool_call_id: 'a', content: text },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: text }] }];
  assert.ok(deduplicateResults(messages) > 1500);
  assert.equal(messages[0].content, text);
  assert.equal(messages[1].tool_call_id, 'a');
  assert.equal(messages[2].content[0].content, text);
  assert.equal(deduplicateResults(messages), 0);
});

test('only opt-in reference sections are deferred, system counted once', () => {
  const { inlineReferences } = require('../src/agents-md');
  const md = 'required\n<!-- apicode:reference notes -->\noptional\n<!-- /apicode:reference -->\nrequired2';
  assert.equal(inlineReferences('plain'), 'plain');
  assert.ok(!inlineReferences(md).includes('optional'));
  assert.ok(inlineReferences(md).includes('required2'));
  const a = agent({ agentsMd: { text: md } });
  const r = contextReport(a);
  assert.ok(r.rules > 0 && r.tools > 0);
  assert.equal(r.conversation, 0);
  assert.equal(r.total, r.system + r.rules + r.skills + r.memory + r.tools);
});

test('roles inherit restrictions, failed child stops downstream workflow', async () => {
  const { getSubagent } = require('../src/subagents');
  for (const role of ['planner','explorer','implementer','reviewer','tester']) assert.equal(getSubagent(role, home).scope, 'builtin');
  assert.ok(!getSubagent('reviewer', home).tools.includes('write_file'));
  const { runWorkflow } = require('../src/workflow');
  const r = await runWorkflow({ name: 'check', steps: [{ id: 'review', type: 'prompt', prompt: 'go' }] },
    { rootDir: home, runSubagent: async () => '❌ 未通过验收' });
  assert.equal(r.ok, false);
});

test('all 50 repository tasks start broken and pass the offline tool replay', async () => {
  const { tasks, ast, runRepoBench } = require('../src/repo-bench');
  assert.equal(tasks().length, 50);
  for (const task of tasks()) for (const f of task.files) assert.notEqual(ast(f.before), ast(f.after));
  const r = await runRepoBench();
  assert.equal(r.passed, 50);
  assert.equal(r.mode, 'replay');
  assert.equal(r.results.filter(t => t.failures).length, 5);
});

test('pending isolated edits prevent premature completion until reviewed', () => {
  const a = agent();
  a._ensureTaskState('check edits', true);
  a.pendingReviews.add('work-1');
  assert.match(a._checkAcceptanceGate(0).nudge, /work-1/);
  a._ctx({}).onReviewClosed('work-1');
  assert.equal(a._checkAcceptanceGate(0).ok, true);
});

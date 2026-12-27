// 结构化任务状态与客观验收闸门测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-ts-home-'));
const ts = require('../src/task-state');
const Agent = require('../src/agent');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-ts-')); }
function streamOf(chunks) { return (async function* () { for (const c of chunks) yield c; })(); }

function makeAgent(extra = {}) {
  const rootDir = extra.rootDir || tmpDir();
  return new Agent(Object.assign({
    type: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://api.example.com/v1', rootDir,
    reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false,
    sessionState: { todos: [], memoryNotes: [] }
  }, extra));
}

test('task-state: 记录编辑 / 测试结果并生成结构化状态块', () => {
  const s = ts.createTaskState('给登录接口加限流');
  ts.recordEdit(s, ['src/login.js', 'src\\login.js', 'test/login.test.js']);
  assert.deepEqual(s.changedFiles, ['src/login.js', 'test/login.test.js']);
  ts.syncTodos(s, [{ content: '加限流中间件', status: 'in_progress' }, { content: '补单测', status: 'pending' }]);
  ts.recordTestResult(s, { kind: 'test', ok: false, cmd: 'npm test', summary: '失败（退出码 1）' });
  let block = ts.formatStateBlock(s, 'zh');
  assert.ok(block.includes('原始目标'));
  assert.ok(block.includes('给登录接口加限流'));
  assert.ok(block.includes('src/login.js'));
  assert.ok(block.includes('未通过的测试 / 构建'));
  assert.ok(block.includes('[~] 加限流中间件'));
  ts.recordTestResult(s, { kind: 'test', ok: true, cmd: 'npm test', summary: '通过' });
  block = ts.formatStateBlock(s, 'zh');
  assert.ok(!block.includes('未通过的测试 / 构建'));
  assert.ok(block.includes('已通过的测试 / 构建'));
  assert.ok(ts.formatStateBlock(s, 'en').includes('Original goal'));
  assert.equal(ts.formatStateBlock(null), '');
  // 只改非代码文件且从未跑过测试时不提醒；有失败记录时仍然拦截
  const doc = ts.createTaskState('写文档');
  ts.recordEdit(doc, ['README.md', 'notes.txt']);
  assert.equal(ts.evaluateAcceptance(doc, { attempts: 0 }).ok, true);
  ts.recordTestResult(doc, { kind: 'test', ok: false, cmd: 'npm test', summary: '失败' });
  assert.ok(ts.evaluateAcceptance(doc, { attempts: 0 }).nudge.includes('失败'));
});

test('task-state: 验收闸门 —— 失败 / 改动后未验证先提醒，多次后降级为警告', () => {
  const s = ts.createTaskState('目标');
  assert.deepEqual(ts.evaluateAcceptance(s, { attempts: 0 }), { ok: true, reasons: [] });
  ts.recordEdit(s, ['a.js']);
  const n1 = ts.evaluateAcceptance(s, { attempts: 0, maxNudges: 2 });
  assert.ok(n1.nudge && n1.nudge.includes('验收闸门'));
  assert.ok(n1.nudge.includes('尚无有效的测试或构建通过记录'));
  // 测试失败
  ts.recordTestResult(s, { kind: 'test', ok: false, cmd: 'npm test', summary: '失败' });
  const n2 = ts.evaluateAcceptance(s, { attempts: 1, maxNudges: 2 });
  assert.ok(n2.nudge.includes('失败'));
  // 达到提醒上限 → 附加警告而不是继续循环
  const w = ts.evaluateAcceptance(s, { attempts: 2, maxNudges: 2 });
  assert.equal(w.nudge, undefined);
  assert.equal(w.status, 'failed');
  assert.match(w.warning, /测试失败/);
  assert.doesNotMatch(w.warning, /待核实/);
  // 测试通过且之后没有新改动 → 放行
  ts.recordTestResult(s, { kind: 'test', ok: true, cmd: 'npm test', summary: '通过' });
  assert.equal(ts.evaluateAcceptance(s, { attempts: 0 }).ok, true);
  // 通过后又改了文件 → 再次拦截
  ts.recordEdit(s, ['b.js']);
  assert.ok(ts.evaluateAcceptance(s, { attempts: 0 }).nudge.includes('又修改了文件'));
});

test('task-state: 持久化到状态库并按项目根隔离', () => {
  const root = tmpDir();
  const s = ts.createTaskState('持久化目标');
  ts.recordEdit(s, ['x.js']);
  ts.saveTaskState(root, s);
  const loaded = ts.loadTaskState(root);
  assert.equal(loaded.goal, '持久化目标');
  assert.deepEqual(loaded.changedFiles, ['x.js']);
  assert.equal(ts.loadTaskState(tmpDir()), null);
  ts.clearTaskState(root);
  assert.equal(ts.loadTaskState(root), null);
});

test('task-state: Agent 集成 —— 首轮记录目标、编辑 / 测试自动更新状态', async () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hi', 'utf8');
  const a = makeAgent({ rootDir: root });
  a._ensureTaskState('重构 a 模块', true);
  assert.equal(a.taskState.goal, '重构 a 模块');
  a._noteEditedFiles(['a.js']);
  assert.deepEqual(a.taskState.changedFiles, ['a.js']);
  assert.ok(a._checkAcceptanceGate(0).nudge, '改动后未验证应提醒');
  a._recordTestResult({ kind: 'test', ok: true, cmd: 'npm test', summary: '通过' });
  assert.equal(a._checkAcceptanceGate(0).ok, true);
  // 子 Agent / 工具上下文里能拿到记录入口
  const ctx = a._ctx({});
  assert.equal(typeof ctx.recordTestResult, 'function');
  assert.equal(typeof ctx.noteEditedFiles, 'function');
});

test('task-state: runOpenAI 结束前触发验收闸门（先提醒继续，超过次数附警告）', async () => {
  const root = tmpDir();
  const a = makeAgent({ rootDir: root, maxSteps: 10 });
  a.messages.push({ role: 'user', content: '之前的对话' });   // 非首轮：沿用已有结构化状态
  a.taskState = ts.createTaskState('改文件并验证');
  ts.recordEdit(a.taskState, ['a.js']);
  let calls = 0;
  a.client = { chat: { completions: { create: async () => { calls++; return streamOf([{ choices: [{ delta: { content: '已经全部完成。' }, finish_reason: 'stop' }] }]); } } } };
  const notices = [];
  const res = await a.run('改文件并验证', { onNotice: n => notices.push(n) });
  assert.equal(calls, 3, '两次提醒 + 第三次带警告结束');
  assert.equal(notices.filter(n => n.includes('待验证')).length, 1);
  assert.ok(notices.every(n => !n.includes('验收闸门')));
  assert.ok(res.content.includes('已经全部完成。'));
  assert.equal(res.verification.status, 'unverified');
  assert.equal(res.content.split('待验证 · ').length, 2, '最终回答只附带一次未验证提示');
  // 历史里注入了两次提醒消息
  const gateMsgs = a.messages.filter(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('验收闸门'));
  assert.equal(gateMsgs.length, 2);
});

test('task-state: 测试通过后 runOpenAI 正常结束，不触发闸门', async () => {
  const root = tmpDir();
  const a = makeAgent({ rootDir: root, maxSteps: 5 });
  a.taskState = ts.createTaskState('验证通过');
  ts.recordEdit(a.taskState, ['a.js']);
  ts.recordTestResult(a.taskState, { kind: 'test', ok: true, cmd: 'npm test', summary: '通过' });
  let calls = 0;
  a.client = { chat: { completions: { create: async () => { calls++; return streamOf([{ choices: [{ delta: { content: '完成。' }, finish_reason: 'stop' }] }]); } } } };
  const res = await a.run('验证通过', {});
  assert.equal(calls, 1);
  assert.equal(res.content, '完成。');
});

test('task-state: 压缩时结构化状态块被强制保留在 pinned 中', async () => {
  const root = tmpDir();
  const a = makeAgent({ rootDir: root });
  a.taskState = ts.createTaskState('压缩后不能丢的目标');
  ts.recordEdit(a.taskState, ['src/x.js']);
  ts.syncTodos(a.taskState, [{ content: '收尾', status: 'pending' }]);
  a.messages.push({ role: 'user', content: '开始' });
  a.messages.push({ role: 'assistant', content: '好的' });
  a.client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: '摘要内容' } }], usage: {} }) } } };
  await a.compact({});
  const all = a.messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
  assert.ok(all.includes('结构化任务状态'));
  assert.ok(all.includes('压缩后不能丢的目标'));
  assert.ok(all.includes('src/x.js'));
  assert.ok(all.includes('收尾'));
});

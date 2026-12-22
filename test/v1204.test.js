/**
 * v1.20.4：上下文管理与压缩加强（#6）+ 子 Agent 调度成熟度（#4）+ 会话界面修复
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ansi = require('../src/tui/ansi');
const cc = require('../src/context-compact');
const { TaskScheduler, createScheduler } = require('../src/task-scheduler');
const Agent = require('../src/agent');
const ReplAgentEngine = require('../src/repl-agent-engine');
const { executeTool } = require('../src/agent-tools');
const { renderFrame } = require('../src/tui/dock-renderer');
const REPLDockUI = require('../src/repl-dock-ui');

ansi.setColorLevel(3);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-1204-'));
}

// ─────────────────────────── #6 上下文管理与压缩 ───────────────────────────

test('context v1.20.4: detectTranscriptLanguage 中文/英文判定', () => {
  assert.equal(cc.detectTranscriptLanguage([{ role: 'user', content: '帮我修复这个 bug，改一下 src/agent.js 里的循环' }]), 'zh');
  assert.equal(cc.detectTranscriptLanguage([{ role: 'user', content: 'Please refactor the scheduler and add retry support for the background jobs in this repository' }]), 'en');
  // 中文夹杂英文标识符仍判为 zh
  assert.equal(cc.detectTranscriptLanguage([{ role: 'user', content: '请检查 src/task-scheduler.js 的 run() 和 stats() 方法，看看有没有死锁问题' }]), 'zh');
  // 空历史默认 zh
  assert.equal(cc.detectTranscriptLanguage([]), 'zh');
});

test('context v1.20.4: safeTail 只从普通用户消息开始保留，不产生孤立 tool 消息', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'r1' },
    { role: 'assistant', content: 'a2' }
  ];
  const tail = cc.safeTail(msgs, 4);
  assert.equal(tail[0].role, 'user');
  assert.equal(tail[0].content, 'u2');
  assert.equal(tail.length, 4);
  assert.ok(tail.every(m => m.role !== 'system'));
  // keepRecent=6 → 起点落在 u1（普通用户消息）；尾部绝不会从 tool / assistant 半截开始
  assert.deepEqual(cc.safeTail(msgs, 6).map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'tool', 'assistant']);
  // 起点只落在普通用户消息上；剩余消息里找不到完整用户轮次时返回 []（宁可全部摘要也不留半截）
  assert.equal(cc.safeTail(msgs, 4)[0].content, 'u2');
  assert.deepEqual(cc.safeTail(msgs, 2), []);
  assert.deepEqual(cc.safeTail([{ role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }], 0), []);
  // Anthropic tool_result 用户消息不算普通用户消息
  const anth = [
    { role: 'user', content: 'real question' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'x', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }
  ];
  assert.deepEqual(cc.safeTail(anth, 1), []);
  assert.equal(cc.safeTail(anth, 3).length, 3);
});

test('context v1.20.4: buildPinnedState 输出任务清单与已修改文件，空状态返回空串', () => {
  assert.equal(cc.buildPinnedState({ todos: [], changedFiles: [] }), '');
  const s = cc.buildPinnedState({ todos: [
    { content: '写测试', status: 'completed' },
    { content: '改代码', status: 'in_progress', activeForm: '正在改代码' },
    { content: '发版本', status: 'pending' }
  ], changedFiles: ['src/a.js', 'src/a.js', 'src/b.js'] });
  assert.match(s, /任务清单（1\/3 完成）/);
  assert.match(s, /- \[x\] 写测试/);
  assert.match(s, /- \[~\] 改代码（进行中：正在改代码）/);
  assert.match(s, /- \[ \] 发版本/);
  assert.match(s, /- src\/a\.js/);
  assert.equal((s.match(/src\/a\.js/g) || []).length, 1);
  const en = cc.buildPinnedState({ todos: [{ content: 'x', status: 'pending' }] }, 'en');
  assert.match(en, /Task list/);
});

test('context v1.20.4: buildCompactedMessages 支持语言、最近尾部与状态快照', () => {
  const recent = [{ role: 'user', content: '最新的问题' }, { role: 'assistant', content: '最新的回答' }];
  const msgs = cc.buildCompactedMessages('## 摘要', 'openai', 'SYS', { recentMessages: recent, pinned: '【快照】', lang: 'zh' });
  assert.equal(msgs[0].role, 'system');
  assert.equal(msgs[1].role, 'user');
  assert.ok(msgs[1].content.includes('## 摘要'));
  assert.ok(msgs[1].content.includes('【快照】'));
  assert.equal(msgs[2].role, 'assistant');
  assert.deepEqual(msgs.slice(3), recent);

  const en = cc.buildCompactedMessages('summary body', 'anthropic', 'SYS', { recentMessages: recent, lang: 'en' });
  assert.equal(en[0].role, 'user');
  assert.ok(en[0].content.startsWith('[Context compaction summary]'));
  assert.equal(en[1].content, cc.EN_SUMMARY_ACK);
  assert.deepEqual(en.slice(2), recent);

  // 兼容旧调用（不传 extra）
  const old = cc.buildCompactedMessages('sum', 'anthropic', 'SYS');
  assert.equal(old.length, 2);

  // 英文摘要提示词
  assert.ok(cc.buildSummaryPrompt([{ role: 'user', content: 'hello' }], { lang: 'en' }).includes('Conversation history'));
  assert.ok(cc.buildSummaryPrompt([{ role: 'user', content: '你好' }]).includes('以下是对话历史'));
});

test('context v1.20.4: fallbackDropOldest 保留 system + 安全尾部并给出丢弃数', () => {
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'u3' }, { role: 'assistant', content: 'a3' }
  ];
  const r = cc.fallbackDropOldest(msgs, { keepRecent: 2 });
  assert.equal(r.messages[0].role, 'system');
  assert.equal(r.dropped, 4);
  assert.deepEqual(r.messages.slice(1).map(m => m.content), ['u3', 'a3']);
  assert.ok(r.afterTokens < r.beforeTokens);
});

test('agent.compact v1.20.4: 英文对话用英文摘要指令；保留最近尾部；注入任务清单与改动文件快照', async () => {
  const root = tmpDir();
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: root, skills: [], hooksConfig: {}, memory: null });
  a.todos.push({ content: 'finish the refactor', status: 'in_progress' });
  a.backupSession.entries.push({ path: path.join(root, 'src', 'x.js'), rel: 'src/x.js' });
  a.messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'Please refactor the scheduler so background jobs run with a concurrency limit and retries' },
    { role: 'assistant', content: 'I refactored the scheduler in src/task-scheduler.js and added tests for it.' },
    { role: 'user', content: 'Now add a timeout option to background tasks and propagate errors to the inbox' },
    { role: 'assistant', content: 'Added the timeout option and inbox notifications for finished background jobs.' },
    { role: 'user', content: 'Great, run the tests please' },
    { role: 'assistant', content: 'All tests pass.' }
  ];
  let seenPrompt = '';
  a.client = {
    chat: { completions: { create: async (req) => { seenPrompt = req.messages.map(m => m.content).join('\n'); assert.ok(req.messages[0].content.includes('conversation summarizer')); return { choices: [{ message: { content: '## Summary\nDid stuff' } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }; } } }
  };
  const res = await a.compact({ trigger: 'manual' });
  assert.ok(seenPrompt.includes('Conversation history'));
  assert.equal(res.lang, 'en');
  assert.ok(res.keptRecent >= 2);
  // 第一条 user 是摘要，带英文前缀 + 快照
  const sumMsg = a.messages[1];
  assert.ok(sumMsg.content.startsWith('[Context compaction summary]'));
  assert.ok(sumMsg.content.includes('## Summary'));
  assert.match(sumMsg.content, /Task list/);
  assert.match(sumMsg.content, /src\/x\.js/);
  // 尾部保留：最后一条仍是 All tests pass.
  assert.equal(a.messages[a.messages.length - 1].content, 'All tests pass.');
  assert.equal(a.compactionCount, 1);
  // 被摘要的旧消息不再出现在上下文里
  assert.ok(!a.messages.some(m => typeof m.content === 'string' && m.content.includes('I refactored the scheduler')));
});

test('agent.compactFallback 与 _capToolResult', () => {
  const root = tmpDir();
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: root, skills: [], hooksConfig: {}, memory: null, toolResultMaxChars: 100 });
  a.messages = [];
  for (let i = 0; i < 6; i++) a.messages.push({ role: 'user', content: 'u' + i }, { role: 'assistant', content: 'a' + i });
  const fb = a.compactFallback();
  assert.ok(fb.dropped > 0);
  assert.ok(fb.afterMessages < fb.beforeMessages);
  assert.equal(a.messages[a.messages.length - 1].content, 'a5');
  // 工具结果截断：保留头尾，中间给出提示
  const long = 'H'.repeat(100) + 'M'.repeat(1000) + 'T'.repeat(100);
  const capped = a._capToolResult(long, 'read_file');
  assert.ok(capped.length < long.length);
  assert.ok(capped.startsWith('H'));
  assert.ok(capped.endsWith('T'));
  assert.match(capped, /read_file/);
  assert.match(capped, /已截断/);
  // 未超上限不动
  assert.equal(a._capToolResult('short', 'x'), 'short');
  // 默认配置上限 60000
  const b = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: root, skills: [], hooksConfig: {}, memory: null });
  assert.equal(b.toolResultMaxChars, 60000);
  assert.equal(b._capToolResult('x'.repeat(60001), 't').length < 60001, true);
});

function makeEngineForCompact(overrides = {}) {
  const e = Object.create(ReplAgentEngine.prototype);
  e.config = { compactThreshold: 1000 };
  e._compactWarned = false;
  e.sessionStats = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0 };
  e._saveRecord = () => {};
  e._calculateCost = () => 0;
  e.logger = { info() {}, warn() {}, debug() {}, error() {} };
  e.agent = Object.assign({
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
    contextTokens() { return this._tokens; },
    _tokens: 100,
    compactPartial() { return { changed: 0, beforeTokens: 0, afterTokens: 0 }; }
  }, overrides);
  return e;
}

test('engine v1.20.4: 达到阈值 70% 时只提醒一次，回落后重置', async () => {
  const e = makeEngineForCompact();
  const notes = [];
  e.agent._tokens = 750;
  assert.equal(await e._maybeAutoCompact({ onNotice: (t) => notes.push(t) }), null);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /接近自动压缩阈值/);
  // 再次调用不重复提醒
  await e._maybeAutoCompact({ onNotice: (t) => notes.push(t) });
  assert.equal(notes.length, 1);
  // 回落到 60% 以下后重置
  e.agent._tokens = 500;
  await e._maybeAutoCompact({ onNotice: (t) => notes.push(t) });
  assert.equal(e._compactWarned, false);
  e.agent._tokens = 750;
  await e._maybeAutoCompact({ onNotice: (t) => notes.push(t) });
  assert.equal(notes.length, 2);
});

test('engine v1.20.4: 超阈值先局部压缩，降回阈值以下就不再全文摘要', async () => {
  const e = makeEngineForCompact();
  let partialOpts = null;
  let fullCalled = false;
  e.agent._tokens = 1200;
  e.agent.messages = [{ role: 'user', content: 'u' }, { role: 'tool', content: 'x'.repeat(5000) }];
  e.agent.compactPartial = (opts) => { partialOpts = opts; e.agent._tokens = 400; return { changed: 1, beforeTokens: 1200, afterTokens: 400 }; };
  e.compact = async () => { fullCalled = true; return {}; };
  const notes = [];
  const res = await e._maybeAutoCompact({ onNotice: (t) => notes.push(t) });
  assert.equal(fullCalled, false);
  assert.equal(res.partial, true);
  assert.equal(res.changed, 1);
  assert.equal(partialOpts.keepLast, 6);
  assert.equal(partialOpts.maxChars, 400);
  assert.ok(notes.join('').includes('局部压缩'));
});

test('engine v1.20.4: 局部压缩不够则走完整摘要；摘要失败兜底丢弃最旧消息', async () => {
  // 完整摘要成功
  const e = makeEngineForCompact();
  e.agent._tokens = 1200;
  e.agent.messages = [{ role: 'user', content: 'u' }, { role: 'tool', content: 'x'.repeat(5000) }];
  e.agent.compactPartial = () => ({ changed: 1, beforeTokens: 1200, afterTokens: 1100 });
  e.compact = async () => ({ beforeTokens: 1100, afterTokens: 200, beforeMessages: 4, afterMessages: 3, keptRecent: 2 });
  const notes = [];
  const res = await e._maybeAutoCompact({ onNotice: (t) => notes.push(t) });
  assert.equal(res.afterTokens, 200);
  assert.ok(notes.join('').includes('保留最近 2 条'));

  // 完整摘要失败 → compactFallback
  const e2 = makeEngineForCompact();
  e2.agent._tokens = 1500;
  e2.agent.messages = [{ role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' }, { role: 'user', content: 'u3' }, { role: 'assistant', content: 'a3' }];
  e2.agent.compactPartial = () => ({ changed: 0, beforeTokens: 1500, afterTokens: 1500 });
  e2.compact = async () => { throw new Error('summarizer down'); };
  e2.agent.compactFallback = () => { e2.agent.messages = e2.agent.messages.slice(-2); return { dropped: 4, beforeTokens: 1500, afterTokens: 300, beforeMessages: 6, afterMessages: 2 }; };
  const notes2 = [];
  const res2 = await e2._maybeAutoCompact({ onNotice: (t) => notes2.push(t) });
  assert.equal(res2.fallback, true);
  assert.equal(res2.dropped, 4);
  assert.ok(notes2.join('').includes('兜底丢弃 4 条'));
  assert.equal(e2.agent.messages.length, 2);
});

// ─────────────────────────── #4 子 Agent 调度 ───────────────────────────

test('task-scheduler: 并发上限、优先级排序、统计信息', async () => {
  const s = new TaskScheduler({ limit: 2 });
  let running = 0, maxRunning = 0;
  const order = [];
  const mk = (label, ms, priority) => s.run(async () => {
    running++; maxRunning = Math.max(maxRunning, running);
    order.push(label);
    await new Promise(r => setTimeout(r, ms));
    running--;
    return label;
  }, { label, priority });
  const p1 = mk('a', 30, 0);
  const p2 = mk('b', 30, 0);
  const p3 = mk('low', 5, 0);
  const p4 = mk('high', 5, 10);
  await Promise.resolve();
  // 前两个占满槽位，其余排队；high 优先级应排在 low 前面
  assert.equal(s.stats().running, 2);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(s.stats().queued >= 1, true);
  assert.deepEqual(s.stats().queuedLabels.slice().sort(), ['high', 'low']);
  const res = await Promise.all([p1, p2, p3, p4]);
  assert.deepEqual(res, ['a', 'b', 'low', 'high']);
  assert.equal(maxRunning, 2);
  assert.equal(order[2], 'high');
  const st = s.stats();
  assert.equal(st.limit, 2);
  assert.equal(st.completed, 4);
  assert.equal(st.running, 0);
  assert.equal(st.queued, 0);
  // setLimit 调大
  s.setLimit(5);
  assert.equal(s.stats().limit, 5);
});

test('task-scheduler: 嵌套调用复用当前槽位，不会死锁', async () => {
  const s = createScheduler({ limit: 1 });
  const r = await s.run(async () => {
    // 槽位已满（limit=1），嵌套 run 若重新排队就会死锁
    const inner = await s.run(async () => 'inner-ok');
    const inner2 = await Promise.all([s.run(async () => 'x'), s.run(async () => 'y')]);
    return inner + ':' + inner2.join('');
  });
  assert.equal(r, 'inner-ok:xy');
  // 错误正确向上传递，且槽位释放
  await assert.rejects(() => s.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await s.run(async () => 'after'), 'after');
  assert.equal(s.stats().running, 0);
});

test('agent v1.20.4: 子 Agent 使用独立任务清单与 readFiles 副本，并受调度器并发限制', async () => {
  const root = tmpDir();
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: root, skills: [], hooksConfig: {}, memory: null, subagentConcurrency: 2 });
  assert.equal(a.scheduler.limit, 2);
  a.readFiles.add('preexisting');
  a.todos.push({ content: 'parent todo', status: 'pending' });
  let childSeen = null;
  let release;
  const gate = new Promise(r => { release = r; });
  const origRun = Agent.prototype.run;
  Agent.prototype.run = async function (prompt, hooks) {
    if (this.depth === 1) {
      childSeen = { depth: this.depth, todosSame: this.todos === a.todos, readSame: this.readFiles === a.readFiles, hasPre: this.readFiles.has('preexisting'), stateTodosSame: this.sessionState.todos === a.todos, prompt };
      this.todos.push({ content: 'child todo', status: 'pending' });
      await gate;
      return { content: 'child result', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } };
    }
    return origRun.call(this, prompt, hooks);
  };
  try {
    const jobs = [1, 2, 3].map((i) => a._runSubagent({ description: 'task ' + i, prompt: 'p' + i }));
    await new Promise(r => setTimeout(r, 30));
    assert.equal(a.scheduler.stats().running, 2);
    assert.equal(a.scheduler.stats().queued, 1);
    release();
    const outs = await Promise.all(jobs);
    assert.ok(outs.every(o => o === 'child result'));
    assert.ok(childSeen);
    assert.equal(childSeen.todosSame, false);
    assert.equal(childSeen.readSame, false);
    assert.equal(childSeen.hasPre, true);
    assert.equal(childSeen.stateTodosSame, false);
    // 子 Agent 的 todo_write 不影响父 Agent 的任务清单
    assert.equal(a.todos.length, 1);
    assert.equal(a.todos[0].content, 'parent todo');
    assert.equal(a.scheduler.stats().completed, 3);
  } finally {
    Agent.prototype.run = origRun;
  }
});

test('agent v1.20.4: 后台子 Agent 记录进度/tokens，完成写入通知队列，超时标记 timeout', async () => {
  const root = tmpDir();
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: root, skills: [], hooksConfig: {}, memory: null });
  a._execSubagent = async (task, def, desc, hooks) => {
    if (hooks.onToolStart) hooks.onToolStart({ name: 'read_file', args: {} });
    if (hooks.onToolResult) hooks.onToolResult({ name: 'read_file', result: 'ok' });
    if (task && task.timeout_sec) {
      await new Promise((resolve, reject) => {
        hooks.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    return 'bg result';
  };
  const started = await a._runSubagent({ description: '后台任务', prompt: 'p', background: true });
  const id = /bg-[a-z0-9-]+/.exec(started)[0];
  await new Promise(r => setTimeout(r, 20));
  const job = a.subagentJobs.get(id);
  assert.equal(job.status, 'done');
  assert.equal(job.progress.toolCalls, 1);
  assert.equal(job.progress.lastTool, 'read_file');
  assert.equal(job.progress.step, 1);
  // 完成通知进入 inbox，可被主循环取走
  assert.equal(a.subagentInbox.length, 1);
  const msg = a._drainSubagentInbox();
  assert.match(msg, /后台子 Agent 完成通知/);
  assert.match(msg, /后台任务/);
  assert.match(msg, /bg result/);
  assert.equal(a.subagentInbox.length, 0);
  // 第二次没有通知
  assert.equal(a._drainSubagentInbox(), '');

  // 超时 → status=timeout，error 说明超时
  const started2 = await a._runSubagent({ description: '慢任务', prompt: 'p', background: true, timeout_sec: 0.05 });
  const id2 = /bg-[a-z0-9-]+/.exec(started2)[0];
  await new Promise(r => setTimeout(r, 150));
  const job2 = a.subagentJobs.get(id2);
  assert.equal(job2.status, 'timeout');
  assert.match(job2.error, /超时/);
  assert.equal(a.subagentInbox.length, 1);
  const msg2 = a._drainSubagentInbox();
  assert.match(msg2, /timeout/);
});

test('agent v1.20.4: 主循环在下一步把后台子 Agent 完成通知作为消息交给模型', async () => {
  const root = tmpDir();
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: root, skills: [], hooksConfig: {}, memory: null });
  // 直接验证 drain 返回的消息格式
  a.subagentInbox.push({ id: 'bg-1', description: '调研', status: 'done', result: '结论：可以', error: '', finishedAt: Date.now() });
  a.subagentInbox.push({ id: 'bg-2', description: '失败任务', status: 'error', result: '', error: '炸了', finishedAt: Date.now() });
  const txt = a._drainSubagentInbox();
  assert.match(txt, /✅ 后台子 Agent 已完成：调研/);
  assert.match(txt, /结论：可以/);
  assert.match(txt, /⚠️ 后台子 Agent 结束（error）：失败任务 — 炸了/);
});

test('tools v1.20.4: parallel_tasks 重试、失败统计、结果截断；task 传 timeout_sec/priority', async () => {
  const root = tmpDir();
  let attempts = 0;
  const seen = [];
  const r = await executeTool('parallel_tasks', {
    tasks: [
      { description: 'A', prompt: 'pa', retries: 1 },
      { description: 'B', prompt: 'pb', timeout_sec: 5 },
      { description: 'C', prompt: 'pc' }
    ],
    max_result_chars: 50
  }, {
    rootDir: root, mode: 'auto',
    runSubagent: async (t) => {
      seen.push(t);
      if (t.description === 'A') { attempts++; if (attempts === 1) throw new Error('第一次失败'); return 'A'.repeat(200); }
      if (t.description === 'B') throw new Error('B 挂了');
      return 'C-ok';
    }
  });
  assert.equal(attempts, 2);
  assert.equal(seen.find(t => t.description === 'B').timeout_sec, 5);
  assert.match(r, /成功 2 \/ 失败 1/);
  assert.match(r, /第 2 次尝试成功/);
  assert.match(r, /子任务结果过长已截断/);
  assert.match(r, /B 挂了/);
  assert.match(r, /C-ok/);

  const seenReq = [];
  await executeTool('task', { description: 'x', prompt: 'y', background: true, timeout_sec: 12, priority: 3 }, {
    rootDir: root, mode: 'auto', runSubagent: async (t) => { seenReq.push(t); return 'ok'; }
  });
  assert.equal(seenReq[0].timeout_sec, 12);
  assert.equal(seenReq[0].priority, 3);
});

test('tools v1.20.4: task_status 展示进度、tokens 与调度器状态', async () => {
  const jobs = new Map();
  jobs.set('bg-1', { id: 'bg-1', description: '调研', status: 'running', startedAt: Date.now(), result: '', error: '', progress: { toolCalls: 3, lastTool: 'grep' }, tokens: { input: 100, output: 20, total: 120 }, timeoutSec: 60 });
  const out = await executeTool('task_status', {}, {
    rootDir: tmpDir(), mode: 'auto', subagentJobs: jobs,
    schedulerStats: () => ({ limit: 4, running: 1, queued: 2, completed: 7, queuedLabels: ['队列任务'] })
  });
  assert.match(out, /\[running\] 调研/);
  assert.match(out, /已调用工具 3 次，最近：grep/);
  assert.match(out, /tokens：in 100 \/ out 20/);
  assert.match(out, /超时：60s/);
  assert.match(out, /调度器：运行 1\/4 · 排队 2（队列任务）\s*· 已完成 7/);
  // 单任务查询保持兼容
  const one = await executeTool('task_status', { id: 'bg-1' }, { rootDir: tmpDir(), mode: 'auto', subagentJobs: jobs });
  assert.match(one, /bg-1 \[running\]/);
});

// ─────────────────────────── 会话界面修复 ───────────────────────────

function makeFullUi() {
  const out = { write() {} };
  const term = { width: 100, height: 40, on() {}, off() {}, removeListener() {} };
  const ui = new REPLDockUI({ term, out, animate: false, intro: false, now: () => 1000 });
  ui.todosFn = () => [
    { content: '任务一', status: 'completed' },
    { content: '任务二', status: 'completed' },
    { content: '任务三', status: 'in_progress' }
  ];
  return ui;
}

test('ui v1.20.4: 工具块 + 思考链折行后 _wrapped 与 _wrappedMeta 对齐，点击摘要行可展开', () => {
  const ui = makeFullUi();
  ui.print('普通输出');
  ui.streamReasoning('先想一想');
  ui.stream('正文继续');
  ui.startTool({ id: 'c1', name: 'edit_file', args: { path: 'a.js' } });
  ui.endTool({ id: 'c1', name: 'edit_file', result: 'ok', diffs: [{ path: 'a.js', diff: '--- a/a.js\n+++ b/a.js\n@@ -1,2 +1,2 @@\n x\n-y\n+z\n', absPath: '', oldText: 'x\ny\n', newText: 'x\nz\n' }] });
  ui.endStream();
  ui._dirty = true;
  ui._renderNow();
  assert.equal(ui._wrapped.length, ui._wrappedMeta.length);
  assert.ok(ui._wrapped.length > 0);
  const plain = ui._wrapped.map(l => ansi.stripAnsi(l));
  assert.ok(plain.some(l => l.includes('思考过程')));
  assert.ok(plain.some(l => l.includes('工具调用 · edit_file')));
  assert.ok(plain.some(l => l.includes('a.js') && l.includes('+1')));
  assert.ok(!plain.some(l => l.includes('[object Object]')));
  // 找到两个可点击摘要行的屏幕行号（屏幕 1-based：r+1）
  const hitReasoning = ui._lastHits.find(h => h.kind === 'reasoning-toggle' && ui._blocks.get(h.payload) && ui._blocks.get(h.payload).kind !== 'tool');
  const hitTool = ui._lastHits.find(h => h.kind === 'reasoning-toggle' && ui._blocks.get(h.payload) && ui._blocks.get(h.payload).kind === 'tool');
  assert.ok(hitReasoning, '思考链摘要行应有命中区域');
  assert.ok(hitTool, '工具调用摘要行应有命中区域');
  ui._clickAt(5, hitReasoning.y1);
  assert.equal(ui._blocks.get(hitReasoning.payload).expanded, true);
  ui._clickAt(5, hitTool.y1);
  assert.equal(ui._blocks.get(hitTool.payload).expanded, true);
  ui._dirty = true;
  ui._renderNow();
  const plain2 = ui._wrapped.map(l => ansi.stripAnsi(l));
  assert.ok(plain2.some(l => l.includes('参数：')));
  assert.ok(plain2.some(l => l.includes('结果：')));
  // hunk 接受/拒绝命中仍在屏幕行号内
  const accHit = ui._lastHits.find(h => h.kind === 'hunk-accept');
  assert.ok(accHit && accHit.y1 >= 1 && accHit.y1 <= 35);
});

test('ui v1.20.4: 任务清单面板渲染真实文本而不是 [object Object]', () => {
  const st = {
    W: 100, H: 30, animate: false,
    tlines: Array.from({ length: 12 }, (_, i) => 'line ' + i), scroll: 0,
    todos: [{ content: '任务一', status: 'completed' }, { content: '任务二', status: 'completed' }, { content: '任务三', status: 'in_progress' }],
    status: { model: 'm', sessionTokens: '0', sessionCost: '0.0000' }
  };
  const f = renderFrame(st);
  const all = f.rows.join('\n');
  assert.ok(!all.includes('[object Object]'));
  const body = f.rows.slice(0, 25).map(r => ansi.stripAnsi(r).trimEnd());
  assert.ok(body.some(l => l.includes('任务清单 2/3')));
  assert.ok(body.some(l => l.includes('☑ 任务一')));
  assert.ok(body.some(l => l.includes('◐ 任务三')));
});

test('ui v1.20.4: 任务清单热区不会吞掉正文折叠行的点击', () => {
  const ui = makeFullUi();
  ui.opts.todos = ui.todosFn;
  ui.print('行1');
  ui.streamReasoning('思考一下');
  ui.startTool({ id: 'c1', name: 'read_file', args: {} });
  ui.endTool({ id: 'c1', name: 'read_file', result: 'ok' });
  // 大量空行把工具行压到任务清单下面也仍能通过命中测试找到（todo-panel 不参与命中）
  ui._dirty = true;
  ui._renderNow();
  assert.ok(!ui._lastHits.some(h => h.kind === 'todo-panel'));
  const hitTool = ui._lastHits.find(h => h.kind === 'reasoning-toggle' && ui._blocks.get(h.payload) && ui._blocks.get(h.payload).kind === 'tool');
  assert.ok(hitTool);
  const got = ui._hitTest(3, hitTool.y1);
  assert.equal(got.kind, 'reasoning-toggle');
});

test('ui v1.20.4: 任务清单面板独占底部行，不覆盖正文，点击面板区域不触发折叠行', () => {
  const ui = makeFullUi();
  ui.opts.todos = ui.todosFn;
  for (let i = 0; i < 40; i++) ui.print('正文行 ' + i);
  ui.streamReasoning('思考一下');
  ui.startTool({ id: 'c1', name: 'read_file', args: {} });
  ui.endTool({ id: 'c1', name: 'read_file', result: 'ok' });
  ui._dirty = true;
  ui._renderNow();
  const H = ui._termHeight();
  const todoH = 4; // 标题 + 3 项
  const bodyH = H - 5 - todoH;
  const plain = ui._lastRows.map(l => ansi.stripAnsi(l).trimEnd());
  // 最新正文在面板上方可见，不再被面板盖住
  assert.ok(plain.slice(0, bodyH).some(l => l.includes('工具调用 · read_file')));
  assert.ok(plain[bodyH].includes('任务清单 2/3'));
  assert.ok(plain[bodyH + todoH - 1].includes('任务三'));
  // 面板区域不注册正文折叠行的点击热区，点击面板不会展开/收起下面的内容
  const toolHit = ui._lastHits.find(h => h.kind === 'reasoning-toggle' && ui._blocks.get(h.payload) && ui._blocks.get(h.payload).kind === 'tool');
  assert.ok(toolHit);
  assert.ok(toolHit.y1 <= bodyH);
  const before = ui._blocks.get(toolHit.payload).expanded;
  ui._clickAt(5, bodyH + 1);
  assert.equal(ui._blocks.get(toolHit.payload).expanded, before);
  assert.equal(ui._hitTest(5, bodyH + 1), null);
});

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const extra = require('../src/tools-extra');
const { executeTool, TOOL_SCHEMAS, DANGEROUS } = require('../src/agent-tools');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-test-'));
}

test('tools-extra: schema 已并入 TOOL_SCHEMAS 且危险工具集合正确', () => {
  const names = TOOL_SCHEMAS.map(t => t.name);
  for (const n of ['web_search', 'web_fetch', 'git_status', 'git_diff', 'git_log', 'git_blame', 'git_commit', 'task', 'todo_write', 'remember', 'memory_search', 'ast_edit']) {
    assert.ok(names.includes(n), '缺少 schema: ' + n);
  }
  assert.ok(DANGEROUS.has('git_commit'));
  assert.ok(DANGEROUS.has('ast_edit'));
  assert.ok(!DANGEROUS.has('web_fetch'));
  assert.ok(!DANGEROUS.has('todo_write'));
  assert.ok(!DANGEROUS.has('task'));
});

test('tools-extra: normalizeTodos / formatTodos', () => {
  assert.strictEqual(extra.formatTodos([]), '(任务清单为空)');
  const t = extra.normalizeTodos([
    { content: ' 写代码 ', status: 'in_progress', activeForm: '正在写' },
    { content: '', status: 'pending' },
    { content: '测试', status: 'weird' },
    null
  ]);
  assert.strictEqual(t.length, 2);
  assert.deepStrictEqual(t[0], { content: '写代码', status: 'in_progress', activeForm: '正在写' });
  assert.deepStrictEqual(t[1], { content: '测试', status: 'pending' });
  const f = extra.formatTodos(t);
  assert.ok(f.includes('0/2') && f.includes('[>] 写代码') && f.includes('[ ] 测试'));
  assert.strictEqual(extra.normalizeTodos('nope').length, 0);
});

test('tools-extra: todo_write 更新 ctx 状态', async () => {
  const sessionState = {};
  const todos = [];
  const ctx = { rootDir: tmpDir(), sessionState, todos };
  const r = await extra.runExtraTool('todo_write', { todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'pending' }] }, ctx);
  assert.ok(r.includes('1/2'));
  assert.strictEqual(sessionState.todos.length, 2);
  assert.strictEqual(todos.length, 2);
  assert.strictEqual(todos[1].content, 'B');
});

test('tools-extra: remember / memory_search', async () => {
  const rootDir = tmpDir();
  // 隔离全局记忆目录，避免开发者本机 ~/.api-usage-tracker/memory.md 干扰语义检索结果
  const fakeHome = tmpDir('apicode-home-');
  const prev = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  try {
    const ctx = { rootDir, sessionState: { memoryNotes: [] } };
    const r = await extra.runExtraTool('remember', { text: '项目用 node:test', scope: 'project' }, ctx);
    assert.ok(r.includes('已记住'));
    assert.ok(fs.existsSync(path.join(rootDir, '.apicode', 'memory.md')));
    assert.strictEqual(ctx.sessionState.memoryNotes.length, 1);
    const s = await extra.runExtraTool('memory_search', { query: 'node:test' }, ctx);
    assert.ok(s.includes('项目用 node:test'));
    const s2 = await extra.runExtraTool('memory_search', { query: '不存在的词xyz' }, ctx);
    assert.ok(s2.includes('未找到'));
  } finally {
    for (const k of ['USERPROFILE', 'HOME']) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
    }
  }
});

test('tools-extra: task 调用 ctx.runSubagent', async () => {
  let seen = null;
  const ctx = { rootDir: tmpDir(), runSubagent: async (t) => { seen = t; return '子结果'; } };
  const r = await extra.runExtraTool('task', { description: '调研', prompt: '做点什么' }, ctx);
  assert.strictEqual(r, '子结果');
  assert.deepStrictEqual(seen, { description: '调研', prompt: '做点什么' });
  const r2 = await extra.runExtraTool('task', { prompt: 'x' }, { rootDir: tmpDir() });
  assert.ok(r2.includes('不支持子 Agent'));
  const r3 = await extra.runExtraTool('task', { prompt: 'x' }, { rootDir: tmpDir(), runSubagent: async () => { throw new Error('boom'); } });
  assert.ok(r3.includes('boom'));
});

test('tools-extra: ast_edit 经 executeTool（需先读后写 + 确认）', async () => {
  const rootDir = tmpDir();
  const file = path.join(rootDir, 'a.js');
  fs.writeFileSync(file, 'function foo() {\n  return 1;\n}\n', 'utf8');
  const readFiles = new Set();
  let asked = 0;
  const ctx = { rootDir, readFiles, mode: 'default', confirm: async () => { asked++; return true; }, backupSession: null };
  // 未读直接改 → 被先读后写拦截
  const denied = await executeTool('ast_edit', { path: 'a.js', op: 'replace', symbol: 'foo', new_text: 'function foo() { return 2; }' }, ctx);
  assert.ok(denied.includes('先读后写'), denied);
  assert.strictEqual(asked, 0);
  // 读取后可以改
  const rd = await executeTool('read_file', { path: 'a.js' }, ctx);
  assert.ok(rd.includes('return 1'));
  const ok = await executeTool('ast_edit', { path: 'a.js', op: 'replace', symbol: 'foo', new_text: 'function foo() { return 2; }' }, ctx);
  assert.ok(ok.includes('✅'), ok);
  assert.strictEqual(asked, 1);
  assert.ok(fs.readFileSync(file, 'utf8').includes('return 2'));
  // list 不需要确认（但需要读？op=list 不改文件；先读后写仅针对已存在文件的写操作）
  const list = await executeTool('ast_edit', { path: 'a.js', op: 'list' }, { rootDir, readFiles, mode: 'auto', confirm: async () => { asked++; return true; } });
  assert.ok(list.includes('foo'));
});

test('tools-extra: 非扩展工具返回 null', async () => {
  assert.strictEqual(await extra.runExtraTool('not_a_tool', {}, { rootDir: tmpDir() }), null);
});

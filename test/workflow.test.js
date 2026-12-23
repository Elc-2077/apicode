// 确定性工作流编排测试：模板 / 加载 / 扇出 → 去重 → 修复 → 闸门 / 失败中止 / 工具入口
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-wf-home-'));
const wf = require('../src/workflow');

function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-wf-')); }

test('workflow: 模板解析保留原始类型并支持 vars / steps / item / index', () => {
  const ctx = { vars: { list: ['a', 'b'], n: 3 }, steps: { s1: { output: 'OUT', outputs: ['x', 'y'], items: ['i1', 'i2'] } }, item: 'mod', index: 2 };
  assert.deepEqual(wf.resolveTemplate('{{vars.list}}', ctx), ['a', 'b']);
  assert.equal(wf.resolveTemplate('审查 {{item}} #{{index}} 前情：{{steps.s1.output}}', ctx), '审查 mod #2 前情：OUT');
  assert.deepEqual(wf.resolveTemplate('{{ steps.s1.outputs }}', ctx), ['x', 'y']);
  assert.equal(wf.resolveTemplate('{{vars.missing}}', ctx), '');
  assert.deepEqual(wf.resolveTemplate(['{{item}}', { k: '{{vars.n}}' }], ctx), ['mod', { k: 3 }]);
});

test('workflow: 校验非法定义', () => {
  assert.ok(wf.validateWorkflow({ steps: [] }).length > 0);
  assert.ok(wf.validateWorkflow({ steps: [{ id: 'a', type: 'nope' }] }).some(e => e.includes('不支持')));
  assert.ok(wf.validateWorkflow({ steps: [{ id: 'a', type: 'command' }] }).some(e => e.includes('command')));
  assert.ok(wf.validateWorkflow({ steps: [{ id: 'a', type: 'prompt', prompt: 'x' }, { id: 'a', type: 'gate', command: 'y' }] }).some(e => e.includes('重复')));
  assert.deepEqual(wf.validateWorkflow({ steps: [{ id: 'a', type: 'gate', command: 'echo ok' }] }), []);
});

test('workflow: 加载项目 .apicode/workflows 下的 json / js（同名项目优先）', () => {
  const root = tmpDir();
  const dir = path.join(root, '.apicode', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'review.json'), JSON.stringify({ description: '并行审查', steps: [{ id: 'a', type: 'gate', command: 'echo hi' }] }));
  fs.writeFileSync(path.join(dir, 'custom.js'), 'module.exports = { name: "custom", description: "js 工作流", steps: [{ id: "x", type: "command", command: "echo js" }] };');
  const list = wf.listWorkflows(root);
  assert.deepEqual(list.map(w => w.name).sort(), ['custom', 'review']);
  const spec = wf.loadWorkflow('review', root);
  assert.equal(spec.description, '并行审查');
  assert.equal(wf.loadWorkflow('missing', root), null);
});

test('workflow: 扇出并行审查 → 汇总去重 → 逐个修复 → 测试闸门（确定性执行）', async () => {
  const root = tmpDir();
  const calls = [];
  const spec = {
    name: 'review-fix',
    vars: { modules: ['auth.js', 'billing.js'] },
    steps: [
      { id: 'review', type: 'fanout', over: '{{vars.modules}}', prompt: '审查 {{item}}', subagent_type: 'reviewer', allowedTools: ['read_file', 'grep'] },
      { id: 'issues', type: 'aggregate', from: '{{steps.review.outputs}}', stripPrefix: 'ISSUE: ' },
      { id: 'fix', type: 'foreach', over: '{{steps.issues.items}}', prompt: '修复 {{item}}', isolation: 'worktree' },
      { id: 'test', type: 'gate', command: 'run-tests' }
    ]
  };
  const res = await wf.runWorkflow(spec, {
    rootDir: root,
    runSubagent: async (task) => {
      calls.push(task);
      if (task.description.includes('review')) {
        const mod = task.prompt.replace('审查 ', '');
        return mod === 'auth.js' ? 'ISSUE: a\nISSUE: b' : 'ISSUE: b\nISSUE: c';
      }
      return `已修复 ${task.prompt.replace('修复 ', '')}`;
    },
    runCommand: async (cmd, opts) => { calls.push({ cmd, cwd: opts.cwd }); return { code: 0, stdout: 'tests ok', stderr: '' }; }
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.status, 'ok');
  // 扇出按模块并行，prompt 模板正确
  const reviewCalls = calls.filter(c => c.prompt && c.prompt.startsWith('审查 '));
  assert.equal(reviewCalls.length, 2);
  assert.deepEqual(reviewCalls.map(c => c.prompt).sort(), ['审查 auth.js', '审查 billing.js']);
  assert.ok(reviewCalls.every(c => c.subagent_type === 'reviewer'));
  // 汇总去重：a / b / c（b 重复只保留一次）
  assert.deepEqual(res.steps.issues.items, ['a', 'b', 'c']);
  assert.equal(res.steps.issues.total, 3);
  // 逐个修复：去重后的 3 项，且带 worktree 隔离
  const fixCalls = calls.filter(c => c.prompt && c.prompt.startsWith('修复 '));
  assert.equal(fixCalls.length, 3);
  assert.deepEqual(fixCalls.map(c => c.prompt).sort(), ['修复 a', '修复 b', '修复 c']);
  assert.ok(fixCalls.every(c => c.isolation === 'worktree'));
  // 闸门命令在项目根目录执行
  const cmdCall = calls.find(c => c.cmd === 'run-tests');
  assert.equal(cmdCall.cwd, root);
  assert.equal(res.steps.test.exitCode, 0);
  const text = wf.formatWorkflowResult(res);
  assert.ok(text.includes('✅') && text.includes('review') && text.includes('tests ok'));
});

test('workflow: 闸门失败则工作流失败并停止后续步骤；continueOnError 可忽略普通命令失败', async () => {
  const ran = [];
  const spec = {
    name: 'gate-fail',
    steps: [
      { id: 'lint', type: 'command', command: 'lint', continueOnError: true },
      { id: 'test', type: 'gate', command: 'test' },
      { id: 'after', type: 'command', command: 'after' }
    ]
  };
  const res = await wf.runWorkflow(spec, { runCommand: async (cmd) => { ran.push(cmd); return { code: cmd === 'lint' ? 1 : 2, stdout: '', stderr: cmd + ' failed' }; } });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.equal(res.failedStep, 'test');
  assert.deepEqual(ran, ['lint', 'test']);
  assert.equal(res.steps.lint.status, 'failed');
  assert.ok(wf.formatWorkflowResult(res).includes('❌'));
});

test('workflow: 子 Agent 抛错时扇出记录失败并中止（continueOnError 可继续）', async () => {
  const spec = { name: 'err', steps: [{ id: 'f', type: 'fanout', over: ['a', 'b'], prompt: 'do {{item}}' }, { id: 'next', type: 'command', command: 'echo next' }] };
  const ran = [];
  const res = await wf.runWorkflow(spec, {
    runSubagent: async (t) => { if (t.prompt === 'do b') throw new Error('boom'); return 'ok'; },
    runCommand: async (cmd) => { ran.push(cmd); return { code: 0, stdout: '', stderr: '' }; }
  });
  assert.equal(res.ok, false);
  assert.equal(res.steps.f.failures.length, 1);
  assert.equal(res.steps.f.failures[0].item, 'b');
  assert.deepEqual(ran, []);
});

test('workflow: run_workflow 工具 list / run 与 worktree 工具 schema 已注册', async () => {
  const root = tmpDir();
  const dir = path.join(root, '.apicode', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'echo.json'), JSON.stringify({ name: 'echo', description: '回显', steps: [{ id: 'out', type: 'command', command: 'echo {{vars.msg}}' }] }));
  const { EXTRA_SCHEMAS } = require('../src/tools-extra-schemas');
  const names = EXTRA_SCHEMAS.map(s => s.name);
  assert.ok(names.includes('run_workflow'));
  assert.ok(names.includes('worktree'));
  const { TOOL_GROUPS } = require('../src/tool-profile');
  assert.ok(TOOL_GROUPS.subagents.includes('run_workflow'));
  assert.ok(TOOL_GROUPS.subagents.includes('worktree'));
  const { runExtraTool } = require('../src/tools-extra');
  const listOut = await runExtraTool('run_workflow', { action: 'list' }, { rootDir: root });
  assert.ok(listOut.includes('echo'));
  const runOut = await runExtraTool('run_workflow', { name: 'echo', vars: { msg: 'hello-wf' } }, { rootDir: root, runSubagent: async () => 'x' });
  assert.ok(runOut.includes('hello-wf'), runOut);
});

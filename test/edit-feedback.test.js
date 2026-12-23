// 编辑后反馈链路集成测试：executeToolBatch 执行 edit_file 后自动附上影响面 / 受影响单测 / 前端检查，并记录任务状态
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-ef-home-'));
const Agent = require('../src/agent');
const { executeToolBatch } = require('../src/provider-adapters');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-ef-')); }
function write(p, s) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s, 'utf8'); }

function makeFakeBrowser() {
  const handlers = new Set();
  return {
    onEvent(fn) { handlers.add(fn); return () => handlers.delete(fn); },
    async goto(url) { return { ok: true, url, title: 't' }; },
    async eval() { return { textLen: 10, elements: 5, htmlLen: 100 }; }
  };
}

function makeAgent(rootDir, extra = {}) {
  return new Agent(Object.assign({
    type: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://api.example.com/v1', rootDir,
    reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false,
    sessionState: { todos: [], memoryNotes: [] }, maxParallelTools: 1
  }, extra));
}

function callArgs(c) { return { id: c.id, name: c.name, args: c.args }; }

test('edit-feedback: edit_file 改导出签名 → 工具结果附带影响面与受影响单测，并写入结构化任务状态', async () => {
  const root = tmpDir();
  write(path.join(root, 'src', 'math.js'), 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n');
  write(path.join(root, 'src', 'use.js'), "const { add } = require('./math');\nconsole.log(add(1, 2));\n");
  write(path.join(root, 'test', 'math.test.js'), "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add } = require('../src/math');\ntest('add', () => { assert.equal(add(1, 2), 3); });\n");
  const a = makeAgent(root);
  a._ensureTaskState('给 add 加第三个参数', true);
  const out = await executeToolBatch(a, [
    { id: 'r1', name: 'read_file', args: { path: 'src/math.js' } },
    { id: 'c1', name: 'edit_file', args: { path: 'src/math.js', old_string: 'function add(a, b) {', new_string: 'function add(a, b, c) {' } }
  ], { confirm: async () => true }, callArgs);
  const result = String(out[1].result);
  assert.ok(result.includes('【影响面】'), '应附带影响面提示：' + result);
  assert.ok(result.includes('src/use.js'), '影响面应列出其他文件调用点');
  assert.ok(result.includes('【受影响单测】'), '应附带受影响单测结果：' + result);
  assert.ok(result.includes('✅'), '受影响单测应通过');
  // 任务状态：已改文件 + 测试通过记录（验收闸门放行）
  assert.ok(a.taskState.changedFiles.includes('src/math.js'));
  assert.ok(a.taskState.tests.passed.length >= 1, '受影响单测结果应写入任务状态');
  assert.equal(a._checkAcceptanceGate(0).ok, true, '受影响单测通过后验收闸门放行');
});

test('edit-feedback: 改前端 html → 工具结果附带前端检查；autoImpact=false 可关闭影响面', async () => {
  const root = tmpDir();
  write(path.join(root, 'index.html'), '<html><body><h1>v1</h1></body></html>');
  const a = makeAgent(root, { frontendBrowser: makeFakeBrowser(), autoImpact: false });
  const out = await executeToolBatch(a, [
    { id: 'r1', name: 'read_file', args: { path: 'index.html' } },
    { id: 'c1', name: 'edit_file', args: { path: 'index.html', old_string: '<h1>v1</h1>', new_string: '<h1>v2</h1>' } }
  ], { confirm: async () => true }, callArgs);
  const result = String(out[1].result);
  assert.ok(result.includes('【前端检查】✅'), '应附带前端检查结果：' + result);
  assert.ok(!result.includes('【影响面】'), 'autoImpact=false 时不输出影响面');
});

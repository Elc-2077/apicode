// 受影响单测测试：反向依赖图 / 传递依赖 / 只跑相关测试文件 / 框架命令
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-at-home-'));
const at = require('../src/affected-tests');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-at-')); }
function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, 'utf8');
  return abs;
}

test('affected-tests: 反向依赖图 + 只选受影响的测试文件（含传递依赖）', () => {
  const root = tmpDir();
  write(root, 'src/a.js', 'function a() { return 1; }\nmodule.exports = { a };\n');
  write(root, 'src/b.js', 'const { a } = require("./a");\nmodule.exports = { b: () => a() + 1 };\n');
  write(root, 'src/other.js', 'module.exports = { other: () => 2 };\n');
  write(root, 'test/a.test.js', 'const { a } = require("../src/a");\n');
  write(root, 'test/b.test.js', 'const { b } = require("../src/b");\n');
  write(root, 'test/other.test.js', 'const { other } = require("../src/other");\n');
  const graph = at.buildDependencyGraph(root);
  // 改 a.js：a.test.js 直接依赖，b.test.js 通过 b.js 传递依赖；other.test.js 不受影响
  const aff = at.affectedTestFiles(['src/a.js'], graph).map(f => path.relative(root, f).replace(/\\/g, '/'));
  assert.deepEqual(aff, ['test/a.test.js', 'test/b.test.js']);
  // 改 other.js 只影响 other.test.js
  const aff2 = at.affectedTestFiles([path.join(root, 'src/other.js')], graph).map(f => path.relative(root, f).replace(/\\/g, '/'));
  assert.deepEqual(aff2, ['test/other.test.js']);
  // 改测试文件本身也算受影响
  const aff3 = at.affectedTestFiles(['test/a.test.js'], graph).map(f => path.relative(root, f).replace(/\\/g, '/'));
  assert.deepEqual(aff3, ['test/a.test.js']);
});

test('affected-tests: 识别测试框架并构造命令；非代码文件不触发', async () => {
  const root = tmpDir();
  write(root, 'package.json', JSON.stringify({ devDependencies: { vitest: '^1.0.0' } }));
  assert.equal(at.detectRunner(root), 'vitest');
  assert.equal(at.buildRunnerCommand('vitest', ['test/a.test.js']), 'npx vitest run test/a.test.js');
  assert.equal(at.buildRunnerCommand('jest', ['test/a.test.js', 'test/b.test.js']), 'npx jest test/a.test.js test/b.test.js');
  assert.equal(at.buildRunnerCommand('node', ['test/a.test.js']), 'node --test test/a.test.js');
  const r = await at.runAffectedTests({ rootDir: root, changedFiles: ['README.md'] });
  assert.equal(r.ran, false);
  assert.equal(r.text, '');
});

test('affected-tests: runAffectedTests 用注入 runner 运行并格式化通过 / 失败结果', async () => {
  const root = tmpDir();
  write(root, 'src/x.js', 'module.exports = { x: 1 };\n');
  write(root, 'test/x.test.js', 'const { x } = require("../src/x");\n');
  const calls = [];
  const okRes = await at.runAffectedTests({ rootDir: root, changedFiles: ['src/x.js'], run: async (cmd, opts) => { calls.push({ cmd, opts }); return { code: 0, stdout: 'ℹ tests 3\nℹ pass 3\nℹ fail 0\n', stderr: '' }; } });
  assert.equal(okRes.ran, true);
  assert.equal(okRes.ok, true);
  assert.equal(calls[0].cmd, 'node --test test/x.test.js');
  assert.ok(okRes.text.includes('【受影响单测】✅'));
  assert.ok(okRes.text.includes('pass 3'));
  const failRes = await at.runAffectedTests({ rootDir: root, changedFiles: ['src/x.js'], run: async () => ({ code: 1, stdout: '', stderr: 'AssertionError: boom' }) });
  assert.equal(failRes.ok, false);
  assert.ok(failRes.text.includes('❌'));
  assert.ok(failRes.text.includes('boom'));
});

test('affected-tests: 真实执行 node --test 只跑受影响测试', async () => {
  const root = tmpDir();
  write(root, 'src/math.js', 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n');
  write(root, 'src/str.js', 'module.exports = { up: s => s.toUpperCase() };\n');
  write(root, 'test/math.test.js', 'const test = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../src/math");\ntest("add", () => { assert.equal(add(1, 2), 3); });\n');
  // 故意写一个会失败的无关测试：如果只跑受影响测试，它不应被执行
  write(root, 'test/str.test.js', 'const test = require("node:test");\nconst assert = require("node:assert");\ntest("fail", () => { assert.equal(1, 2); });\n');
  const r = await at.runAffectedTests({ rootDir: root, changedFiles: ['src/math.js'], timeoutMs: 30000 });
  assert.equal(r.ran, true);
  assert.equal(r.ok, true, r.output);
  assert.deepEqual(r.files, ['test/math.test.js']);
});

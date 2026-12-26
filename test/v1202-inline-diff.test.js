/**
 * v1.20.x：会话界面内联 diff —— AI 修改文件时直接在对话里显示彩色增删行
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ansi = require('../src/tui/ansi');
const { executeTool } = require('../src/agent-tools');
const { runExtraTool } = require('../src/tools-extra');
const REPLDockUI = require('../src/repl-dock-ui');

ansi.setColorLevel(3);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-diff-'));
}

test('inline diff: edit_file 记录 diff（相对路径 + 增删行）', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'a.js'), 'const x = 1;\nconsole.log(x);\n', 'utf8');
  const ctx = { rootDir: dir, mode: 'auto', _diffs: [] };
  const r = await executeTool('edit_file', { path: 'a.js', old_string: 'const x = 1;', new_string: 'const x = 2;\nconst y = 3;' }, ctx);
  assert.match(r, /已编辑/);
  assert.equal(ctx._diffs.length, 1);
  assert.equal(ctx._diffs[0].path, 'a.js');
  assert.match(ctx._diffs[0].diff, /-const x = 1;/);
  assert.match(ctx._diffs[0].diff, /\+const x = 2;/);
  assert.match(ctx._diffs[0].diff, /\+const y = 3;/);
});

test('inline diff: write_file 新建 / 覆盖都记录 diff', async () => {
  const dir = tmpDir();
  const ctx = { rootDir: dir, mode: 'auto', _diffs: [] };
  await executeTool('write_file', { path: 'new.txt', content: 'hello\nworld\n' }, ctx);
  assert.equal(ctx._diffs.length, 1);
  assert.match(ctx._diffs[0].diff, /\+hello/);
  assert.ok(!/^-\S/m.test(ctx._diffs[0].diff.replace(/^--- .*$/m, '')));
  const ctx2 = { rootDir: dir, mode: 'auto', _diffs: [] };
  await executeTool('write_file', { path: 'new.txt', content: 'hello\nthere\n' }, ctx2);
  assert.match(ctx2._diffs[0].diff, /-world/);
  assert.match(ctx2._diffs[0].diff, /\+there/);
  // 内容未变不产生 diff
  const ctx3 = { rootDir: dir, mode: 'auto', _diffs: [] };
  await executeTool('write_file', { path: 'new.txt', content: 'hello\nthere\n' }, ctx3);
  assert.equal(ctx3._diffs.length, 0);
});

test('inline diff: batch_edit 每个改动文件各一条 diff', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'x.js'), 'a\nb\n', 'utf8');
  const ctx = { rootDir: dir, mode: 'auto', _diffs: [] };
  const r = await executeTool('batch_edit', {
    edits: [{ path: 'x.js', old_string: 'b', new_string: 'B' }],
    writes: [{ path: 'sub/y.js', content: 'y\n' }]
  }, ctx);
  assert.match(r, /批量编辑完成/);
  assert.equal(ctx._diffs.length, 2);
  const byPath = Object.fromEntries(ctx._diffs.map(d => [d.path, d.diff]));
  assert.match(byPath['x.js'], /-b/);
  assert.match(byPath['x.js'], /\+B/);
  assert.match(byPath['sub/y.js'], /\+y/);
});

test('inline diff: apply_patch 与 ast_edit 也记录 diff', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'p.txt'), 'one\ntwo\nthree\n', 'utf8');
  const ctx = { rootDir: dir, mode: 'auto', _diffs: [] };
  const patch = '--- a/p.txt\n+++ b/p.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n';
  const r = await runExtraTool('apply_patch', { path: 'p.txt', patch }, ctx);
  assert.match(r, /已应用补丁/);
  assert.equal(ctx._diffs.length, 1);
  assert.equal(ctx._diffs[0].path, 'p.txt');
  assert.match(ctx._diffs[0].diff, /-two/);
  assert.match(ctx._diffs[0].diff, /\+TWO/);

  fs.writeFileSync(path.join(dir, 'f.js'), 'function f(a) {\n  return a + 1;\n}\n', 'utf8');
  const ctx2 = { rootDir: dir, mode: 'auto', _diffs: [] };
  const r2 = await runExtraTool('ast_edit', { path: 'f.js', op: 'replace', symbol: 'f', new_text: 'function f(a) {\n  return a + 2;\n}' }, ctx2);
  assert.match(r2, /✅/);
  assert.equal(ctx2._diffs.length, 1);
  assert.match(ctx2._diffs[0].diff, /-  return a \+ 1;/);
  assert.match(ctx2._diffs[0].diff, /\+  return a \+ 2;/);
});

test('inline diff: 展开工具后渲染彩色 diff，收起时隐藏详情', () => {
  const diff = '--- a/src/app.js\n+++ b/src/app.js\n@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n';
  const blk = {
    name: 'edit_file', expanded: true, done: true, argsText: '{}', resultText: '✅ 已编辑',
    diffs: [{ path: 'src/app.js', diff }], diffStat: { add: 1, del: 1 }
  };
  const lines = REPLDockUI.prototype._toolLines.call(null, blk, 100);
  const plain = lines.map(l => ansi.stripAnsi(l));
  assert.match(plain[0], /edit_file/);
  assert.match(plain[0], /\+1/);
  assert.match(plain[0], /-1/);
  assert.ok(plain.some(l => l.includes('✎ src/app.js')));
  assert.ok(plain.some(l => l.includes('-const b = 2;')));
  assert.ok(plain.some(l => l.includes('+const b = 3;')));
  assert.ok(plain.some(l => l.includes('const c = 4;')));
  // 有颜色：增行绿色、删行红色
  const plusLine = lines.find(l => ansi.stripAnsi(l).includes('+const b = 3;'));
  const minusLine = lines.find(l => ansi.stripAnsi(l).includes('-const b = 2;'));
  assert.ok(plusLine.includes('\x1b['), '增行应带颜色');
  assert.notEqual(plusLine, minusLine);
  assert.ok(lines.some(l => ansi.stripAnsi(l).includes('参数：')));
  assert.equal(REPLDockUI.prototype._toolLines.call(null, { ...blk, expanded: false }, 100).length, 1);
  // 没有 diff 的普通工具不显示 diff 区
  const plainLines = REPLDockUI.prototype._toolLines.call(null, { name: 'read_file', expanded: false, done: true, argsText: '{}', resultText: 'ok', diffs: null }, 100);
  assert.equal(plainLines.length, 1);
  // 超长改动截断
  const many = Array.from({ length: 200 }, (_, i) => '+' + 'line ' + i).join('\n');
  const bigLines = REPLDockUI.prototype._toolLines.call(null, { name: 'write_file', expanded: true, done: true, argsText: '{}', resultText: 'ok', diffs: [{ path: 'big.js', diff: many }], diffStat: { add: 200, del: 0 } }, 100);
  const bigPlain = bigLines.map(l => ansi.stripAnsi(l));
  assert.ok(bigPlain.some(l => l.includes('已折叠')));
  assert.ok(bigLines.length < 100);
});

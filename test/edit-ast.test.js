const test = require('node:test');
const assert = require('node:assert');
const em = require('../src/edit-match');
const ast = require('../src/ast-edit');

test('edit-match: 精确匹配', () => {
  const r = em.findExactOrFuzzy('a\nb\nc', 'b');
  assert.deepStrictEqual(r, { index: 2, length: 1, strategy: 'exact' });
  assert.strictEqual(em.findExactOrFuzzy('abc', 'zzz'), null);
  assert.strictEqual(em.findExactOrFuzzy('abc', ''), null);
  assert.deepStrictEqual(em.countMatches('x x', 'x'), { exact: 2, fuzzy: 0 });
});

test('edit-match: 空白模糊匹配回退', () => {
  const content = 'function f() {\n    return 1;\n}\n';
  const oldStr = 'function f() {\n  return 1;\n}';
  assert.strictEqual(em.countMatches(content, oldStr).exact, 0);
  const r = em.findExactOrFuzzy(content, oldStr);
  assert.ok(r && r.strategy === 'fuzzy');
  assert.strictEqual(content.slice(r.index, r.index + r.length), 'function f() {\n    return 1;\n}');
  assert.ok(em.countMatches(content, oldStr).fuzzy >= 1);
  const re = em.fuzzyRegExp('a   b');
  assert.ok(re.test('a\n\tb'));
  assert.strictEqual(em.fuzzyRegExp('   '), null);
});

test('edit-match: 按行号替换（1-based 闭区间）', () => {
  const c = 'l1\nl2\nl3\nl4';
  assert.strictEqual(em.replaceLines(c, 2, 2, 'X'), 'l1\nX\nl3\nl4');
  assert.strictEqual(em.replaceLines(c, 2, 3, 'X\nY'), 'l1\nX\nY\nl4');
  assert.strictEqual(em.replaceLines(c, 1, 4, 'Z'), 'Z');
  assert.strictEqual(em.replaceLines(c, 0, 1, 'Z'), null);
  assert.strictEqual(em.replaceLines(c, 5, 5, 'Z'), null);
  assert.strictEqual(em.replaceLines(c, 3, 2, 'Z'), null);
  assert.strictEqual(em.countOccurrences('aaa', 'aa'), 1);
});

test('ast-edit: 列出符号', () => {
  const code = 'function foo(a) { return a; }\nconst bar = 1;\nclass A {\n  m() {}\n  static s() {}\n  field = 2;\n}\n';
  const syms = ast.listSymbols(code);
  const names = syms.map(s => s.kind + ':' + s.name);
  assert.ok(names.includes('function:foo'));
  assert.ok(names.includes('variable:bar'));
  assert.ok(names.includes('class:A'));
  assert.ok(names.includes('method:m'));
  assert.ok(names.includes('method:s'));
  assert.ok(names.includes('field:field'));
  const foo = syms.find(s => s.name === 'foo');
  assert.strictEqual(foo.lineStart, 1);
  assert.strictEqual(foo.lineEnd, 1);
  const m = syms.find(s => s.name === 'm');
  assert.strictEqual(m.parent, 'A');
});

test('ast-edit: list / replace / insert / delete', () => {
  const code = 'function foo() {\n  return 1;\n}\n\nconst bar = 2;\n';
  const list = ast.applyOp(code, { op: 'list' });
  assert.ok(list.message.includes('foo') && list.message.includes('bar'));
  assert.strictEqual(list.code, code);

  const rep = ast.applyOp(code, { op: 'replace', symbol: 'foo', code: 'function foo() { return 42; }' });
  assert.ok(rep.code.includes('return 42'));
  assert.ok(!rep.code.includes('return 1'));
  assert.ok(rep.code.includes('const bar = 2;'));

  const after = ast.applyOp(code, { op: 'insert_after', symbol: 'bar', code: 'const baz = 3;' });
  assert.ok(after.code.includes('const bar = 2;\nconst baz = 3;'));

  const before = ast.applyOp(code, { op: 'insert_before', symbol: 'foo', code: '// header' });
  assert.ok(before.code.startsWith('// header\nfunction foo'));

  const del = ast.applyOp(code, { op: 'delete', symbol: 'bar' });
  assert.ok(!del.code.includes('const bar'));

  // 不误伤注释/字符串里的同名文字
  const tricky = '// function foo() {}\nfunction foo() { return 1; }\nconst s = "function foo(){}";\n';
  const d2 = ast.applyOp(tricky, { op: 'delete', symbol: 'foo' });
  assert.ok(d2.code.includes('// function foo() {}'));
  assert.ok(d2.code.includes('"function foo(){}"'));
  assert.ok(!d2.code.includes('return 1'));
});

test('ast-edit: 错误处理', () => {
  assert.throws(() => ast.applyOp('function a(){}', { op: 'delete', symbol: 'missing' }), /未找到/);
  assert.throws(() => ast.applyOp('function a(){}', { op: 'replace', symbol: 'a' }), /缺少/);
  assert.throws(() => ast.applyOp('function a(){}', { op: 'bogus' }), /未知/);
  assert.throws(() => ast.applyOp('function a(){}', { op: 'replace', symbol: 'a', code: 'function a( {' }), /语法|解析/);
  assert.throws(() => ast.parseJs('const = ;'), /./);
  // 方法操作需要 parent
  const code = 'class A { m() { return 1; } }\nclass B { m() { return 2; } }';
  const r = ast.applyOp(code, { op: 'replace', symbol: 'm', parent: 'B', code: 'm() { return 9; }' });
  assert.ok(r.code.includes('return 9') && r.code.includes('return 1'));
});

// 改动影响面提示测试：导出符号提取 / 签名对比 / 跨文件调用点
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-impact-home-'));
const impact = require('../src/impact');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-impact-')); }

test('impact: extractExports 识别 ESM / CommonJS 导出与签名', () => {
  const esm = [
    'export function greet(name, punct) { return name + punct; }',
    'export async function load(id) { return id; }',
    'export class Store { }',
    'export const VERSION = "1.0";',
    'export const add = (a, b) => a + b;',
    'export interface Options { deep?: boolean }',
    'export { helper as util, other };',
    'function helper(x) { return x; }'
  ].join('\n');
  const m = impact.extractExports(esm);
  assert.ok(m.has('greet')); assert.equal(m.get('greet').sig, 'function greet(name, punct)');
  assert.ok(m.has('load')); assert.equal(m.get('load').sig, 'function load(id)');
  assert.ok(m.has('Store')); assert.equal(m.get('Store').sig, 'class Store');
  assert.ok(m.has('VERSION'));
  assert.ok(m.has('add')); assert.ok(m.get('add').sig.includes('(a, b)'));
  assert.ok(m.has('Options'));
  assert.ok(m.has('util'), 'export { helper as util } 导出名是 util');
  assert.ok(m.has('other'));
  assert.equal(m.has('default'), false);

  const cjs = [
    'function greet(name) { return name; }',
    'exports.ping = function ping(host) { return host; };',
    'module.exports.extra = 1;',
    'module.exports = { greet, run: function run(x) { return x; } };'
  ].join('\n');
  const c = impact.extractExports(cjs);
  assert.ok(c.has('ping')); assert.ok(c.get('ping').sig.includes('(host)'));
  assert.ok(c.has('extra'));
  assert.ok(c.has('greet'));
  assert.ok(c.has('run'));
});

test('impact: diffExports 识别签名变化 / 删除 / 新增', () => {
  const before = 'export function a(x) {}\nexport function b(y) {}\nexport const c = 1;';
  const after = 'export function a(x, y) {}\nexport const c = 2;\nexport function d() {}';
  const changes = impact.diffExports(before, after);
  const byName = Object.fromEntries(changes.map(c => [c.name, c.kind]));
  assert.equal(byName.a, 'changed');
  assert.equal(byName.b, 'removed');
  assert.equal(byName.c, 'changed');
  assert.equal(byName.d, 'added');
  assert.deepEqual(impact.diffExports(before, before), []);
});

test('impact: analyzeImpact 找出其他文件的调用点并格式化为精简提示', () => {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const libOld = 'function greet(name) {\n  return "hi " + name;\n}\nfunction other() {}\nmodule.exports = { greet, other };\n';
  const libNew = 'function greet(name, punct) {\n  return "hi " + name + punct;\n}\nfunction other() {}\nmodule.exports = { greet, other };\n';
  const libAbs = path.join(root, 'src', 'lib.js');
  fs.writeFileSync(libAbs, libNew, 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'const { greet } = require("./lib");\nconsole.log(greet("a"));\ngreet("b");\n', 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'util.js'), 'const lib = require("./lib");\nlib.greet("c");\n', 'utf8');
  const r = impact.analyzeImpact([{ path: 'src/lib.js', absPath: libAbs, oldText: libOld, newText: libNew }], { rootDir: root });
  assert.ok(r, '应返回影响面');
  assert.equal(r.symbols.length, 1);
  assert.equal(r.symbols[0].name, 'greet');
  assert.equal(r.symbols[0].kind, 'changed');
  assert.ok(r.refs.some(x => x.rel.replace(/\\/g, '/').endsWith('src/app.js')), 'app.js 的调用点应在列表中');
  assert.ok(r.refs.some(x => x.rel.replace(/\\/g, '/').endsWith('src/util.js')), 'util.js 的调用点应在列表中');
  assert.ok(r.text.includes('【影响面】'));
  assert.ok(r.text.includes('greet'));
  assert.ok(r.text.includes('签名变化'));
  assert.ok(r.text.includes('app.js'));
  // 同文件的引用不算跨文件影响
  assert.ok(!r.refs.some(x => String(x.rel).replace(/\\/g, '/') === 'src/lib.js'));
});

test('impact: 没有导出变化时返回 null；非导出改动不产生提示', () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'a.js'), 'function helper(x) { return x; }\nmodule.exports = { helper };\n', 'utf8');
  const oldText = 'function helper(x) { return x; }\nmodule.exports = { helper };\n';
  const newText = 'function helper(x) { return x * 2; }\nmodule.exports = { helper };\n';
  const r = impact.analyzeImpact([{ path: 'a.js', absPath: path.join(root, 'a.js'), oldText, newText }], { rootDir: root });
  assert.equal(r, null, '只改函数体、签名没变，不需要提示调用方');
  assert.equal(impact.analyzeImpact([], { rootDir: root }), null);
  assert.equal(impact.formatImpact(null), '');
});

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const em = require('../src/edit-match');
const { executeTool } = require('../src/agent-tools');
const { applyAnthropicCache } = require('../src/agent-prompt');
const { promptCacheKey } = require('../src/model-router');

test('edit-match: CRLF 文件用 LF 的 old_string 精确匹配并保留 CRLF', () => {
  const content = 'const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n';
  const r = em.applyEdit(content, 'const b = 2;', 'const b = 20;');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.strategy, 'exact');
  assert.strictEqual(r.content, 'const a = 1;\r\nconst b = 20;\r\nconst c = 3;\r\n');
  assert.ok(!/(?<!\r)\n/.test(r.content), '不应产生混合换行');
});

test('edit-match: 模糊匹配按文件实际缩进对齐 new_string', () => {
  const content = 'function f() {\n    if (x) {\n        return 1;\n    }\n}\n';
  // 模型给的 old/new 都是 2 空格缩进，文件是 4 空格
  const oldStr = 'if (x) {\n  return 1;\n}';
  const newStr = 'if (x) {\n  return 2;\n}';
  const r = em.applyEdit(content, oldStr, newStr);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.strategy, 'fuzzy');
  assert.strictEqual(r.content, 'function f() {\n    if (x) {\n        return 2;\n    }\n}\n');
});

test('edit-match: 模糊匹配不切断标识符（避免 foo 命中 foobar）', () => {
  const content = 'const foobar = 1;\nconst foo = 2;\n';
  // foo = 1 只能出现在 foobar = 1 内部，带边界后不应误匹配
  assert.strictEqual(em.applyEdit(content, 'foo = 1', 'foo = 10').reason, 'not-found');
  // 完整的 foo = 2 可以正常匹配
  const r = em.applyEdit(content, 'foo = 2', 'foo = 20');
  assert.strictEqual(r.ok, true);
  assert.ok(r.content.includes('const foobar = 1;'), '不应改动 foobar');
  assert.ok(r.content.includes('const foo = 20;'));
});

test('edit-match: 多处匹配返回 ambiguous；replace_all 全部替换（含模糊）', () => {
  // 精确匹配唯一时直接命中（不因其它行模糊相似而报歧义）
  const exactWins = em.applyEdit('a  = 1;\na   = 1;\n', 'a   = 1', 'a = 9');
  assert.strictEqual(exactWins.ok, true);
  assert.strictEqual(exactWins.strategy, 'exact');
  const content2 = 'x  = 1;\nx   = 1;\n';
  const amb2 = em.applyEdit(content2, 'x = 1', 'x = 2');
  assert.strictEqual(amb2.ok, false);
  assert.strictEqual(amb2.reason, 'ambiguous');
  assert.strictEqual(amb2.count, 2);
  const all = em.applyEdit(content2, 'x = 1', 'x = 2', { replaceAll: true });
  assert.strictEqual(all.ok, true);
  assert.strictEqual(all.content, 'x = 2;\nx = 2;\n');
  assert.strictEqual(em.applyEdit('abc', 'zzz', 'x').reason, 'not-found');
});

test('edit-match: 空 old_string / 未找到', () => {
  assert.strictEqual(em.applyEdit('abc', '', 'x').reason, 'empty-old');
  assert.strictEqual(em.applyEdit('abc', 'zzz', 'x').reason, 'not-found');
});

test('edit_file 工具: CRLF 文件 + 缩进差异可正确落盘', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-edit-'));
  const file = path.join(root, 'a.js');
  fs.writeFileSync(file, 'function f() {\r\n    return 1;\r\n}\r\n');
  const ctx = { rootDir: root, mode: 'auto', confirm: async () => true, readFiles: new Set(), requireReadBeforeWrite: false };
  const res = await executeTool('edit_file', { path: 'a.js', old_string: 'return 1;', new_string: 'return 2;' }, ctx);
  assert.ok(/已编辑/.test(res), res);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'function f() {\r\n    return 2;\r\n}\r\n');
});

test('prompt cache: Anthropic 断点落在最后一个非 thinking 块上', () => {
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'done' }, { type: 'thinking', thinking: '...' }] }
  ];
  const r = applyAnthropicCache('sys', [{ name: 't1' }, { name: 't2' }], messages);
  assert.deepStrictEqual(r.system[0].cache_control, { type: 'ephemeral' });
  assert.deepStrictEqual(r.tools[1].cache_control, { type: 'ephemeral' });
  assert.strictEqual(r.tools[0].cache_control, undefined);
  const blocks = r.messages[1].content;
  assert.deepStrictEqual(blocks[1].cache_control, { type: 'ephemeral' });
  assert.strictEqual(blocks[2].cache_control, undefined);
  // 不修改原消息对象
  assert.strictEqual(messages[1].content[1].cache_control, undefined);
});

test('prompt cache: OpenAI prompt_cache_key 只随 system / 工具 / 根目录变化，不随对话轮次变化', () => {
  const base = { systemPrompt: 'sys', tools: [{ function: { name: 'read_file' } }, { function: { name: 'edit_file' } }], rootDir: '/p' };
  const k1 = promptCacheKey(base);
  const k2 = promptCacheKey(Object.assign({}, base, { tools: [{ function: { name: 'read_file' } }, { function: { name: 'edit_file' } }] }));
  assert.strictEqual(k1, k2);
  assert.notStrictEqual(k1, promptCacheKey(Object.assign({}, base, { tools: [{ function: { name: 'read_file' } }] })));
  assert.notStrictEqual(k1, promptCacheKey(Object.assign({}, base, { systemPrompt: 'sys2' })));
});

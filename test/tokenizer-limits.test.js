const test = require('node:test');
const assert = require('node:assert');
const tok = require('../src/tokenizer');
const limits = require('../src/model-limits');
const cc = require('../src/context-compact');

test('tokenizer: 真实 BPE 计数', () => {
  assert.strictEqual(tok.countTokens('', 'gpt-4o'), 0);
  assert.strictEqual(tok.countTokens(null, 'gpt-4o'), 0);
  assert.ok(tok.countTokens('hello world', 'gpt-4o') >= 1);
  // 中文按真实分词器计数（通常 1 字 1 token 左右）
  const zh = tok.countTokens('你好世界', 'gpt-4o');
  assert.ok(zh >= 2 && zh <= 8, 'zh tokens=' + zh);
  assert.strictEqual(tok.isExact('gpt-4o'), true);
});

test('tokenizer: 模型 → 编码选择', () => {
  assert.strictEqual(tok.encodingForModel('gpt-4o'), 'o200k');
  assert.strictEqual(tok.encodingForModel('gpt-5-mini'), 'o200k');
  assert.strictEqual(tok.encodingForModel('o3-mini'), 'o200k');
  assert.strictEqual(tok.encodingForModel('gpt-4-turbo'), 'cl100k');
  assert.strictEqual(tok.encodingForModel('claude-sonnet-5-5'), 'cl100k');
  const old = process.env.APICODE_TOKENIZER;
  process.env.APICODE_TOKENIZER = 'cl100k';
  assert.strictEqual(tok.encodingForModel('gpt-4o'), 'cl100k');
  process.env.APICODE_TOKENIZER = 'o200k';
  assert.strictEqual(tok.encodingForModel('claude-x'), 'o200k');
  if (old === undefined) delete process.env.APICODE_TOKENIZER; else process.env.APICODE_TOKENIZER = old;
});

test('tokenizer: fallbackEstimate CJK 与英文估算', () => {
  assert.strictEqual(tok.fallbackEstimate(''), 0);
  assert.strictEqual(tok.fallbackEstimate('中文中文'), 4);
  assert.strictEqual(tok.fallbackEstimate('abcdefgh'), 2);
});

test('model-limits: 模型表', () => {
  assert.deepStrictEqual(limits.getModelLimits('claude-sonnet-5-5'), { context: 200000, maxOutput: 64000 });
  assert.deepStrictEqual(limits.getModelLimits('gpt-4o'), { context: 128000, maxOutput: 16384 });
  assert.deepStrictEqual(limits.getModelLimits('gpt-4.1'), { context: 1000000, maxOutput: 32768 });
  assert.deepStrictEqual(limits.getModelLimits('unknown-model-xyz'), { context: limits.DEFAULT_CONTEXT, maxOutput: limits.DEFAULT_MAX_OUTPUT });
});

test('model-limits: computeMaxTokens 自适应', () => {
  // 小模型不超过 maxOutput
  assert.strictEqual(limits.computeMaxTokens({ model: 'gpt-4', inputTokens: 100 }), 4096);
  // 大窗口模型默认按 maxOutput
  assert.strictEqual(limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 1000 }), 64000);
  // 输入接近窗口时收缩
  const tight = limits.computeMaxTokens({ model: 'gpt-4o', inputTokens: 127000 });
  assert.ok(tight >= limits.MIN_OUTPUT && tight < 16384, 'tight=' + tight);
  // 输入超过窗口也至少保留 MIN_OUTPUT
  assert.strictEqual(limits.computeMaxTokens({ model: 'gpt-4o', inputTokens: 999999 }), limits.MIN_OUTPUT);
  // override 覆盖上限
  assert.strictEqual(limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 100, override: 8000 }), 8000);
  // 显式覆盖值不再被模型表截断，仅受窗口余量约束
  assert.strictEqual(limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 100, override: 999999 }), 200000 - 100 - limits.SAFETY_MARGIN);
  // 不限：用尽窗口余量
  assert.strictEqual(limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 100, override: Infinity }), 200000 - 100 - limits.SAFETY_MARGIN);
  assert.strictEqual(limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 100, override: 'max' }), 200000 - 100 - limits.SAFETY_MARGIN);
  assert.strictEqual(limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 100, override: -1 }), 200000 - 100 - limits.SAFETY_MARGIN);
  // hardCap 自动调低
  assert.strictEqual(limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 100, override: Infinity, hardCap: 4096 }), 4096);
  // deepseek 细分
  assert.strictEqual(limits.getModelLimits('deepseek-reasoner').maxOutput, 65536);
  assert.strictEqual(limits.getModelLimits('deepseek-chat').maxOutput, 65536);
  assert.strictEqual(limits.getModelLimits('deepseek-flash').maxOutput, 65536);
  // isMaxTokensError
  assert.strictEqual(limits.isMaxTokensError({ status: 400, message: 'invalid max_tokens value, the valid range of max_tokens is [1, 8192]' }), true);
  assert.strictEqual(limits.isMaxTokensError({ status: 400, message: "max_tokens: 100000 > 64000, which is the maximum allowed number of output tokens" }), true);
  assert.strictEqual(limits.isMaxTokensError({ status: 400, message: "This model's maximum context length is 128000 tokens" }), false);
  assert.strictEqual(limits.isMaxTokensError({ status: 401, message: 'invalid max_tokens' }), false);
  assert.strictEqual(limits.isMaxTokensError(new Error('network')), false);
  // normalizeOutputOverride
  assert.strictEqual(limits.normalizeOutputOverride('max'), Infinity);
  assert.strictEqual(limits.normalizeOutputOverride(-1), Infinity);
  assert.strictEqual(limits.normalizeOutputOverride(8000), 8000);
  assert.strictEqual(limits.normalizeOutputOverride(0), 0);
  assert.strictEqual(limits.normalizeOutputOverride('abc'), 0);
  // 思考预算占用输出空间
  const withBudget = limits.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 1000, reasoningBudget: 16000, override: 32000 });
  assert.strictEqual(withBudget, 16000);
});

test('context-compact: 使用真实分词器 + 局部压缩', () => {
  assert.strictEqual(cc.estimateTextTokens(''), 0);
  assert.ok(cc.estimateTextTokens('x'.repeat(400)) > 10);
  const msgs = [
    { role: 'user', content: 'hi' },
    { role: 'tool', tool_call_id: '1', content: 'A'.repeat(5000) },
    { role: 'assistant', content: 'ok' }
  ];
  const r = cc.partialCompactMessages(msgs, { keepLast: 1, maxChars: 100 });
  assert.strictEqual(r.changed, 1);
  assert.ok(r.savedChars >= 5000);
  assert.ok(r.messages[1].content.startsWith('[较早的工具输出已省略'));
  assert.strictEqual(r.messages[2].content, 'ok');
  // 最近的 keepLast 条不受影响
  const r2 = cc.partialCompactMessages(msgs, { keepLast: 5, maxChars: 100 });
  assert.strictEqual(r2.changed, 0);
  // Anthropic tool_result 块
  const an = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'B'.repeat(3000) }] }, { role: 'assistant', content: 'done' }];
  const r3 = cc.partialCompactMessages(an, { keepLast: 1, maxChars: 100 });
  assert.strictEqual(r3.changed, 1);
  assert.ok(String(r3.messages[0].content[0].content).includes('已省略'));
  // 原数组不被修改
  assert.strictEqual(msgs[1].content.length, 5000);
});

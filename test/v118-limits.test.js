const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Agent = require('../src/agent');
const limits = require('../src/model-limits');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-lim-')); }

function makeAgent(overrides = {}) {
  return new Agent(Object.assign({
    type: 'openai', apiKey: 'test-key', model: 'gpt-4o', baseUrl: 'https://api.example.com',
    rootDir: tmpDir(), reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false
  }, overrides));
}

function streamOf(chunks) {
  return { async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } };
}

function truncated(text) {
  return streamOf([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
  ]);
}

function finished(text) {
  return streamOf([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
  ]);
}

test('v1.18: maxAutoContinue 默认为有限值 5，续写不占用 maxSteps，超过上限后停止', async () => {
  const a = makeAgent({ maxSteps: 1 });
  assert.strictEqual(a.maxAutoContinue, 5);
  let n = 0;
  a.client = {
    chat: { completions: { create: async () => (++n <= 6 ? truncated('p' + n) : finished('END')) } }
  };
  const notices = [];
  const r = await a.run('hi', { onNotice: (t) => notices.push(t) });
  assert.strictEqual(n, 6); // 首次 + 5 次自动续写
  assert.strictEqual(r.content, 'p1p2p3p4p5p6');
  assert.ok(notices.some(t => t.includes('（1/5）')), notices.join('|'));
  assert.ok(notices.some(t => t.includes('（5/5）')), notices.join('|'));
  assert.ok(notices.some(t => t.includes('已连续自动续写 5 次')), notices.join('|'));
});

test('v1.18: maxEmptyRetries 默认为 3，连续空响应达到上限后停止', async () => {
  const a = makeAgent({ maxSteps: 10 });
  assert.strictEqual(a.maxEmptyRetries, 3);
  let n = 0;
  a.client = {
    chat: { completions: { create: async () => { n++; return streamOf([{ choices: [{ delta: {}, finish_reason: 'stop' }] }]); } } }
  };
  const notices = [];
  const r = await a.run('hi', { onNotice: (t) => notices.push(t) });
  assert.strictEqual(n, 4); // 首次 + 3 次重试
  assert.ok(notices.some(t => t.includes('1/3')), notices.join('|'));
  assert.ok(notices.some(t => t.includes('连续未返回内容')), notices.join('|'));
  assert.ok(typeof r.content === 'string');
});

test('v1.18: 显式 maxAutoContinue 有限值仍生效，并显示 n/max', async () => {
  const a = makeAgent({ maxAutoContinue: 2 });
  assert.strictEqual(a.maxAutoContinue, 2);
  let n = 0;
  a.client = { chat: { completions: { create: async () => { n++; return truncated('x'); } } } };
  const notices = [];
  const r = await a.run('hi', { onNotice: (t) => notices.push(t) });
  assert.strictEqual(n, 3);
  assert.strictEqual(r.content, 'xxx');
  assert.ok(notices.some(t => t.includes('（1/2）')), notices.join('|'));
  assert.ok(notices.some(t => t.includes('（2/2）')), notices.join('|'));
  assert.ok(notices.some(t => t.includes('已连续自动续写 2 次')));
});

test('v1.18: 环境变量 APICODE_MAX_AUTO_CONTINUE 生效', () => {
  const prev = process.env.APICODE_MAX_AUTO_CONTINUE;
  process.env.APICODE_MAX_AUTO_CONTINUE = '5';
  try {
    assert.strictEqual(makeAgent().maxAutoContinue, 5);
    assert.strictEqual(makeAgent({ maxAutoContinue: 2 }).maxAutoContinue, 2);
  } finally {
    if (prev === undefined) delete process.env.APICODE_MAX_AUTO_CONTINUE; else process.env.APICODE_MAX_AUTO_CONTINUE = prev;
  }
  assert.strictEqual(makeAgent().maxAutoContinue, 5);
});

test('v1.18: 环境变量 APICODE_MAX_EMPTY_RETRIES 生效', () => {
  const prev = process.env.APICODE_MAX_EMPTY_RETRIES;
  process.env.APICODE_MAX_EMPTY_RETRIES = '7';
  try {
    assert.strictEqual(makeAgent().maxEmptyRetries, 7);
    assert.strictEqual(makeAgent({ maxEmptyRetries: 1 }).maxEmptyRetries, 1);
  } finally {
    if (prev === undefined) delete process.env.APICODE_MAX_EMPTY_RETRIES; else process.env.APICODE_MAX_EMPTY_RETRIES = prev;
  }
  assert.strictEqual(makeAgent().maxEmptyRetries, 3);
});

test('v1.18: 服务商拒绝 max_tokens 时自动调低并重试同一轮', async () => {
  const a = makeAgent();
  assert.strictEqual(a._maxTokensFor(0), 16384);
  const seen = [];
  let n = 0;
  a.client = {
    chat: {
      completions: {
        create: async (opts) => {
          seen.push(opts.max_tokens);
          n++;
          if (opts.max_tokens > 8192) {
            const err = new Error('invalid max_tokens value, the valid range of max_tokens is [1, 8192]');
            err.status = 400;
            throw err;
          }
          return finished('ok');
        }
      }
    }
  };
  const notices = [];
  const r = await a.run('hi', { onNotice: (t) => notices.push(t) });
  assert.strictEqual(r.content, 'ok');
  assert.deepStrictEqual(seen, [16384, 8192]);
  assert.strictEqual(a._autoMaxTokensCap, 8192);
  assert.strictEqual(a._maxTokensFor(0), 8192);
  assert.ok(notices.some(t => t.includes('自动调低为 8192')), notices.join('|'));
});

test('v1.18: 上下文超长错误不会被误判为 max_tokens 拒绝', async () => {
  const a = makeAgent();
  a.client = {
    chat: {
      completions: {
        create: async () => {
          const err = new Error("This model's maximum context length is 128000 tokens");
          err.status = 400;
          throw err;
        }
      }
    }
  };
  await assert.rejects(() => a.run('hi', {}), /maximum context length/);
  assert.strictEqual(a._autoMaxTokensCap, null);
});

test('v1.18: 辅助函数 _autoContinueProgress / _shrinkMaxTokens', () => {
  const inf = makeAgent();
  assert.strictEqual(inf._autoContinueProgress(4), '4/5');
  assert.strictEqual(makeAgent({ maxAutoContinue: 7 })._autoContinueProgress(4), '4/7');
  // gpt-4o 表上限 16384：从 16384 失败后减半到 8192
  assert.strictEqual(inf._shrinkMaxTokens(16384), 8192);
  // 高于表上限时先降到表上限
  assert.strictEqual(inf._shrinkMaxTokens(100000), 16384);
  assert.strictEqual(inf._shrinkMaxTokens(1024), 0);
  assert.strictEqual(inf._shrinkMaxTokens(1500), 1024);
});

test('v1.18: 无限覆盖 maxOutputTokens（max）用尽窗口余量', () => {
  const a = makeAgent({ model: 'gpt-4o', maxOutputTokens: 'max' });
  assert.strictEqual(a.maxOutputTokens, Infinity);
  const exp = 128000 - a.contextTokens() - limits.SAFETY_MARGIN;
  assert.strictEqual(a._maxTokensFor(0), exp);
  assert.ok(exp > 16384);
});

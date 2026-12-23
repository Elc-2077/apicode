const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 隔离 HOME / 数据目录：所有路径都由 paths.js 现算
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-doctor-'));
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;
delete process.env.APICODE_HOME;

const doctor = require('../src/doctor');
const Agent = require('../src/agent');

function makeAgent(extra, setup) {
  const agent = new Agent(Object.assign({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(),
    agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false, hooksEnabled: false, maxSteps: 1,
    sessionState: { todos: [], memoryNotes: [] }
  }, extra || {}));
  if (setup) setup(agent);
  return agent;
}

test('doctor: 诊断记录器只保留最近 50 轮', () => {
  const d = doctor.createDiagnostics({ limit: 50, defaults: { requestedModel: 'gpt-4o' } });
  assert.equal(d.limit, 50);
  for (let i = 0; i < 60; i++) d.record({ at: i, actualModel: 'gpt-4o', usage: { prompt_tokens: 10, completion_tokens: 1 } });
  assert.equal(d.count(), 50);
  const snaps = d.snapshots();
  assert.equal(snaps.length, 50);
  assert.equal(snaps[0].at, 10, '最旧的 10 轮被淘汰');
  assert.equal(snaps[snaps.length - 1].at, 59);
  assert.equal(d.last().at, 59);
  assert.equal(snaps[0].requestedModel, 'gpt-4o');
  d.clear();
  assert.equal(d.count(), 0);
  assert.equal(d.last(), null);
});

test('doctor: classifyModel 识别一致 / 版本别名 / 被替换 / 未知', () => {
  assert.equal(doctor.classifyModel('gpt-4o', 'gpt-4o'), 'match');
  assert.equal(doctor.classifyModel('gpt-4o', 'gpt-4o-2024-08-06'), 'alias');
  assert.equal(doctor.classifyModel('claude-sonnet-5-6', 'claude-sonnet-5-6@20260101'), 'alias');
  assert.equal(doctor.classifyModel('models/gemini-2.5-pro', 'gemini-2.5-pro'), 'alias');
  assert.equal(doctor.classifyModel('deepseek-chat', 'deepseek-ai/deepseek-chat'), 'alias');
  assert.equal(doctor.classifyModel('claude-sonnet-5-6-latest', 'claude-sonnet-5-6-20260101'), 'alias');
  assert.equal(doctor.classifyModel('gpt-4o', 'gpt-4o-mini'), 'swapped');
  assert.equal(doctor.classifyModel('claude-opus-5-6', 'gpt-4o'), 'swapped');
  assert.equal(doctor.classifyModel('gpt-4o', 'deepseek-chat'), 'swapped');
  assert.equal(doctor.classifyModel('gpt-4o', null), 'unknown');
  assert.equal(doctor.classifyModel('gpt-4o', ''), 'unknown');
  assert.equal(doctor.classifyModel('', 'gpt-4o'), 'unknown');
});

test('doctor: normalizeUsage 兼容 Anthropic / OpenAI Chat / Responses 三种 usage', () => {
  const a = doctor.normalizeUsage({ input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 50, output_tokens: 20 });
  assert.equal(a.inputTokens, 950, 'Anthropic input_tokens 不含缓存，需加上读写');
  assert.equal(a.cachedTokens, 800);
  assert.equal(a.cacheWriteTokens, 50);
  assert.equal(a.outputTokens, 20);

  const o = doctor.normalizeUsage({ prompt_tokens: 1000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 640 }, completion_tokens_details: { reasoning_tokens: 12 } });
  assert.equal(o.inputTokens, 1000);
  assert.equal(o.cachedTokens, 640);
  assert.equal(o.outputTokens, 30);
  assert.equal(o.thinkingFromUsage, 12);

  // DeepSeek 风格：prompt_cache_hit_tokens + reasoning_tokens
  const ds = doctor.normalizeUsage({ prompt_tokens: 500, completion_tokens: 10, prompt_cache_hit_tokens: 200, reasoning_tokens: 7 });
  assert.equal(ds.cachedTokens, 200);
  assert.equal(ds.thinkingFromUsage, 7);

  const r = doctor.normalizeUsage({ inputTokens: 300, outputTokens: 5, totalTokens: 305, cachedTokens: 100 });
  assert.equal(r.inputTokens, 300);
  assert.equal(r.cachedTokens, 100);
  assert.equal(r.thinkingFromUsage, null);

  // Anthropic 新版：思考量可能在 output_tokens_details.thinking_tokens（加密 / 省略思考文本的网关）
  const a2 = doctor.normalizeUsage({ input_tokens: 10, output_tokens: 5, output_tokens_details: { thinking_tokens: 77 } });
  assert.equal(a2.thinkingFromUsage, 77);
  const a3 = doctor.normalizeUsage({ input_tokens: 10, output_tokens: 5, completion_tokens_details: { reasoning_tokens: 33 } });
  assert.equal(a3.thinkingFromUsage, 33);
  const a4 = doctor.normalizeUsage({ input_tokens: 10, output_tokens: 5, thinking_tokens: 99, output_tokens_details: { thinking_tokens: 12 } });
  assert.equal(a4.thinkingFromUsage, 99, '顶层 thinking_tokens 优先');

  // Responses 归一化 usage 里的 reasoningTokens
  const r2 = doctor.normalizeUsage({ inputTokens: 300, outputTokens: 5, totalTokens: 305, cachedTokens: 100, reasoningTokens: 3 });
  assert.equal(r2.thinkingFromUsage, 3);

  assert.deepEqual(doctor.normalizeUsage(null), { inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, thinkingFromUsage: null });
});

test('doctor: normalizeSnapshot 计算缓存命中率与思考 tokens（usage 优先，缺失时按思考文本估算）', () => {
  const s1 = doctor.normalizeSnapshot({
    protocol: 'openai', requestedModel: 'gpt-4o', actualModel: 'gpt-4o-mini', reasoningEffort: 'high',
    usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 700 } },
    reasoningText: '这是一段思考内容，不应该盖过 usage 的统计'.repeat(5), latencyMs: 321.6
  }, {});
  assert.equal(s1.modelStatus, 'swapped');
  assert.equal(s1.cacheHitRate, 0.7);
  assert.equal(s1.thinkingSource, 'text', 'usage 未返回 reasoning_tokens 时按文本估算');
  assert.ok(s1.hasUsage);
  assert.equal(s1.latencyMs, 322);

  const s2 = doctor.normalizeSnapshot({
    requestedModel: 'gpt-4o', actualModel: 'gpt-4o', reasoningEffort: 'high',
    usage: { prompt_tokens: 1000, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 120 } },
    reasoningText: 'x'.repeat(200)
  }, {});
  assert.equal(s2.modelStatus, 'match');
  assert.equal(s2.thinkingSource, 'usage');
  assert.equal(s2.thinkingTokens, 120, '有 usage 时不用文本估算');
  assert.equal(s2.cacheHitRate, 0, '没有 cached_tokens 时命中率为 0');

  const s3 = doctor.normalizeSnapshot({
    requestedModel: 'gpt-4o', actualModel: null, reasoningEffort: 'high',
    usage: null, reasoningText: '先读文件再修改函数，然后运行测试验证结果。'.repeat(10)
  }, {});
  assert.equal(s3.modelStatus, 'unknown');
  assert.equal(s3.hasUsage, false);
  assert.equal(s3.thinkingSource, 'text');
  assert.ok(s3.thinkingTokens > 0);
  assert.equal(s3.cacheHitRate, 0);

  const s4 = doctor.normalizeSnapshot({ requestedModel: 'gpt-4o', usage: { prompt_tokens: 0 } }, {});
  assert.equal(s4.thinkingTokens, 0);
  assert.equal(s4.thinkingSource, 'none');
  assert.equal(s4.cacheHitRate, 0);
});

async function fakeRun(agent, chunks, opts) {
  const requests = [];
  (opts && opts.requests ? opts.requests : requests).push = requests.push.bind(requests);
  agent.client = {
    chat: {
      completions: {
        create: async (req) => {
          requests.push(req);
          return (async function* () {
            for (const c of chunks) yield c;
          })();
        }
      }
    }
  };
  await agent.run('hi');
  return requests;
}

test('doctor: Agent 在每次请求后记录快照（实际模型 / usage / 思考文本 / 延迟）', async () => {
  const agent = makeAgent({ model: 'gpt-4o', reasoningEffort: 'high' });
  await fakeRun(agent, [
    { model: 'gpt-4o-mini', choices: [{ delta: { reasoning_content: '我需要先看看代码库的结构，再决定怎么改动。'.repeat(4) } }] },
    { model: 'gpt-4o-mini', choices: [{ delta: { content: '完成' } }] },
    { model: 'gpt-4o-mini', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 40, total_tokens: 1040, prompt_tokens_details: { cached_tokens: 800 } } }
  ]);
  assert.equal(agent.diagnostics.count(), 1);
  const s = agent.diagnostics.last();
  assert.equal(s.protocol, 'openai');
  assert.equal(s.requestedModel, 'gpt-4o');
  assert.equal(s.actualModel, 'gpt-4o-mini');
  assert.equal(s.modelStatus, 'swapped');
  assert.equal(s.inputTokens, 1000);
  assert.equal(s.cachedTokens, 800);
  assert.equal(s.cacheHitRate, 0.8);
  assert.equal(s.outputTokens, 40);
  assert.equal(s.thinkingSource, 'text');
  assert.ok(s.thinkingTokens > 0);
  assert.equal(s.thinkingBudget, 10000, 'high 档预算来自 REASONING_META');
  assert.ok(typeof s.latencyMs === 'number' && s.latencyMs >= 0);

  // Anthropic 协议：thinking 块文本 + usage.thinking_tokens
  const ant = makeAgent({ type: 'anthropic', model: 'claude-sonnet-5-6', reasoningEffort: 'medium' });
  ant.client = {
    messages: {
      create: async () => ({
        model: 'claude-sonnet-5-6', stop_reason: 'end_turn',
        content: [{ type: 'thinking', thinking: '先分析需求' }, { type: 'text', text: '好了' }],
        usage: { input_tokens: 200, cache_read_input_tokens: 600, output_tokens: 30, thinking_tokens: 55 }
      })
    }
  };
  await ant.run('hi');
  const as = ant.diagnostics.last();
  assert.equal(as.protocol, 'anthropic');
  assert.equal(as.modelStatus, 'match');
  assert.equal(as.inputTokens, 800);
  assert.equal(as.cachedTokens, 600);
  assert.equal(as.cacheHitRate, 0.75);
  assert.equal(as.thinkingSource, 'usage');
  assert.equal(as.thinkingTokens, 55);
  assert.equal(as.thinkingBudget, 4096);
});

test('doctor: Anthropic 新版 usage 的 output_tokens_details.thinking_tokens 也能识别（思考文本被省略时不误报）', async () => {
  const ant = makeAgent({ type: 'anthropic', model: 'claude-sonnet-5-6', reasoningEffort: 'medium' });
  ant.client = {
    messages: {
      create: async () => ({
        model: 'claude-sonnet-5-6', stop_reason: 'end_turn',
        // 网关省略 / 加密思考文本：content 里没有 thinking 块
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 50, output_tokens: 10, output_tokens_details: { thinking_tokens: 88 } }
      })
    }
  };
  await ant.run('hi');
  await ant.run('再说一次');
  const s = ant.diagnostics.last();
  assert.equal(s.thinkingSource, 'usage');
  assert.equal(s.thinkingTokens, 88);
  const r = doctor.collectReport({ agent: ant, savedConfig: { apis: [{ name: 'a' }], lastApi: 'a', lastModel: 'claude-sonnet-5-6' } });
  assert.equal(r.thinking.noThinkingObserved, false, '有 usage 思考量时不应误报未观测到 thinking tokens');
  assert.ok(!r.warnings.some(w => w.includes('没有观测到任何 thinking tokens')));
  assert.equal(r.thinking.total, 176);
});

test('doctor: collectReport 汇总模型替换 / 思考掉档 / 缓存 / 压缩 / 首轮开销 / 工具档 / 就绪项', () => {
  const report = doctor.collectReport({ agent: makeAgent({ reasoningEffort: 'high', toolProfile: 'lazy' }), savedConfig: { apis: [{ name: 'a' }], lastApi: 'a', lastModel: 'gpt-4o' } });
  // 必有的分区
  for (const k of ['home', 'model', 'thinking', 'cache', 'compaction', 'firstTurn', 'toolkit', 'sandbox', 'mcp', 'browser', 'warnings', 'infos']) {
    assert.ok(k in report, k);
  }
  assert.ok(report.firstTurn.fixed.totalTokens > 0);
  assert.ok(report.firstTurn.fixed.toolsTokens > 0);
  assert.equal(report.firstTurn.fixed.toolCount, 10, 'lazy 档首轮 = Core-9 + search_tools');
  assert.equal(report.firstTurn.fixed.baseToolCount, 9);
  assert.equal(report.toolkit.profile, 'lazy');
  assert.equal(report.toolkit.searchTools, true);
  assert.equal(report.model.status, 'unknown');
  assert.ok(typeof report.sandbox.kind === 'string');
  assert.equal(typeof report.browser.available, 'boolean');
  assert.equal(typeof report.mcp.configured, 'number');
  assert.equal(report.snapshotLimit, 50);
});

test('doctor: 告警逻辑 —— 模型被换 / 思考量掉档 / 未观测到思考 / 旧数据目录', () => {
  // 模型被替换 + 思考掉档：前 3 轮有 reasoning_tokens，最近 3 轮全为 0
  const agent = makeAgent({ reasoningEffort: 'high' });
  const rec = (actual, thinking) => agent._recordTurnDiagnostics({ actualModel: actual, usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 500 }, completion_tokens_details: { reasoning_tokens: thinking } } });
  rec('gpt-4o', 100); rec('gpt-4o', 90); rec('gpt-4o', 80);
  rec('deepseek-chat', 0); rec('deepseek-chat', 0); rec('deepseek-chat', 0);
  const savedCfg = { apis: [{ name: 'a' }], lastApi: 'a', lastModel: 'gpt-4o' };
  let r = doctor.collectReport({ agent, savedConfig: savedCfg });
  assert.equal(r.model.status, 'swapped');
  assert.equal(r.model.swapped, true);
  assert.equal(r.model.swaps.length, 3);
  assert.deepEqual(r.model.actualModels, ['gpt-4o', 'deepseek-chat']);
  assert.equal(r.thinking.dropSuspected, true);
  assert.equal(r.thinking.turns, 6);
  assert.equal(r.thinking.last, 0);
  assert.equal(r.thinking.avg, 45);
  assert.equal(r.cache.avgHitRate, 0.5);
  assert.ok(r.warnings.some(w => w.includes('模型被替换') && w.includes('gpt-4o → deepseek-chat')));
  assert.ok(r.warnings.some(w => w.includes('思考量疑似掉档')));
  const text = doctor.formatReport(r, { color: false });
  for (const label of ['目录', '模型', '思考', '缓存', '压缩', '首轮', '工具', '沙箱', 'MCP', '浏览器']) assert.ok(text.includes(label), '报告缺少 ' + label);
  assert.ok(text.includes('gpt-4o → deepseek-chat'));
  assert.ok(text.includes('疑似掉档'));
  assert.ok(text.includes('平均命中 50%'));

  // 档位非 off 但完全没有思考统计
  const a2 = makeAgent({ reasoningEffort: 'medium' });
  a2._recordTurnDiagnostics({ actualModel: 'gpt-4o', usage: { prompt_tokens: 100, completion_tokens: 5 } });
  a2._recordTurnDiagnostics({ actualModel: 'gpt-4o', usage: { prompt_tokens: 100, completion_tokens: 5 } });
  r = doctor.collectReport({ agent: a2, savedConfig: savedCfg });
  assert.equal(r.thinking.noThinkingObserved, true);
  assert.equal(r.thinking.dropSuspected, false);
  assert.ok(r.warnings.some(w => w.includes('没有观测到任何 thinking tokens')));
  assert.equal(r.model.status, 'ok');

  // 压缩次数
  a2.compactionCount = 2; a2.partialCompactions = 1;
  r = doctor.collectReport({ agent: a2, savedConfig: savedCfg });
  assert.equal(r.compaction.count, 2);
  assert.equal(r.compaction.partial, 1);
  assert.equal(r.compaction.total, 3);
});

test('doctor: 旧数据目录兼容时给出迁移提示；无 Agent 也能生成报告', () => {
  const legacy = path.join(FAKE_HOME, '.api-usage-tracker');
  fs.mkdirSync(legacy, { recursive: true });
  const prevHome = process.env.APICODE_HOME;
  delete process.env.APICODE_HOME;
  try {
    const r = doctor.collectReport({ savedConfig: { lastModel: 'gpt-4o', apis: [{ name: 'a' }] } });
    assert.equal(r.home.source, 'legacy');
    assert.equal(r.home.isLegacy, true);
    assert.ok(r.home.display.endsWith('.api-usage-tracker'));
    assert.ok(r.infos.some(i => i.includes('migrate-home')));
    assert.equal(r.firstTurn.fixed, null);
    assert.equal(r.toolkit.profile, 'lazy');
    const text = doctor.formatReport(r, { color: false });
    assert.ok(text.includes('旧目录兼容'));
  } finally {
    fs.rmSync(legacy, { recursive: true, force: true });
    if (prevHome !== undefined) process.env.APICODE_HOME = prevHome;
  }
});

test('doctor: pingProbe 极短探活 —— 延迟、实际模型、别名 / 替换 / 失败 / 超时', async () => {
  const mk = (create, extra) => makeAgent(Object.assign({ toolProfile: 'core' }, extra || {}), (a) => {
    a.client = { chat: { completions: { create } } };
  });

  // 一致
  let calls = 0;
  let r = await doctor.pingProbe({ agent: mk(async (req) => {
    calls++;
    assert.equal(req.stream, false);
    assert.ok(req.max_tokens > 0 && req.max_tokens <= 16);
    return { model: 'gpt-4o', choices: [{ message: { content: ' pong ' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } };
  }) });
  assert.equal(r.ok, true);
  assert.equal(r.modelStatus, 'match');
  assert.equal(r.actualModel, 'gpt-4o');
  assert.equal(r.reply, 'pong');
  assert.equal(r.inputTokens, 5);
  assert.equal(r.outputTokens, 1);
  assert.ok(r.latencyMs >= 0 && calls === 1);
  assert.ok(doctor.formatPing(r, { color: false }).includes('探活成功'));

  // 别名
  r = await doctor.pingProbe({ agent: mk(async () => ({ model: 'gpt-4o-2024-08-06', choices: [{ message: { content: 'ok' } }] })) });
  assert.equal(r.modelStatus, 'alias');

  // 被替换
  r = await doctor.pingProbe({ agent: mk(async () => ({ model: 'deepseek-chat', choices: [{ message: { content: 'ok' } }] })) });
  assert.equal(r.ok, true);
  assert.equal(r.modelStatus, 'swapped');
  assert.ok(doctor.formatPing(r, { color: false }).includes('实际返回 deepseek-chat'));

  // max_tokens 不被支持 → 自动改用 max_completion_tokens 重试
  let n = 0;
  r = await doctor.pingProbe({ agent: mk(async (req) => {
    n++;
    if (req.max_tokens != null) throw new Error('Unsupported parameter: max_tokens');
    assert.ok(req.max_completion_tokens > 0);
    return { model: 'gpt-4o', choices: [{ message: { content: 'pong' } }] };
  }) });
  assert.equal(n, 2);
  assert.equal(r.ok, true);

  // 出错
  r = await doctor.pingProbe({ agent: mk(async () => { throw new Error('401 invalid api key'); }) });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('401 invalid api key'));
  assert.ok(doctor.formatPing(r, { color: false }).includes('探活失败'));

  // 超时
  r = await doctor.pingProbe({ agent: mk(() => new Promise(() => {})), timeoutMs: 30 });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes('超时'));
});

test('doctor: pingProbe 支持 Anthropic 协议', async () => {
  const agent = makeAgent({ type: 'anthropic', model: 'claude-sonnet-5-6', toolProfile: 'core' }, (a) => {
    a.client = { messages: { create: async (req) => {
      assert.equal(req.max_tokens, 16);
      return { model: 'claude-sonnet-5-6', content: [{ type: 'text', text: 'pong' }], usage: { input_tokens: 6, output_tokens: 2 } };
    } } };
  });
  const r = await doctor.pingProbe({ agent });
  assert.equal(r.ok, true);
  assert.equal(r.modelStatus, 'match');
  assert.equal(r.reply, 'pong');
  assert.equal(r.inputTokens, 6);
  assert.equal(r.outputTokens, 2);
});

test('doctor: pingProbe 支持 Responses 协议（仅 /v1/responses 的端点）', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true, status: 200,
      json: async () => ({
        model: 'gpt-5-2026-01-01', status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: ' pong ' }] }],
        usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } }
      })
    };
  };
  const agent = makeAgent({ protocol: 'responses', model: 'gpt-5', toolProfile: 'core', fetchImpl });
  const r = await doctor.pingProbe({ agent });
  assert.equal(r.ok, true);
  assert.equal(r.actualModel, 'gpt-5-2026-01-01');
  assert.equal(r.modelStatus, 'alias');
  assert.equal(r.reply, 'pong');
  assert.equal(r.inputTokens, 9);
  assert.equal(r.outputTokens, 1);
  assert.ok(calls.length === 1, '应只发一次请求');
  assert.ok(calls[0].url.endsWith('/v1/responses'), calls[0].url);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.stream, false);
  assert.equal(body.max_output_tokens, 16);
  assert.equal(body.model, 'gpt-5');
  assert.ok(!body.tools, '探活不应带工具');
  assert.ok(body.input && body.input[0] && body.input[0].role === 'user');

  // 探活失败：HTTP 错误原样返回
  const badAgent = makeAgent({ protocol: 'responses', model: 'gpt-5', toolProfile: 'core', fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'server exploded' }) });
  const bad = await doctor.pingProbe({ agent: badAgent });
  assert.equal(bad.ok, false);
  assert.ok(bad.error.includes('HTTP 500') && bad.error.includes('server exploded'));
  assert.equal(bad.requestedModel, 'gpt-5');
  assert.equal(bad.actualModel, null);
});

test('doctor: 命令行 apicode doctor --json 与 migrate-home --json', async () => {
  const extras = require('../src/cli-extras');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-home2-'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    apis: [{ name: 'demo', type: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-key-123456', selectedModel: 'gpt-4o' }],
    lastApi: 'demo', lastModel: 'gpt-4o'
  }));
  const prevHome = process.env.APICODE_HOME;
  process.env.APICODE_HOME = home;
  const logs = [];
  const origLog = console.log, origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const code = await extras.run(['doctor', '--json', '--cwd', home]);
    assert.equal(code, 0);
    const report = JSON.parse(logs.join('\n'));
    assert.equal(report.home.source, 'env');
    assert.equal(report.model.requested, 'gpt-4o');
    assert.equal(report.toolkit.profile, 'lazy');
    assert.ok(report.firstTurn.fixed.totalTokens > 0);
    assert.equal(report.browser && typeof report.browser.available, 'boolean');

    // 非 JSON 文本输出
    logs.length = 0;
    const code2 = await extras.run(['doctor', '--cwd', home]);
    assert.equal(code2, 0);
    const text = logs.join('\n');
    assert.ok(text.includes('APICODE 诊断报告') && text.includes('首轮') && text.includes('浏览器'));
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (prevHome === undefined) delete process.env.APICODE_HOME; else process.env.APICODE_HOME = prevHome;
  }

  // migrate-home：用独立 fake HOME 走一遍迁移
  const fakeHome2 = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-mig-'));
  const oldHome = process.env.USERPROFILE, oldHome2 = process.env.HOME;
  delete process.env.APICODE_HOME;
  process.env.USERPROFILE = fakeHome2; process.env.HOME = fakeHome2;
  const legacy = path.join(fakeHome2, '.api-usage-tracker');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '{"apis":[]}');
  logs.length = 0;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const dry = await extras.run(['migrate-home', '--dry-run', '--json']);
    assert.equal(dry, 0);
    const j1 = JSON.parse(logs.join('\n'));
    assert.equal(j1.status, 'dry-run');
    assert.equal(j1.files, 1);
    assert.ok(fs.existsSync(legacy), 'dry-run 不改动旧目录');

    logs.length = 0;
    const done = await extras.run(['migrate-home', '--json']);
    assert.equal(done, 0);
    const j2 = JSON.parse(logs.join('\n'));
    assert.equal(j2.status, 'migrated');
    assert.ok(j2.backup.endsWith('.migrated-') || j2.backup.includes('.migrated-'));
    assert.ok(fs.existsSync(path.join(fakeHome2, '.apicode', 'config.json')));
    assert.ok(!fs.existsSync(legacy));

    logs.length = 0;
    const again = await extras.run(['migrate-home']);
    assert.equal(again, 0);
    assert.ok(logs.join('\n').includes('无需迁移'));
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.env.USERPROFILE = oldHome; process.env.HOME = oldHome2;
  }
});

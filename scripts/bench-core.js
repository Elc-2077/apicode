#!/usr/bin/env node
/**
 * 核心基准（离线，不联网）：
 *   1. edit_file 编辑精准度：跑 benchmarks/edit-cases.json 里的真实开源风格编辑题库，
 *      统计精确 / 空白模糊 / CRLF / 边界 / 歧义 / 全部替换等分类的通过率；
 *      同时跑一个「朴素精确匹配」基线（仅字符串 replace，不做空白模糊 / CRLF 兼容 / 边界校验）做真实对比，
 *      并测量本地编辑耗时（ms/次）；
 *   2. 首轮固定输入 Token：分别构建 lazy（默认）/ core / full 三个工具档的 system prompt + 工具 schema，
 *      用真实 BPE 分词器计数，并按内置价格表估算每 1000 次首轮调用的输入费用与本地构建耗时；
 *   3. Prompt 缓存命中率代理指标：模拟多轮工具对话，检查每轮请求的
 *      system + tools 前缀是否逐字节稳定（Anthropic 缓存断点覆盖、OpenAI prompt_cache_key 是否稳定）。
 *
 * 用法：
 *   node scripts/bench-core.js            # 文本报告
 *   node scripts/bench-core.js --json     # JSON 输出（供 CI 消费）
 *   node scripts/bench-core.js --strict   # 有任何用例失败时退出码 1
 */

const fs = require('fs');
const path = require('path');
const { applyEdit } = require('../src/edit-match');
const { applyAnthropicCache, toOpenAITools, toOpenAITool, buildSystemPrompt } = require('../src/agent-prompt');
const { promptCacheKey, applyOpenAIPromptCache } = require('../src/model-router');
const { TOOL_SCHEMAS } = require('../src/agent-tools');
const { resolveToolProfile, LAZY_TOOLS, CORE_TOOLS, SEARCH_TOOLS_TOOL } = require('../src/tool-profile');
const { countTokens, isExact } = require('../src/tokenizer');
const { estimateCost } = require('../src/cost');

function round(n, d) {
  const p = Math.pow(10, d == null ? 2 : d);
  return Math.round(Number(n) * p) / p;
}

/**
 * 朴素精确匹配基线：只做 content.replace(old, new)，不处理缩进 / 空白模糊 / CRLF / 词边界。
 * 用来对照 apicode 的 edit_file 命中率（同一套题库、同一套期望）。
 */
function naiveExactEdit(content, oldStr, newStr, opts = {}) {
  const c = String(content == null ? '' : content);
  const s = String(oldStr == null ? '' : oldStr);
  const n = String(newStr == null ? '' : newStr);
  if (!s) return { ok: false, reason: 'empty-old', count: 0 };
  const count = c.split(s).length - 1;
  if (count === 0) return { ok: false, reason: 'not-found', count: 0 };
  if (count > 1 && !opts.replaceAll) return { ok: false, reason: 'ambiguous', count };
  return { ok: true, content: opts.replaceAll ? c.split(s).join(n) : c.replace(s, () => n), count };
}

function okByExpectation(r, exp, checkStrategy) {
  if (exp.ok) {
    if (r.ok !== true) return false;
    if (checkStrategy && exp.strategy && r.strategy !== exp.strategy) return false;
    if (typeof exp.content === 'string' && r.content !== exp.content) return false;
    return true;
  }
  return r.ok === false && (!exp.reason || r.reason === exp.reason) && (exp.count === undefined || r.count === exp.count);
}

function runEditBench() {
  const file = path.join(__dirname, '..', 'benchmarks', 'edit-cases.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cases = Array.isArray(data.cases) ? data.cases : [];
  const byCategory = {};
  const failures = [];
  const naiveFailures = [];
  let passed = 0;
  let naivePassed = 0;
  for (const c of cases) {
    const r = applyEdit(c.content, c.old_string, c.new_string, c.options || {});
    const exp = c.expect || {};
    const ok = okByExpectation(r, exp, true);
    const cat = c.category || 'other';
    byCategory[cat] = byCategory[cat] || { total: 0, passed: 0 };
    byCategory[cat].total++;
    if (ok) { passed++; byCategory[cat].passed++; } else failures.push({ id: c.id, category: cat, detail: exp.ok ? 'mismatch' : 'unexpected success' });

    const n = naiveExactEdit(c.content, c.old_string, c.new_string, c.options || {});
    if (okByExpectation(n, exp, false)) naivePassed++;
    else naiveFailures.push({ id: c.id, category: cat, detail: n.ok ? 'naive succeeded but content/strategy wrong or should fail' : 'naive failed: ' + n.reason });
  }
  // 本地编辑耗时：全题库重复跑 rounds 轮取平均（含精确 + 模糊 + 正则搜索）
  const rounds = 200;
  for (let i = 0; i < 3; i++) for (const c of cases) applyEdit(c.content, c.old_string, c.new_string, c.options || {});
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < rounds; i++) for (const c of cases) applyEdit(c.content, c.old_string, c.new_string, c.options || {});
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const msPerEdit = cases.length ? elapsedMs / (rounds * cases.length) : 0;
  // 朴素基线耗时对照
  const t1 = process.hrtime.bigint();
  for (let i = 0; i < rounds; i++) for (const c of cases) naiveExactEdit(c.content, c.old_string, c.new_string, c.options || {});
  const naiveMsPerEdit = cases.length ? Number(process.hrtime.bigint() - t1) / 1e6 / (rounds * cases.length) : 0;

  return {
    total: cases.length, passed, accuracy: cases.length ? passed / cases.length : 1, byCategory, failures,
    naive: { total: cases.length, passed: naivePassed, accuracy: cases.length ? naivePassed / cases.length : 1, failures: naiveFailures },
    timing: { rounds, msPerEdit: round(msPerEdit, 4), naiveMsPerEdit: round(naiveMsPerEdit, 4) }
  };
}

/**
 * 首轮固定输入 Token 对比：lazy（默认）/ core / full 三个工具档。
 * 用与上线一致的方式构建 system prompt（buildSystemPrompt）和 OpenAI 工具 schema（toOpenAITool），
 * 不含技能索引 / AGENTS.md / 记忆（这些取决于用户本机，另算）。
 */
function runFirstTurnBench() {
  const model = 'gpt-4o';
  const profiles = ['lazy', 'core', 'full'];
  const rows = {};
  for (const profile of profiles) {
    const tools = TOOL_SCHEMAS.filter(t => {
      if (t.name === SEARCH_TOOLS_TOOL) return profile === 'lazy';
      if (profile === 'full') return true;
      if (profile === 'lazy') return LAZY_TOOLS.includes(t.name);
      return CORE_TOOLS.includes(t.name);
    });
    const names = tools.map(t => t.name);
    const build = () => {
      const system = buildSystemPrompt(model, [], 'code', { mode: 'default', agentsMd: null, memory: null, tools: names, lazyTools: profile === 'lazy' });
      const toolsJson = JSON.stringify(tools.map(toOpenAITool));
      return { system, toolsJson };
    };
    const { system, toolsJson } = build();
    const systemTokens = countTokens(system, model);
    const toolsTokens = countTokens(toolsJson, model);
    const totalTokens = systemTokens + toolsTokens;
    // 本地构建耗时（中位数，30 次）
    const times = [];
    for (let i = 0; i < 30; i++) {
      const t0 = process.hrtime.bigint();
      build();
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    times.sort((a, b) => a - b);
    const buildMs = times[Math.floor(times.length / 2)];
    const gpt = estimateCost('gpt-4o', { inputTokens: totalTokens, outputTokens: 0 });
    const sonnet = estimateCost('claude-sonnet-5-6', { inputTokens: totalTokens, outputTokens: 0 });
    rows[profile] = {
      toolCount: tools.length,
      systemTokens, toolsTokens, totalTokens,
      tokenizer: isExact(model) ? 'bpe' : 'estimate',
      buildMs: round(buildMs, 3),
      // 单次首轮调用输入费用（美元）与每 1000 次累计（美元）
      costPerCallUSD: { 'gpt-4o': gpt.usd, 'claude-sonnet': sonnet.usd },
      costPer1kCallsUSD: { 'gpt-4o': round(gpt.usd * 1000, 2), 'claude-sonnet': round(sonnet.usd * 1000, 2) },
      inputPerMTokUSD: { 'gpt-4o': gpt.price.input, 'claude-sonnet': sonnet.price.input }
    };
  }
  const full = rows.full.totalTokens || 1;
  return { model, skills: 0, rows, lazySavingVsFull: round(1 - rows.lazy.totalTokens / full, 4) };
}

/** 模拟多轮对话，衡量「可缓存前缀」的稳定性 */
function runCacheBench() {
  const profile = resolveToolProfile({});
  const builtin = TOOL_SCHEMAS.filter(t => !profile || profile.has(t.name));
  const toolsOpenAI = toOpenAITools([]).filter(t => !profile || profile.has(t.function.name));
  const toolsAnthropic = builtin.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const system = '你是一个专业的编码助手。' + 'x'.repeat(2000);
  const turns = 6;

  // Anthropic：每轮最后一条消息追加用户输入，检查 system / tools 前缀稳定且带 cache_control
  const messages = [];
  const keys = new Set();
  let cacheBreakpointsOk = 0;
  let anthropicStable = 0;
  let firstPrefix = null;
  for (let t = 0; t < turns; t++) {
    messages.push({ role: 'user', content: `第 ${t + 1} 轮问题` });
    const cached = applyAnthropicCache(system, toolsAnthropic, messages);
    const prefix = JSON.stringify({ system: cached.system, tools: cached.tools });
    if (firstPrefix === null) firstPrefix = prefix;
    if (prefix === firstPrefix) anthropicStable++;
    const sysOk = Array.isArray(cached.system) && cached.system[0] && cached.system[0].cache_control;
    const toolOk = cached.tools[cached.tools.length - 1] && cached.tools[cached.tools.length - 1].cache_control;
    const lastMsg = cached.messages[cached.messages.length - 1];
    const msgOk = lastMsg && Array.isArray(lastMsg.content) && lastMsg.content[lastMsg.content.length - 1] && lastMsg.content[lastMsg.content.length - 1].cache_control;
    if (sysOk && toolOk && msgOk) cacheBreakpointsOk++;
    // 模拟下一轮助手回复进入历史
    messages.push({ role: 'assistant', content: `第 ${t + 1} 轮回答` });
    // 清洗掉本轮临时加的 cache_control（真实请求不会回写）
  }

  // OpenAI：prompt_cache_key 跨轮稳定，且 system 始终在首位
  let openaiStable = 0;
  let firstKey = null;
  for (let t = 0; t < turns; t++) {
    const req = { model: 'gpt-4o', messages: [{ role: 'user', content: 'q' }, { role: 'system', content: system }], tools: toolsOpenAI };
    applyOpenAIPromptCache(req, { baseUrl: 'https://api.openai.com/v1', systemPrompt: system, rootDir: '/repo' });
    if (firstKey === null) firstKey = req.prompt_cache_key;
    if (req.prompt_cache_key === firstKey && req.messages[0].role === 'system') openaiStable++;
    assertKeyDerivedFrom(req.prompt_cache_key, system, toolsOpenAI);
    keys.add(req.prompt_cache_key);
  }

  return {
    turns,
    toolCount: builtin.length,
    anthropicPrefixStableRate: anthropicStable / turns,
    anthropicCacheBreakpointCoverage: cacheBreakpointsOk / turns,
    openaiCacheKeyStableRate: openaiStable / turns,
    openaiUniqueKeys: keys.size
  };
}

function assertKeyDerivedFrom(key, system, tools) {
  const expect = promptCacheKey({ systemPrompt: system, tools, rootDir: '/repo' });
  if (key !== expect) throw new Error('prompt_cache_key 推导不一致');
}

function fmtNum(n) { return Number(n || 0).toLocaleString('en-US'); }

function main() {
  const args = process.argv.slice(2);
  const edit = runEditBench();
  const firstTurn = runFirstTurnBench();
  const cache = runCacheBench();
  const report = { edit, firstTurn, cache };
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\n📝 edit_file 编辑精准度：${edit.passed}/${edit.total}（${(edit.accuracy * 100).toFixed(1)}%）`);
    for (const [cat, v] of Object.entries(edit.byCategory)) {
      console.log(`   ${cat.padEnd(12)} ${v.passed}/${v.total}`);
    }
    if (edit.failures.length) {
      console.log('   失败用例：');
      for (const f of edit.failures) console.log(`     ✗ ${f.id} [${f.category}] ${f.detail}`);
    }
    console.log(`   朴素精确匹配基线（仅字符串 replace，无空白模糊 / CRLF 兼容 / 词边界校验）：${edit.naive.passed}/${edit.naive.total}（${(edit.naive.accuracy * 100).toFixed(1)}%）`);
    console.log(`   本地耗时：apicode ${(edit.timing.msPerEdit * 1000).toFixed(1)} µs/次 · 朴素基线 ${(edit.timing.naiveMsPerEdit * 1000).toFixed(1)} µs/次（全题库 × ${edit.timing.rounds} 轮平均）`);

    const ft = firstTurn.rows;
    console.log(`\n🪙 首轮固定输入 Token（${firstTurn.model} ${ft.lazy.tokenizer === 'bpe' ? 'BPE 精确计数' : '估算'}；不含技能索引 / AGENTS.md / 记忆）：`);
    for (const prof of ['lazy', 'core', 'full']) {
      const r = ft[prof];
      console.log(`   ${prof.padEnd(5)} ${String(r.toolCount).padStart(2)} 个工具  system ${fmtNum(r.systemTokens)} + tools ${fmtNum(r.toolsTokens)} = ${fmtNum(r.totalTokens)} tokens  构建 ${r.buildMs} ms  每 1000 次首轮 $${r.costPer1kCallsUSD['gpt-4o']}（gpt-4o @ $${r.inputPerMTokUSD['gpt-4o']}/MTok）/ $${r.costPer1kCallsUSD['claude-sonnet']}（Claude Sonnet @ $${r.inputPerMTokUSD['claude-sonnet']}/MTok）`);
    }
    console.log(`   默认 lazy 档相对 full 档首轮固定开销节省：${(firstTurn.lazySavingVsFull * 100).toFixed(1)}%（${fmtNum(ft.full.totalTokens - ft.lazy.totalTokens)} tokens/次）`);

    console.log(`\n⚡ Prompt 缓存（${cache.turns} 轮，默认 lazy 档 ${cache.toolCount} 个基础工具）：`);
    console.log(`   Anthropic 前缀稳定率       ${(cache.anthropicPrefixStableRate * 100).toFixed(0)}%`);
    console.log(`   Anthropic 缓存断点覆盖率   ${(cache.anthropicCacheBreakpointCoverage * 100).toFixed(0)}%`);
    console.log(`   OpenAI prompt_cache_key 稳定率 ${(cache.openaiCacheKeyStableRate * 100).toFixed(0)}%`);
  }
  if (args.includes('--strict') && edit.passed !== edit.total) process.exit(1);
}

main();

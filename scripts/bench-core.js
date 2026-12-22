#!/usr/bin/env node
/**
 * 核心成功率基准（离线，不联网）：
 *   1. edit_file 编辑精准度：跑 benchmarks/edit-cases.json 里的真实开源风格编辑题库，
 *      统计精确 / 空白模糊 / CRLF / 边界 / 歧义 / 全部替换等分类的通过率；
 *   2. Prompt 缓存命中率代理指标：模拟多轮工具对话，检查每轮请求的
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
const { applyAnthropicCache, toOpenAITools } = require('../src/agent-prompt');
const { promptCacheKey, applyOpenAIPromptCache } = require('../src/model-router');
const { TOOL_SCHEMAS } = require('../src/agent-tools');
const { resolveToolProfile } = require('../src/tool-profile');

function runEditBench() {
  const file = path.join(__dirname, '..', 'benchmarks', 'edit-cases.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cases = Array.isArray(data.cases) ? data.cases : [];
  const byCategory = {};
  const failures = [];
  let passed = 0;
  for (const c of cases) {
    const r = applyEdit(c.content, c.old_string, c.new_string, c.options || {});
    const exp = c.expect || {};
    let ok = true;
    let detail = '';
    if (exp.ok) {
      ok = r.ok === true;
      if (ok && exp.strategy && r.strategy !== exp.strategy) { ok = false; detail = `strategy ${r.strategy} != ${exp.strategy}`; }
      if (ok && typeof exp.content === 'string' && r.content !== exp.content) { ok = false; detail = 'content mismatch'; }
    } else {
      ok = r.ok === false && (!exp.reason || r.reason === exp.reason) && (exp.count === undefined || r.count === exp.count);
      if (!ok) detail = `expected failure ${exp.reason || ''}, got ${r.ok ? 'ok/' + r.strategy : r.reason}`;
    }
    const cat = c.category || 'other';
    byCategory[cat] = byCategory[cat] || { total: 0, passed: 0 };
    byCategory[cat].total++;
    if (ok) { passed++; byCategory[cat].passed++; } else failures.push({ id: c.id, category: cat, detail: detail || (exp.ok ? 'mismatch' : 'unexpected success') });
  }
  return { total: cases.length, passed, accuracy: cases.length ? passed / cases.length : 1, byCategory, failures };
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

function main() {
  const args = process.argv.slice(2);
  const edit = runEditBench();
  const cache = runCacheBench();
  const report = { edit, cache };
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
    console.log(`\n⚡ Prompt 缓存（${cache.turns} 轮，${cache.toolCount} 个核心工具）：`);
    console.log(`   Anthropic 前缀稳定率       ${(cache.anthropicPrefixStableRate * 100).toFixed(0)}%`);
    console.log(`   Anthropic 缓存断点覆盖率   ${(cache.anthropicCacheBreakpointCoverage * 100).toFixed(0)}%`);
    console.log(`   OpenAI prompt_cache_key 稳定率 ${(cache.openaiCacheKeyStableRate * 100).toFixed(0)}%`);
  }
  if (args.includes('--strict') && edit.passed !== edit.total) process.exit(1);
}

main();

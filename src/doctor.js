// @ts-check
/**
 * 透明诊断（apicode doctor / 会话内 /doctor）：
 *   1. 在 Agent 里记录最近 50 次模型请求的快照（src/agent.js 的 _recordTurnDiagnostics → 本模块 createDiagnostics）：
 *      - 请求的模型 vs 响应返回的实际模型（抓中转站偷换模型）
 *      - 当前思考档位与每轮 thinking tokens（思考量有没有掉）
 *      - 缓存命中率（cached / 输入 tokens）
 *      - 首轮固定 token 开销（system + tools）
 *      - 已压缩次数
 *   2. 就绪检查：沙箱 / MCP / 浏览器 / 工具档位 / 配置目录（含旧目录提示）。
 *   3. pingProbe：一次极短的探活请求，测首包延迟并核对实际返回的模型。
 *
 * 不依赖任何外部网络（--ping 除外），可以在 CLI 与交互会话里共用。
 */

const MAX_SNAPSHOTS = 50;

/* ───────────────────────── 快照记录 ───────────────────────── */

/** 估算一段文本的 token 数（优先真实 BPE，失败回退字符估算） */
function estimateTextTokens(text, model) {
  const s = String(text == null ? '' : text);
  if (!s) return 0;
  try { return require('./tokenizer').countTokens(s, model); } catch (e) { return Math.ceil(s.length / 4); }
}

/**
 * 判定响应实际模型与请求模型的关系：
 *   match  = 完全一致
 *   alias  = 同一模型的版本 / 日期快照别名（如 gpt-4o → gpt-4o-2024-08-06、claude-x-latest → claude-x-20260101，
 *            或带供应商前缀 / models/ 前缀）；注意 gpt-4o → gpt-4o-mini 是不同模型，算 swapped
 *   swapped= 不是同一个模型（疑似被中转站替换）
 *   unknown= 响应没带模型字段（部分网关不返回，无法判断）
 */
function classifyModel(requested, actual) {
  const req = String(requested == null ? '' : requested).trim();
  const act = String(actual == null ? '' : actual).trim();
  if (!act) return 'unknown';
  if (!req) return 'unknown';
  if (req === act) return 'match';
  const norm = (s) => s.toLowerCase().replace(/^models\//, '').replace(/^[a-z0-9_-]+\//, '').replace(/-latest$/, '');
  const r = norm(req);
  const a = norm(act);
  if (r === a) return 'alias';
  // 只有「日期 / 版本号」后缀（数字开头）才算同一模型的别名；-mini / -turbo / -pro 等是不同型号
  const aliasOf = (base, full) => {
    if (!full.startsWith(base)) return false;
    const sep = full.charAt(base.length);
    if (sep !== '-' && sep !== '@' && sep !== ':') return false;
    return /^\d/.test(full.slice(base.length + 1));
  };
  if (aliasOf(r, a) || aliasOf(a, r)) return 'alias';
  return 'swapped';
}

/** 从 usage（OpenAI / Anthropic / Responses 任一风格）里抽取统一的 token 统计 */
function normalizeUsage(usage) {
  const u = usage && typeof usage === 'object' ? usage : null;
  if (!u) return { inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0, thinkingFromUsage: null };
  // Anthropic：input_tokens 不含缓存读写
  if (u.input_tokens != null || u.cache_read_input_tokens != null || u.cache_creation_input_tokens != null) {
    const cached = Number(u.cache_read_input_tokens) || 0;
    const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
    const input = (Number(u.input_tokens) || 0) + cached + cacheWrite;
    // 思考量：新版 Anthropic 可能放在 output_tokens_details.thinking_tokens（加密 / 省略思考文本时文本为空，只能靠 usage）
    const det = u.output_tokens_details || u.completion_tokens_details || {};
    let th = null;
    for (const v of [u.thinking_tokens, u.reasoning_tokens, det.thinking_tokens, det.reasoning_tokens]) {
      if (v != null && Number.isFinite(Number(v))) { th = Number(v); break; }
    }
    return { inputTokens: input, cachedTokens: cached, cacheWriteTokens: cacheWrite, outputTokens: Number(u.output_tokens) || 0, thinkingFromUsage: th };
  }
  // Responses API 归一化后的形态 { inputTokens, outputTokens, totalTokens, cachedTokens[, reasoningTokens] }
  if (u.inputTokens != null && u.prompt_tokens == null) {
    const det = u.output_tokens_details || u.completion_tokens_details || {};
    let th = null;
    for (const v of [det.reasoning_tokens, det.thinking_tokens, u.reasoningTokens, u.thinking_tokens]) {
      if (v != null && Number.isFinite(Number(v))) { th = Number(v); break; }
    }
    return { inputTokens: Number(u.inputTokens) || 0, cachedTokens: Number(u.cachedTokens) || 0, cacheWriteTokens: 0, outputTokens: Number(u.outputTokens) || 0, thinkingFromUsage: th };
  }
  // OpenAI Chat Completions：prompt_tokens 已包含 cached_tokens
  const ptd = u.prompt_tokens_details || {};
  const ctd = u.completion_tokens_details || u.output_tokens_details || {};
  const cached = ptd.cached_tokens != null ? Number(ptd.cached_tokens) : (u.prompt_cache_hit_tokens != null ? Number(u.prompt_cache_hit_tokens) : (u.cached_tokens != null ? Number(u.cached_tokens) : 0));
  let th = null;
  if (ctd.reasoning_tokens != null) th = Number(ctd.reasoning_tokens);
  else if (ctd.thinking_tokens != null) th = Number(ctd.thinking_tokens);
  else if (u.reasoning_tokens != null) th = Number(u.reasoning_tokens);
  else if (u.thinking_tokens != null) th = Number(u.thinking_tokens);
  return {
    inputTokens: Number(u.prompt_tokens != null ? u.prompt_tokens : u.input_tokens) || 0,
    cachedTokens: Number(cached) || 0,
    cacheWriteTokens: Number(ptd.cache_creation_tokens || u.prompt_cache_miss_tokens || 0) || 0,
    outputTokens: Number(u.completion_tokens != null ? u.completion_tokens : u.output_tokens) || 0,
    thinkingFromUsage: Number.isFinite(th) ? th : null
  };
}

/** 把一次请求的原始信息归一化成快照 */
function normalizeSnapshot(entry, defaults) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const d = defaults || {};
  const requestedModel = String(e.requestedModel != null ? e.requestedModel : (d.requestedModel || ''));
  const actualModel = e.actualModel == null ? null : String(e.actualModel);
  const u = normalizeUsage(e.usage);
  const effort = String(e.reasoningEffort != null ? e.reasoningEffort : (d.reasoningEffort || 'off'));
  const reasoningText = e.reasoningText == null ? '' : String(e.reasoningText);
  let thinkingTokens = u.thinkingFromUsage;
  let thinkingSource = thinkingTokens != null ? 'usage' : 'none';
  if (thinkingTokens == null && reasoningText.trim()) {
    thinkingTokens = estimateTextTokens(reasoningText, requestedModel);
    thinkingSource = 'text';
  }
  if (thinkingTokens == null) thinkingTokens = 0;
  const hasUsage = !!(e.usage && typeof e.usage === 'object');
  return {
    at: e.at || Date.now(),
    protocol: e.protocol || d.protocol || '',
    provider: e.provider || d.provider || '',
    requestedModel,
    actualModel,
    modelStatus: classifyModel(requestedModel, actualModel),
    reasoningEffort: effort,
    thinkingBudget: Number(e.thinkingBudget) > 0 ? Number(e.thinkingBudget) : 0,
    thinkingTokens,
    thinkingSource,
    inputTokens: u.inputTokens,
    cachedTokens: u.cachedTokens,
    cacheWriteTokens: u.cacheWriteTokens,
    outputTokens: u.outputTokens,
    cacheHitRate: u.inputTokens > 0 ? Math.min(1, u.cachedTokens / u.inputTokens) : 0,
    hasUsage,
    latencyMs: Number(e.latencyMs) > 0 ? Math.round(Number(e.latencyMs)) : null
  };
}

/**
 * 诊断记录器（挂在 Agent.diagnostics 上）：只保留最近 limit 条（默认 50）。
 * @param {{ limit?: number, defaults?: { requestedModel?: string, reasoningEffort?: string, provider?: string, protocol?: string } }} [opts]
 */
function createDiagnostics(opts = {}) {
  const limit = Number(opts.limit) > 0 ? Math.floor(Number(opts.limit)) : MAX_SNAPSHOTS;
  const defaults = opts.defaults || {};
  /** @type {any[]} */
  const snaps = [];
  return {
    limit,
    /** @param {any} entry */
    record(entry) {
      const snap = normalizeSnapshot(entry, defaults);
      snaps.push(snap);
      if (snaps.length > limit) snaps.splice(0, snaps.length - limit);
      return snap;
    },
    snapshots() { return snaps.slice(); },
    last() { return snaps.length ? snaps[snaps.length - 1] : null; },
    clear() { snaps.length = 0; },
    count() { return snaps.length; }
  };
}

/* ───────────────────────── 就绪检查 ───────────────────────── */

function safeRequire(name) { try { return require(name); } catch (e) { return null; } }

function readSavedConfig() {
  try { return require('./config').loadConfig() || {}; } catch (e) { return {}; }
}

function compactNumber(n) {
  const v = Number(n) || 0;
  if (v >= 1000000) return (v / 1000000).toFixed(2) + 'M';
  if (v >= 10000) return (v / 1000).toFixed(1) + 'K';
  return String(Math.round(v));
}

function pct(x) {
  if (!Number.isFinite(x)) return '-';
  return Math.round(x * 100) + '%';
}

/** 估算首轮固定开销：system 提示 + 工具 schema 的 token 数（固定不变的部分） */
function estimateFixedOverhead(agent) {
  if (!agent) return null;
  const model = agent.model;
  const systemText = String(agent.systemPrompt || '');
  let tools = [];
  try { tools = typeof agent._activeToolSchemas === 'function' ? agent._activeToolSchemas() : []; } catch (e) { tools = []; }
  const toolJson = JSON.stringify(tools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })));
  const systemTokens = estimateTextTokens(systemText, model);
  const toolsTokens = estimateTextTokens(toolJson, model);
  const baseTools = tools.filter(t => t && t.name !== 'search_tools').length;
  return {
    systemTokens,
    toolsTokens,
    totalTokens: systemTokens + toolsTokens,
    toolCount: tools.length,
    baseToolCount: baseTools,
    exact: (() => { try { return require('./tokenizer').isExact(model); } catch (e) { return false; } })()
  };
}

/**
 * 汇总诊断报告（纯本地，不联网）。
 * @param {{ agent?: any, engine?: any, config?: any, rootDir?: string, savedConfig?: any, includeProbe?: boolean }} [opts]
 */
function collectReport(opts = {}) {
  const paths = require('./paths');
  const pkg = safeRequire('../package.json') || {};
  const agent = opts.agent || (opts.engine && opts.engine.agent) || null;
  const saved = opts.savedConfig || opts.config || readSavedConfig();
  const rootDir = opts.rootDir || (agent && agent.rootDir) || process.cwd();
  const warnings = [];
  const infos = [];

  /* 1) 数据目录与配置 */
  const dirSource = paths.source();
  const configFile = paths.configFile();
  let configExists = false;
  try { configExists = require('fs').existsSync(configFile); } catch (e) { /* ignore */ }
  const home = {
    dir: paths.dataDir(),
    display: paths.displayDir(),
    source: dirSource,
    isLegacy: dirSource === 'legacy',
    configFile,
    configExists,
    apis: Array.isArray(saved.apis) ? saved.apis.length : 0,
    lastApi: saved.lastApi || '',
    lastModel: saved.lastModel || ''
  };
  if (dirSource === 'legacy') infos.push('仍在使用旧数据目录 ~/.api-usage-tracker（兼容模式）；可运行 apicode migrate-home 迁移到 ~/.apicode');
  if (!configExists || !home.apis) warnings.push('还没有保存的 API 配置：首次运行 apicode 按提示配置，或检查 ' + home.display + '/config.json');

  /* 2) 模型与快照 */
  const snaps = agent && agent.diagnostics && typeof agent.diagnostics.snapshots === 'function' ? agent.diagnostics.snapshots() : [];
  const snapshotLimit = agent && agent.diagnostics ? agent.diagnostics.limit : MAX_SNAPSHOTS;
  const requestedModel = (agent && agent.model) || saved.lastModel || '';
  const provider = (agent && agent.providerType) || (saved.lastApi && Array.isArray(saved.apis) ? ((saved.apis.find(a => a.name === saved.lastApi) || {}).type || '') : '') || '';
  const protocol = agent ? (agent.type === 'anthropic' ? 'anthropic' : (agent.protocol === 'responses' ? 'responses' : 'openai')) : '';
  const actualModels = Array.from(new Set(snaps.map(s => s.actualModel).filter(Boolean)));
  const swaps = [];
  const aliases = [];
  for (const s of snaps) {
    if (s.modelStatus === 'swapped') swaps.push({ at: s.at, requested: s.requestedModel, actual: s.actualModel });
    else if (s.modelStatus === 'alias') aliases.push({ requested: s.requestedModel, actual: s.actualModel });
  }
  const observedTurns = snaps.filter(s => s.modelStatus !== 'unknown').length;
  if (swaps.length) {
    const uniq = Array.from(new Set(swaps.map(x => `${x.requested} → ${x.actual}`)));
    warnings.push(`检测到模型被替换 ${swaps.length} 次：${uniq.join('；')}（请求的模型与响应实际返回的模型不一致，疑似中转站偷换）`);
  }
  const model = {
    requested: requestedModel, provider, protocol,
    actualModels: actualModels, observedTurns,
    swaps, aliases,
    swapped: swaps.length > 0,
    status: observedTurns === 0 ? 'unknown' : (swaps.length ? 'swapped' : 'ok')
  };

  /* 3) 思考档位与 thinking tokens */
  const effort = (agent && agent.reasoningEffort) || (opts.savedConfig || saved).reasoningEffort || 'off';
  let budget = 0;
  try {
    const { REASONING_META } = require('./reasoning');
    budget = (REASONING_META[effort] || {}).budget || 0;
  } catch (e) { budget = 0; }
  const thinkSnaps = snaps.filter(s => s.hasUsage || s.thinkingTokens > 0);
  const perTurn = thinkSnaps.map(s => s.thinkingTokens);
  const totalThinking = perTurn.reduce((a, b) => a + b, 0);
  const withThinking = perTurn.filter(x => x > 0).length;
  const dropSuspected = (() => {
    if (effort === 'off' || perTurn.length < 3) return false;
    // 前段有思考、最近 3 轮全部掉到 0 → 疑似掉档
    if (withThinking === 0) return false;
    const tail = perTurn.slice(-3);
    return tail.every(x => x === 0);
  })();
  const noThinkingObserved = effort !== 'off' && perTurn.length >= 2 && withThinking === 0;
  if (dropSuspected) warnings.push(`思考量疑似掉档：前 ${perTurn.length - 3} 轮有 thinking tokens，最近 3 轮全部为 0（档位 ${effort}）`);
  else if (noThinkingObserved) warnings.push(`思考档位为 ${effort}，但最近 ${perTurn.length} 轮没有观测到任何 thinking tokens（响应既未返回 reasoning_tokens 也没有思考文本）——可能被中转站降级，或该模型不返回思考统计`);
  // 高档位的预算只用于旧版 Anthropic 兼容请求，不能把它显示成实际 max 参数。
  const advanced = effort === 'ultra' || effort === 'persistent';
  const overrides = agent?.parameterOverrides || new Set();
  const anth = agent?.type === 'anthropic';
  let requestEffort = '';
  if (advanced) {
    if (anth && overrides.has('adaptive:max')) {
      const latest = snaps.filter(s=>s.reasoningEffort===effort).at(-1);
      budget = latest?.thinkingBudget || 0;
      requestEffort = budget ? '兼容预算 ' + budget : '未发送思考预算';
    } else {
      budget = 0;
      requestEffort = anth ? 'adaptive · max' : overrides.has('omit:effort:max') ? '接口不支持推理参数'
        : overrides.has('effort:xhigh') ? 'high' : overrides.has('effort:max') ? 'xhigh' : 'max';
    }
  }
  const thinking = {
    effort, budget, requestEffort,
    turns: perTurn.length,
    perTurn,
    total: totalThinking,
    avg: perTurn.length ? Math.round(totalThinking / perTurn.length) : 0,
    last: perTurn.length ? perTurn[perTurn.length - 1] : 0,
    withThinking,
    estimated: thinkSnaps.some(s => s.thinkingSource === 'text'),
    dropSuspected,
    noThinkingObserved
  };

  /* 4) 缓存命中率 */
  const cacheSnaps = snaps.filter(s => s.hasUsage && s.inputTokens > 0);
  const totalInput = cacheSnaps.reduce((a, s) => a + s.inputTokens, 0);
  const totalCached = cacheSnaps.reduce((a, s) => a + s.cachedTokens, 0);
  const lastCache = cacheSnaps.length ? cacheSnaps[cacheSnaps.length - 1] : null;
  const cache = {
    turns: cacheSnaps.length,
    avgHitRate: totalInput > 0 ? totalCached / totalInput : null,
    lastHitRate: lastCache ? lastCache.cacheHitRate : null,
    perTurn: cacheSnaps.map(s => Math.round(s.cacheHitRate * 100) / 100),
    totalInput, totalCached
  };

  /* 5) 压缩次数 */
  const compaction = {
    count: agent ? (Number(agent.compactionCount) || 0) : 0,
    partial: agent ? (Number(agent.partialCompactions) || 0) : 0,
    threshold: (agent && agent.config && agent.config.compactThreshold) || saved.compactThreshold || 726000
  };
  compaction.total = compaction.count + compaction.partial;

  /* 6) 首轮固定 token 开销 */
  const fixed = estimateFixedOverhead(agent);
  const firstUsage = cacheSnaps.length ? cacheSnaps[0] : null;
  const firstTurn = {
    fixed: fixed,
    observedInputTokens: firstUsage ? firstUsage.inputTokens : null,
    observedCachedTokens: firstUsage ? firstUsage.cachedTokens : null
  };

  /* 7) 工具档位 */
  let toolkit = { profile: agent ? agent.toolProfile : null, baseTools: [], unlocked: [], totalBuiltin: 0, searchTools: false };
  try {
    const tp = require('./tool-profile');
    const allNames = (safeRequire('./agent-tools') || {}).TOOL_SCHEMAS ? require('./agent-tools').TOOL_SCHEMAS.map(t => t.name) : [];
    toolkit.totalBuiltin = allNames.length;
    if (agent) {
      toolkit.profile = agent.toolProfile;
      toolkit.baseTools = typeof agent._enabledBuiltinToolNames === 'function' ? agent._enabledBuiltinToolNames() : [];
      toolkit.unlocked = typeof agent._unlockedList === 'function' ? agent._unlockedList().slice() : [];
      toolkit.searchTools = toolkit.baseTools.includes(tp.SEARCH_TOOLS_TOOL);
    } else {
      toolkit.profile = tp.resolveProfileName({ toolProfile: saved.toolProfile });
      toolkit.searchTools = toolkit.profile === 'lazy' && !(Array.isArray(saved.allowedTools) && saved.allowedTools.length);
      toolkit.baseTools = toolkit.profile === 'full' ? allNames.slice() : (toolkit.profile === 'core' ? tp.CORE_TOOLS.slice() : tp.LAZY_TOOLS.slice());
    }
  } catch (e) { /* ignore */ }

  /* 8) 沙箱 */
  let sandbox = { mode: 'auto', kind: 'none', reason: '', systemLevel: false, error: '' };
  try {
    const mode = (agent && agent.sandboxMode) || saved.sandbox || 'auto';
    if (mode === 'off') sandbox = { mode, kind: 'none', reason: '沙箱已关闭（config.sandbox = off）', systemLevel: false, error: '' };
    else {
      const sb = require('./sandbox').createSandbox({ mode, rootDir, allowNetwork: saved.sandboxNetwork === true });
      sandbox = { mode: sb.mode, kind: sb.kind, reason: sb.reason, systemLevel: !['none', 'soft'].includes(sb.kind), error: '' };
    }
  } catch (e) { sandbox.error = String(e && e.message || e); }
  if (sandbox.mode === 'on' && sandbox.kind === 'none') warnings.push('沙箱模式为 on，但当前平台没有可用的系统级沙箱：' + sandbox.reason);

  /* 9) MCP */
  let mcp = { configured: 0, servers: [], ready: 0, error: '' };
  try {
    if (agent && agent.mcp && typeof agent.mcp.status === 'function') {
      const list = agent.mcp.status() || [];
      mcp.servers = list.map(s => ({ name: s.name, status: s.status, transport: s.transport, tools: (s.tools || []).length, error: s.error || '' }));
      mcp.ready = mcp.servers.filter(s => s.status === 'ready').length;
      mcp.configured = mcp.servers.length;
    } else {
      const defs = require('./mcp').loadMcpServers(rootDir, saved) || {};
      const names = Object.keys(defs);
      mcp.servers = names.map(n => ({ name: n, status: defs[n].disabled ? 'disabled' : 'configured', transport: defs[n].url ? (defs[n].type || 'http') : 'stdio', tools: 0, error: '' }));
      mcp.configured = names.length;
      mcp.ready = 0;
    }
  } catch (e) { mcp.error = String(e && e.message || e); }
  if (mcp.configured > 0 && mcp.ready === 0 && mcp.servers.some(s => s.status === 'configured')) infos.push(`已配置 ${mcp.configured} 个 MCP 服务，命令行下未连接（进入会话后自动连接，/mcp 查看状态）`);

  /* 10) 浏览器 */
  let browser = { available: false, path: '', error: '' };
  try {
    const p = require('./browser').findBrowser();
    browser = { available: !!p, path: p || '', error: '' };
  } catch (e) { browser.error = String(e && e.message || e); }

  return {
    generatedAt: Date.now(),
    version: pkg.version || '',
    node: process.version,
    platform: process.platform,
    home, model, thinking, cache, compaction, firstTurn, toolkit, sandbox, mcp, browser,
    snapshotLimit,
    warnings, infos
  };
}

/* ───────────────────────── 文本报告 ───────────────────────── */

function makePainter(useColor) {
  let chalk = null;
  if (useColor !== false) { try { chalk = require('chalk'); } catch (e) { chalk = null; } }
  if (!chalk) {
    const id = (s) => String(s);
    return { bold: id, dim: id, cyan: id, green: id, yellow: id, red: id, gray: id, white: id };
  }
  return { bold: chalk.bold, dim: chalk.dim, cyan: chalk.cyan, green: chalk.green, yellow: chalk.yellow, red: chalk.red, gray: chalk.gray, white: chalk.white };
}

/**
 * 把 collectReport 的结果格式化成终端文本。
 * @param {any} r
 * @param {{ color?: boolean }} [opts]
 */
function formatReport(r, opts = {}) {
  const c = makePainter(opts.color !== false && process.stdout && process.stdout.isTTY !== false);
  const ok = c.green('✓');
  const bad = c.red('✗');
  const warn = c.yellow('⚠');
  const lines = [];
  const label = (s) => c.gray(String(s).padEnd(8, ' '));

  lines.push('');
  lines.push(c.bold(c.cyan('APICODE 诊断报告')) + c.gray(`  v${r.version} · node ${r.node} · ${r.platform}`));
  lines.push(c.gray('─'.repeat(64)));

  // 数据目录
  const srcText = r.home.source === 'env' ? 'APICODE_HOME' : r.home.source === 'legacy' ? '旧目录兼容' : '默认';
  lines.push(`${label('目录')} ${c.white(r.home.display)}（${srcText}） · config ${r.home.configExists ? ok : bad} ${r.home.apis ? r.home.apis + ' 个 API 配置' : '无 API 配置'}${r.home.lastApi ? ' · 上次 ' + r.home.lastApi : ''}`);

  // 模型
  const m = r.model;
  let modelLine;
  if (m.status === 'unknown') {
    modelLine = `${c.white(m.requested || '（未配置）')} ${c.gray('· 尚无请求快照（发起一次对话后再看）')}`;
  } else if (m.swapped) {
    modelLine = `${c.white(m.requested)} → ${c.red(m.actualModels.join(', '))} ${bad} ${c.red(`最近 ${m.observedTurns} 次响应中有 ${m.swaps.length} 次模型不一致`)}`;
  } else {
    modelLine = `${c.white(m.requested)} → ${c.green(m.actualModels.join(', '))} ${ok} ${c.gray(`最近 ${m.observedTurns} 次响应模型一致${m.aliases.length ? '（含版本别名）' : ''}`)}`;
  }
  lines.push(`${label('模型')} ${modelLine}`);

  // 思考
  const t = r.thinking;
  const effortLabel = t.requestEffort ? '请求 ' + t.requestEffort : '预算 ' + compactNumber(t.budget);
  let thinkLine;
  if (t.effort === 'off') thinkLine = `${c.white('off')} ${c.gray('· 已关闭思考链')}`;
  else if (t.turns === 0) thinkLine = `${c.white(t.effort)}（${effortLabel}）${c.gray(' · 尚无带用量的请求快照')}`;
  else {
    const flag = t.dropSuspected ? c.red(' ' + bad + ' 疑似掉档') : (t.noThinkingObserved ? c.yellow(' ' + warn + ' 未观测到思考 tokens') : c.green(' ' + ok));
    thinkLine = `${c.white(t.effort)}（${effortLabel}）· 最近 ${t.turns} 轮 thinking tokens 共 ${compactNumber(t.total)}（均值 ${t.avg}/轮，最近一轮 ${t.last}）${t.estimated ? c.gray(' [含文本估算]') : ''}${flag}`;
  }
  lines.push(`${label('思考')} ${thinkLine}`);

  // 缓存
  const ca = r.cache;
  if (ca.turns === 0) lines.push(`${label('缓存')} ${c.gray('尚无带用量的请求快照')}`);
  else {
    const last = ca.lastHitRate != null ? pct(ca.lastHitRate) : '-';
    const cls = ca.avgHitRate >= 0.5 ? ok : (ca.avgHitRate > 0 ? warn : c.gray('·'));
    lines.push(`${label('缓存')} 最近 ${ca.turns} 轮平均命中 ${c.white(pct(ca.avgHitRate))} · 最近一轮 ${c.white(last)}（cached ${compactNumber(ca.totalCached)} / 输入 ${compactNumber(ca.totalInput)}）${cls}`);
  }

  // 压缩
  lines.push(`${label('压缩')} 已压缩 ${c.white(String(r.compaction.total))} 次（全文 ${r.compaction.count} · 局部 ${r.compaction.partial}）· 阈值 ${compactNumber(r.compaction.threshold)} tokens`);

  // 首轮固定开销
  const ft = r.firstTurn;
  if (ft.fixed) {
    const f = ft.fixed;
    const observed = ft.observedInputTokens != null ? ` · 最近首轮实测输入 ${compactNumber(ft.observedInputTokens)}（缓存命中 ${compactNumber(ft.observedCachedTokens || 0)}）` : '';
    lines.push(`${label('首轮')} 固定开销约 ${c.white(compactNumber(f.totalTokens))} tokens = system ${compactNumber(f.systemTokens)} + tools ${compactNumber(f.toolsTokens)}（${f.toolCount} 个工具${f.exact ? '' : '，估算'}）${observed}`);
  } else {
    lines.push(`${label('首轮')} ${c.gray('未提供 Agent 实例，无法估算 system + tools 固定开销')}`);
  }

  // 工具档位
  const tk = r.toolkit;
  if (tk.profile) {
    const un = tk.unlocked && tk.unlocked.length ? ` · 已解锁 ${tk.unlocked.length} 个（${tk.unlocked.slice(0, 8).join(', ')}${tk.unlocked.length > 8 ? ' …' : ''}）` : '';
    lines.push(`${label('工具')} 档位 ${c.white(tk.profile)} · 基础 ${tk.baseTools.length} 个${tk.searchTools ? '（含 search_tools）' : ''}${un} · 内置共 ${tk.totalBuiltin} 个`);
  }

  // 沙箱
  const sb = r.sandbox;
  const sbOk = sb.kind !== 'none';
  lines.push(`${label('沙箱')} ${sb.error ? bad + ' ' + sb.error : `${c.white(sb.kind)} ${sbOk ? ok : c.gray('·')} ${c.gray(sb.reason || '')}`}`);

  // MCP
  const mc = r.mcp;
  if (mc.error) lines.push(`${label('MCP')} ${bad} ${mc.error}`);
  else if (!mc.configured) lines.push(`${label('MCP')} ${c.gray('未配置 MCP 服务')}`);
  else {
    const parts = mc.servers.map(s => `${s.name}[${s.status}${s.tools ? '·' + s.tools + '工具' : ''}]`).join(' ');
    lines.push(`${label('MCP')} 已配置 ${mc.configured} · 就绪 ${mc.ready} ${mc.ready ? ok : c.gray('·')} ${c.gray(parts)}`);
  }

  // 浏览器
  lines.push(`${label('浏览器')} ${r.browser.available ? ok + ' ' + c.gray(r.browser.path) : c.gray('未找到 Chrome / Edge / Chromium（browser_* 工具不可用，可用 APICODE_BROWSER_PATH 指定）')}`);

  if (r.warnings && r.warnings.length) {
    lines.push('');
    for (const w of r.warnings) lines.push(c.yellow('⚠ ' + w));
  }
  if (r.infos && r.infos.length) {
    for (const i of r.infos) lines.push(c.gray('ℹ ' + i));
  }
  if (!r.warnings || !r.warnings.length) lines.push('' + c.green('✓ 未发现异常'));
  lines.push('');
  return lines.join('\n');
}

/* ───────────────────────── 探活（--ping） ───────────────────────── */

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    // 注意：不要 unref —— 这是 await 期间唯一能让 Promise 落定的定时器，unref 后在没有其他活动句柄时
    // 事件循环会提前退出（Node 22 的 node:test 会报 "Promise resolution is still pending but the event loop has already resolved"）
    timer = setTimeout(() => reject(new Error(`${label || '请求'}超时（${Math.round(ms / 1000)} 秒）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * 一次极短的探活请求：不带工具、只要极少输出，测端到端延迟并核对响应返回的实际模型。
 * @param {{ agent?: any, config?: any, timeoutMs?: number, prompt?: string }} [opts]
 * @returns {Promise<{ ok: boolean, latencyMs: number, requestedModel: string, actualModel: string|null, modelStatus: string, reply: string, inputTokens: number, outputTokens: number, error: string }>}
 */
async function pingProbe(opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30000;
  const prompt = opts.prompt || 'ping';
  let agent = opts.agent || null;
  if (!agent) {
    const Agent = require('./agent');
    agent = new Agent(Object.assign({
      rootDir: process.cwd(), maxSteps: 1, memoryEnabled: false, hooksEnabled: false, toolProfile: 'core'
    }, opts.config || {}));
  }
  const requestedModel = agent.model;
  const t0 = Date.now();
  const out = { ok: false, latencyMs: 0, requestedModel, actualModel: null, modelStatus: 'unknown', reply: '', inputTokens: 0, outputTokens: 0, error: '' };
  try {
    await agent._ensureClient();
    const protocol = String(agent.protocol || '').toLowerCase();
    if (agent.type === 'anthropic') {
      const resp = await withTimeout(agent.client.messages.create({ model: agent.model, max_tokens: 16, messages: [{ role: 'user', content: prompt }] }), timeoutMs, '探活请求');
      out.actualModel = resp && resp.model ? String(resp.model) : null;
      const text = (resp.content || []).filter(b => b && b.type === 'text').map(b => b.text).join('');
      out.reply = String(text).trim().slice(0, 40);
      const u = normalizeUsage(resp.usage);
      out.inputTokens = u.inputTokens; out.outputTokens = u.outputTokens;
    } else if (protocol === 'responses') {
      // 仅支持 /v1/responses 的端点：走 Responses API（非流式，只要极少输出）
      const { streamResponses } = require('./responses-api');
      const { normalizeBaseUrl } = require('./agent-prompt');
      const cfg = agent.config || {};
      const r = await withTimeout(streamResponses({
        apiKey: cfg.apiKey,
        baseUrl: normalizeBaseUrl(cfg.baseUrl, 'openai') || 'https://api.openai.com/v1',
        model: agent.model,
        messages: [{ role: 'user', content: prompt }],
        tools: [],
        max_tokens: 16,
        reasoning_effort: 'off',
        stream: false,
        fetchImpl: cfg.fetchImpl || opts.fetchImpl
      }), timeoutMs, '探活请求');
      out.actualModel = r && r.model ? String(r.model) : null;
      out.reply = String(r && r.text || '').trim().slice(0, 40);
      const u = normalizeUsage(r && r.usage);
      out.inputTokens = u.inputTokens; out.outputTokens = u.outputTokens;
    } else {
      const base = { model: agent.model, messages: [{ role: 'user', content: prompt }], stream: false };
      let resp;
      try {
        resp = await withTimeout(agent.client.chat.completions.create(Object.assign({ max_tokens: 8 }, base)), timeoutMs, '探活请求');
      } catch (e) {
        const msg = String(e && e.message || e);
        if (/max_completion_tokens|max_tokens/i.test(msg) && !/timeout|超时/i.test(msg)) {
          resp = await withTimeout(agent.client.chat.completions.create(Object.assign({ max_completion_tokens: 16 }, base)), timeoutMs, '探活请求');
        } else throw e;
      }
      out.actualModel = resp && resp.model ? String(resp.model) : null;
      const ch = resp && Array.isArray(resp.choices) && resp.choices[0] ? resp.choices[0] : null;
      out.reply = String(ch && ch.message && ch.message.content || '').trim().slice(0, 40);
      const u = normalizeUsage(resp && resp.usage);
      out.inputTokens = u.inputTokens; out.outputTokens = u.outputTokens;
    }
    out.latencyMs = Date.now() - t0;
    out.ok = true;
  } catch (e) {
    out.latencyMs = Date.now() - t0;
    out.error = String(e && e.message || e);
  }
  out.modelStatus = classifyModel(requestedModel, out.actualModel);
  return out;
}

/** 格式化 ping 结果 */
function formatPing(res, opts = {}) {
  const c = makePainter(opts.color !== false && process.stdout && process.stdout.isTTY !== false);
  if (!res.ok) {
    return `${c.red('✗ 探活失败')}（${res.latencyMs} ms，模型 ${res.requestedModel}）：${res.error}`;
  }
  const ms = res.modelStatus === 'swapped' ? `${c.red('✗')} 请求 ${res.requestedModel} 但实际返回 ${res.actualModel}` : (res.modelStatus === 'unknown' ? c.gray('· 响应未携带模型字段') : c.green('✓ 模型一致') + (res.modelStatus === 'alias' ? c.gray(`（别名 ${res.actualModel}）`) : ''));
  return `${c.green('✓ 探活成功')}：${c.white(res.latencyMs + ' ms')} · 请求 ${res.requestedModel}${res.actualModel && res.actualModel !== res.requestedModel ? ' → 实际 ' + res.actualModel : ''} ${ms}${res.inputTokens ? ` · 输入 ${res.inputTokens} tokens / 输出 ${res.outputTokens}` : ''}${res.reply ? c.gray(` · 回复「${res.reply}」`) : ''}`;
}

module.exports = {
  MAX_SNAPSHOTS,
  createDiagnostics,
  normalizeSnapshot,
  normalizeUsage,
  classifyModel,
  estimateFixedOverhead,
  estimateTextTokens,
  collectReport,
  formatReport,
  pingProbe,
  formatPing
};

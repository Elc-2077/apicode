/**
 * Agent - 带工具调用的对话循环（类似 Claude Code 的 agentic loop）
 * 模型输出 tool_calls → 本地执行工具 → 把结果回灌 → 反复，直到模型给出最终回答。
 * 同时支持 OpenAI 兼容接口（function calling）和 Anthropic（tool_use）。
 */

const OpenAI = require('openai');
const Anthropic = require('@anthropic-ai/sdk');
const { TOOL_SCHEMAS, executeTool } = require('./agent-tools');
const { buildSkillIndex } = require('./skills');
const { buildStylePrompt, DEFAULT_STYLE } = require('./styles');
const { normalizeReasoningEffort, REASONING_META } = require('./reasoning');
const { normalizeMode } = require('./modes');
const { loadAgentsMd, buildAgentsPrompt } = require('./agents-md');
const { createBackupSession } = require('./backups');
const {
  estimateTokens, buildSummaryPrompt, buildCompactedMessages, SUMMARIZER_SYSTEM, partialCompactMessages,
  detectTranscriptLanguage, safeTail, isPlainUserMessage, buildPinnedState, fallbackDropOldest, summarizerSystemPrompt
} = require('./context-compact');
const { computeMaxTokens, normalizeOutputOverride, isMaxTokensError, getModelLimits, MIN_OUTPUT } = require('./model-limits');
const { resolveProvider } = require('./providers');
const { loadHookConfig, runHooks, fireHooks } = require('./hooks');
const { routeModel, applyOpenAIPromptCache } = require('./model-router');
const { loadMemories, buildMemoryPrompt } = require('./memory');
const { defaultLogger } = require('./logger');
const media = require('./media');
const path = require('path');
const { createSandbox } = require('./sandbox');
const { createCheckpointStore } = require('./checkpoints');
const { getSubagent, buildSubagentPrompt } = require('./subagents');
const { loadCustomTools, customToolSchemas } = require('./custom-tools');
const { collectDiagnostics, effectiveServers } = require('./lsp-client');
const { withRetry } = require('./retry');
const { CostTracker } = require('./cost');
const { streamResponses } = require('./responses-api');
const { createScheduler } = require('./task-scheduler');

/** 权限模式归一化：default / acceptEdits（自动批准编辑类工具） / plan / bypassPermissions（全部自动批准） */
function normalizePermissionMode(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[_-]/g, '');
  if (s === 'acceptedits' || s === 'accept') return 'acceptEdits';
  if (s === 'bypasspermissions' || s === 'bypass' || s === 'yolo') return 'bypassPermissions';
  if (s === 'plan' || s === 'planmode') return 'plan';
  return 'default';
}

// 单轮工具循环的默认步数上限（可用 config.maxSteps 或环境变量 APICODE_MAX_STEPS 覆盖）
const DEFAULT_MAX_STEPS = 100;

/** Anthropic 提示缓存：system / 最后一个工具 / 最后一条消息打上 cache_control（ephemeral） */
function applyAnthropicCache(system, tools, messages) {
  const sys = Array.isArray(system) ? system : [{ type: 'text', text: String(system || ''), cache_control: { type: 'ephemeral' } }];
  const t = Array.isArray(tools) ? tools.slice() : [];
  if (t.length) t[t.length - 1] = Object.assign({}, t[t.length - 1], { cache_control: { type: 'ephemeral' } });
  const msgs = Array.isArray(messages) ? messages.slice() : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.role === 'system') continue;
    if (typeof m.content === 'string') {
      if (m.content.trim()) msgs[i] = Object.assign({}, m, { content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] });
      break;
    }
    if (Array.isArray(m.content) && m.content.length) {
      const arr = m.content.slice();
      const last = arr[arr.length - 1];
      if (last && typeof last === 'object' && last.type !== 'thinking') {
        arr[arr.length - 1] = Object.assign({}, last, { cache_control: { type: 'ephemeral' } });
        msgs[i] = Object.assign({}, m, { content: arr });
      }
      break;
    }
  }
  return { system: sys, tools: t, messages: msgs };
}

function buildModePrompt(mode) {
  if (mode === 'auto') {
    return `\n\n【运行模式：auto（自动模式）】\n当前为自动模式：所有工具调用（包括写文件、编辑、执行命令、编译、测试）都会自动批准，不会弹出确认框。请仍然保持谨慎：不要执行不可逆的破坏性操作（大范围删除、强制推送、格式化等），每一步先想清楚再调用工具，完成后照常运行构建与测试。`;
  }
  if (mode === 'plan') {
    return `\n\n【运行模式：plan（计划模式）】\n当前为计划模式：你只能使用只读工具（read_file / list_dir / glob / grep / read_image / load_skill）调研代码，所有写入、编辑、建目录、执行命令、编译、测试工具都会被系统拒绝。请充分调研后输出一份结构化的实施计划（目标、涉及文件与具体改动点、风险、验证步骤），不要尝试调用危险工具；等用户确认并切换模式后再执行。`;
  }
  return '';
}

// 拼接顺序固定：base → AGENTS.md 规范 → 运行模式 → 技能索引 → 风格段落（风格放最后，近因效应最强，且默认风格为空串）
function buildSystemPrompt(modelName, skills, styleId, opts = {}) {
  const mode = normalizeMode(opts && opts.mode);
  const agentsMd = opts && opts.agentsMd;
  const base = `你是一个专业的编码助手，当前使用的模型是 ${modelName}。你可以读写文件、搜索代码、执行终端命令来完成用户的编程任务。
准则：
- 动手前先用 read_file / list_dir / glob / grep 了解现状，不要凭空猜测文件内容。
- 修改已有文件优先用 edit_file（精确替换）；新建文件用 write_file；多处或跨文件修改优先用 batch_edit（一次校验、原子落盘、只确认一次）。
- 每一步只做必要的操作，危险操作会由用户确认，被拒绝时换方案或询问。
- 多步骤任务可用 todo_write 维护任务清单；需要并行调研互不干扰的子任务时可用 task 工具启动子 Agent（上下文隔离）。
- 长期有效的用户偏好、约定或结论用 remember 保存；查资料用 web_search / web_fetch；Git 操作用 git_status / git_diff / git_log / git_blame / git_commit；JS/TS 结构化改动可用 ast_edit（先 list 查看符号）。
- 完成后用简洁中文说明你做了什么。
- 当用户询问你是什么模型时，直接回答：我是 ${modelName}。

代码规范与工作流程（必须遵守）：
- 项目根目录及上级目录存在 AGENTS.md（或 AGENT.md）时，其规范条文会自动加载到本提示词下方，必须逐条遵守其中的代码风格、目录结构、提交与测试要求。
- 最小改动原则：只改与需求直接相关的代码，不顺手重构无关文件、不重命名无关符号、不批量格式化未改动的代码；新增依赖前先确认项目里已有可复用的实现。
- 备份与回滚：每次写入 / 编辑 / 批量编辑前，系统都会自动备份原始未改动版本（用户可用 /rollback 回滚）。不要未经 read_file 就覆盖已有文件，不要删除或改动备份目录。
- 编辑后系统会自动运行项目已配置的 lint / format 检查（eslint / prettier / ruff / flake8 / black / gofmt），返回的问题必须修复；需要时也可手动调用 run_build / diagnostics 复查。
- 完成后自检：逐项检查未使用的 import / 变量、调试输出（console.log / debugger / print）、遗留 TODO / FIXME、残留冲突标记、临时文件与硬编码密钥，发现问题先修复再汇报。
- 代码评审：改动较大、涉及公共模块或核心逻辑时，在最终汇报前调用 code_review 工具做一次只读评审，并根据评审意见修复真实问题。
- 完成任何需求后：先运行 run_build 编译 / 类型检查，再运行 run_tests 跑相关测试；涉及公共模块、核心逻辑或用户要求时用 run_tests（full=true）跑全量测试。构建或测试失败必须修复并重跑，直到通过再汇报；run_tests 失败时会给出【失败摘要】，先据此定位再修复。
- 汇报时列出改动的文件、备份与回滚方式（/rollback）、构建与测试结果。`;
  const memory = opts && opts.memory;
  return base + buildAgentsPrompt(agentsMd) + buildModePrompt(mode) + buildSkillIndex(skills) + (memory ? buildMemoryPrompt(memory) : '') + buildStylePrompt(styleId);
}

function normalizeBaseUrl(baseUrl, type) {
  let b = (baseUrl || '').trim();
  if (!b) return undefined;
  if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
  b = b.replace(/\/+$/, '');
  if (type === 'anthropic') return b.replace(/\/v1$/i, '') || undefined;
  return /\/v1$/i.test(b) ? b : b + '/v1';
}

function toOpenAITools(extra) {
  const all = Array.isArray(extra) && extra.length ? TOOL_SCHEMAS.concat(extra) : TOOL_SCHEMAS;
  return all.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}
function toAnthropicTools(extra) {
  const all = Array.isArray(extra) && extra.length ? TOOL_SCHEMAS.concat(extra) : TOOL_SCHEMAS;
  return all.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters || { type: 'object', properties: {} } }));
}

/**
 * 限制并发数的 map：按顺序把任务交给最多 limit 个 worker 同时执行，结果顺序与输入一致。
 */
function mapWithConcurrency(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  if (!n) return Promise.resolve([]);
  const lim = Math.max(1, Math.min(n, Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : n));
  const results = new Array(n);
  let next = 0;
  const workers = [];
  for (let w = 0; w < lim; w++) {
    workers.push((async () => {
      while (true) {
        const i = next++;
        if (i >= n) return;
        results[i] = await fn(list[i], i);
      }
    })());
  }
  return Promise.all(workers).then(() => results);
}

/**
 * 把 confirm 回调串行化：并行执行多个工具时，危险操作确认框一次只弹一个，
 * 用户按 a（本次全部同意）后，排队中的后续确认会直接通过。
 */
function serializeConfirm(fn) {
  if (typeof fn !== 'function') return undefined;
  let chain = Promise.resolve();
  return (req) => {
    const run = chain.then(() => fn(req));
    chain = run.then(() => {}, () => {});
    return run;
  };
}

class Agent {
  constructor(config) {
    this.config = config;
    this.providerType = String(config.type || 'openai').toLowerCase();
    this.type = (this.providerType === 'anthropic' || this.providerType === 'bedrock' || this.providerType === 'vertex') ? 'anthropic' : 'openai';
    this.model = config.model;
    this.rootDir = config.rootDir || process.cwd();
    // 单轮工具循环的默认步数上限为 100（防止模型陷入死循环无限消耗），
    // 可用 config.maxSteps 或环境变量 APICODE_MAX_STEPS 覆盖（传 Infinity 表示不限制）。
    this.maxSteps = config.maxSteps === Infinity ? Infinity : (Number(config.maxSteps) > 0 ? Math.floor(Number(config.maxSteps)) : (Number(process.env.APICODE_MAX_STEPS) > 0 ? Math.floor(Number(process.env.APICODE_MAX_STEPS)) : DEFAULT_MAX_STEPS));
    // 同一轮并行执行的工具数量默认不设上限（全部同时执行）；
    // 只有显式设置 config.maxParallelTools 或环境变量 APICODE_MAX_PARALLEL_TOOLS 时才限制并发数。
    this.maxParallelTools = Number(config.maxParallelTools) > 0
      ? Math.floor(Number(config.maxParallelTools))
      : (Number(process.env.APICODE_MAX_PARALLEL_TOOLS) > 0 ? Math.floor(Number(process.env.APICODE_MAX_PARALLEL_TOOLS)) : Infinity);
    // 空响应/只返回思考内容时自动继续，默认一直重试直到模型给出正文或工具调用
    this.maxEmptyRetries = Number.isFinite(Number(config.maxEmptyRetries)) ? Math.max(0, Number(config.maxEmptyRetries)) : Infinity;
    // 流式响应空闲超时（毫秒）：超过该时间没有收到任何数据就中止请求，避免界面永远「思考中」
    this.streamIdleMs = Number(config.streamIdleMs) > 0 ? Number(config.streamIdleMs) : 120000;
    // 输出被 max_tokens 截断时自动续写的次数：默认不限，直到模型完整输出完毕才停止；
    // 可用 config.maxAutoContinue 或环境变量 APICODE_MAX_AUTO_CONTINUE 设为有限值
    this.maxAutoContinue = (() => {
      const raw = config.maxAutoContinue;
      if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw))) return Math.max(0, Math.floor(Number(raw)));
      const envRaw = process.env.APICODE_MAX_AUTO_CONTINUE;
      if (envRaw !== undefined && envRaw !== '' && Number.isFinite(Number(envRaw))) return Math.max(0, Math.floor(Number(envRaw)));
      return Infinity;
    })();
    // 服务商拒绝 max_tokens 大小时自动调低后的上限（null = 未触发）
    this._autoMaxTokensCap = null;
    this.skills = Array.isArray(config.skills) ? config.skills : [];
    this.styleId = config.style || DEFAULT_STYLE;
    this.reasoningEffort = normalizeReasoningEffort(config.reasoningEffort);
    this.preserveReasoning = config.preserveReasoning !== false;
    // 运行模式（default / auto / plan）：影响系统提示与工具层是否确认/拒绝
    this.mode = normalizeMode(config.mode);
    // 自动加载项目规范 AGENTS.md / AGENT.md（可显式传入覆盖）
    this.agentsMd = config.agentsMd !== undefined ? config.agentsMd : loadAgentsMd(this.rootDir);
    // 会话级备份：修改文件前自动备份原始版本，/rollback 回滚
    this.backupSession = config.backupSession || createBackupSession();
    this.compactionCount = 0;
    // MCP 管理器（可选）：提供的外部工具（mcp__server__tool）每轮动态拼进工具列表
    this.mcp = config.mcp || null;

    // 安全与上下文相关配置
    this.permissions = config.permissions || null;
    this.configFile = config.configFile || null;
    this.hooksConfig = config.hooksConfig !== undefined ? config.hooksConfig : loadHookConfig(config, this.rootDir);
    this.hooksEnabled = config.hooksEnabled !== false;
    this.memory = config.memory !== undefined ? config.memory : loadMemories(this.rootDir);
    this.memoryEnabled = config.memoryEnabled !== false;
    this.readFiles = config.readFiles instanceof Set ? config.readFiles : new Set();
    this.todos = Array.isArray(config.todos) ? config.todos : [];
    this.sessionState = config.sessionState || { todos: this.todos, memoryNotes: [] };
    if (!Array.isArray(this.sessionState.todos)) this.sessionState.todos = this.todos;
    this.allowOutside = config.allowOutsideProject === true || config.allowOutside === true;
    this.requireReadBeforeWrite = config.requireReadBeforeWrite !== false;
    this.maxOutputTokens = normalizeOutputOverride(config.maxOutputTokens);
    this.logger = config.logger || defaultLogger;
    this.trace = config.trace || null;
    this.depth = Number(config.depth) > 0 ? Number(config.depth) : 0;
    this.promptCaching = config.promptCaching !== false;
    this.partialCompactions = 0;
    // 上下文压缩：保留最近 N 条消息作为安全尾部不参与摘要（默认 4，config.compactKeepRecent 覆盖，0 关闭）
    this.compactKeepRecent = Number.isFinite(Number(config.compactKeepRecent)) ? Math.max(0, Math.floor(Number(config.compactKeepRecent))) : 4;
    // 单个工具结果进入上下文前的字符上限（默认 60000，config.toolResultMaxChars 覆盖，0 关闭）
    this.toolResultMaxChars = config.toolResultMaxChars !== undefined && Number.isFinite(Number(config.toolResultMaxChars))
      ? Math.max(0, Math.floor(Number(config.toolResultMaxChars)))
      : 60000;
    // 自动模型路由（config.routing / config.modelRouter）；baseModel 保存用户选择的原始模型
    this.routing = config.routing !== undefined ? config.routing : (config.modelRouter !== undefined ? config.modelRouter : null);
    this.baseModel = config.model;
    this._sessionStarted = false;
    this._inlineImages = config.inlineImages === true;

    // 沙箱 / 权限模式 / 步骤 checkpoint / 自定义工具 / 后台子 Agent / 成本追踪 / 协议
    this.permissionMode = normalizePermissionMode(config.permissionMode || (this.mode === 'auto' ? 'bypassPermissions' : 'default'));
    if (this.permissionMode === 'bypassPermissions') this.mode = 'auto';
    else if (this.permissionMode === 'plan') this.mode = 'plan';
    this.sandboxMode = config.sandbox !== undefined ? config.sandbox : 'auto';
    this._sandbox = null;
    this.checkpoints = config.checkpoints || createCheckpointStore({ rootDir: this.rootDir });
    this.customTools = config.customTools !== undefined ? config.customTools : loadCustomTools(this.rootDir);
    this.subagentJobs = this.sessionState.subagentJobs instanceof Map ? this.sessionState.subagentJobs : new Map();
    this.sessionState.subagentJobs = this.subagentJobs;
    // 子 Agent 调度：会话内共享一个并发受限的调度器（默认并发 4，config.subagentConcurrency / 环境变量 APICODE_SUBAGENT_CONCURRENCY 覆盖）
    if (this.sessionState.scheduler && typeof this.sessionState.scheduler.run === 'function') {
      this.scheduler = this.sessionState.scheduler;
      if (config.subagentConcurrency !== undefined) this.scheduler.setLimit(config.subagentConcurrency);
    } else {
      this.scheduler = createScheduler({ limit: config.subagentConcurrency });
      this.sessionState.scheduler = this.scheduler;
    }
    // 后台子 Agent 完成通知队列（每个 Agent 实例独立；主循环下一步开始时取走并告知模型）
    this.subagentInbox = [];
    // 单个子 Agent 超时（秒；0 = 不限制）：config.subagentTimeoutSec，任务可用 task.timeout_sec 覆盖
    this.subagentTimeoutSec = Number(config.subagentTimeoutSec) > 0 ? Number(config.subagentTimeoutSec) : 0;
    // 后台子 Agent 任务持久化（重启后可 task_status 查看已完成结果；上次未完成的标记为 interrupted）
    try {
      const store = require('./subagent-jobs').createJobStore(this.rootDir);
      this.jobStore = store;
      for (const saved of store.loadAll()) {
        if (!this.subagentJobs.has(saved.id)) {
          this.subagentJobs.set(saved.id, Object.assign({}, saved, {
            status: saved.status === 'running' ? 'interrupted' : saved.status,
            controller: null
          }));
        }
      }
    } catch (e) { this.jobStore = null; }
    this.lspConfig = config.lsp !== undefined ? config.lsp : null;
    this.allowedTools = Array.isArray(config.allowedTools) ? config.allowedTools : null;
    this.cost = config.cost || new CostTracker({ budgetUSD: config.budgetUSD || config.maxCostUSD || 0, pricing: config.pricing });
    this.retry = Object.assign({ retries: 3, baseDelayMs: 500 }, config.retry || {});
    this.protocol = String(config.protocol || config.apiFormat || '').toLowerCase();

    // 动态生成系统提示（模型名 + AGENTS.md 规范 + 运行模式 + 本机技能索引 + 长期记忆 + 表达风格）
    this.systemPrompt = buildSystemPrompt(this.model, this.skills, this.styleId, { mode: this.mode, agentsMd: this.agentsMd, memory: this.memoryEnabled ? this.memory : null });

    // 直连（openai / anthropic）立即创建客户端；托管通道（azure / copilot / bedrock / vertex）在首次请求时惰性解析
    this.client = null;
    this._clientPromise = null;
    if (this.providerType === 'openai' || this.providerType === 'anthropic') {
      if (this.type === 'anthropic') {
        this.client = new Anthropic({ apiKey: config.apiKey, baseURL: normalizeBaseUrl(config.baseUrl, 'anthropic') });
      } else {
        this.client = new OpenAI({ apiKey: config.apiKey, baseURL: normalizeBaseUrl(config.baseUrl, 'openai') });
      }
    }

    // 对话历史（跨轮保留，形成上下文）
    this.messages = this.type === 'anthropic' ? [] : [{ role: 'system', content: this.systemPrompt }];
    this.usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  }

  /** 惰性解析托管通道客户端（azure / copilot / bedrock / vertex） */
  async _ensureClient() {
    if (this.client) return this.client;
    if (!this._clientPromise) {
      this._clientPromise = resolveProvider(Object.assign({}, this.config, { type: this.providerType })).then((p) => {
        this.client = p.client;
        if (p.kind) this.type = p.kind;
        if (p.model && !this.model) this.model = p.model;
        return p.client;
      }).catch((e) => { this._clientPromise = null; throw e; });
    }
    return this._clientPromise;
  }

  /** 自适应 max_tokens：按模型窗口、当前输入 token 与思考预算计算 */
  _maxTokensFor(reasoningBudget) {
    let budget = Number(reasoningBudget) > 0 ? Number(reasoningBudget) : 0;
    if (!budget && this.type === 'anthropic' && this.reasoningEffort !== 'off') {
      budget = (REASONING_META[this.reasoningEffort] || REASONING_META.medium).budget || 0;
    }
    let inputTokens = 0;
    try { inputTokens = this.contextTokens(); } catch (e) { inputTokens = 0; }
    return computeMaxTokens({ model: this.model, inputTokens, override: this.maxOutputTokens, reasoningBudget: budget, hardCap: this._autoMaxTokensCap || undefined });
  }

  /** 自动续写进度文案：有限次数显示 n/max，不限次数显示「第 n 次」 */
  _autoContinueProgress(n) {
    return Number.isFinite(this.maxAutoContinue) ? `${n}/${this.maxAutoContinue}` : `第 ${n} 次`;
  }

  /** 服务商拒绝当前 max_tokens 时，计算下一个更小的尝试值；无法再降返回 0 */
  _shrinkMaxTokens(attempted) {
    const cur = Number(attempted) > 0 ? Math.floor(Number(attempted)) : 0;
    if (cur <= MIN_OUTPUT) return 0;
    const tableCap = getModelLimits(this.model).maxOutput;
    let next = cur > tableCap ? tableCap : Math.floor(cur / 2);
    if (next >= cur) next = Math.floor(cur / 2);
    if (next < MIN_OUTPUT) next = MIN_OUTPUT;
    return next >= cur ? 0 : next;
  }

  /** 取（惰性创建）命令沙箱 */
  _getSandbox() {
    if (!this._sandbox) {
      try { this._sandbox = createSandbox({ mode: this.sandboxMode, rootDir: this.rootDir, allowNetwork: this.config.sandboxNetwork === true, winFsIsolation: this.config.sandboxFsIsolation !== false }); } catch (e) { this._sandbox = null; }
    }
    return this._sandbox;
  }

  /** 后台子 Agent：启动并立即返回任务 id（在调度器并发上限内运行，可设超时） */
  _startBackgroundSubagent(task, def, desc, parentHooks) {
    const id = 'bg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const controller = new AbortController();
    const startedAt = Date.now();
    const reqTimeout = task && Number(task.timeout_sec) > 0 ? Number(task.timeout_sec) : this.subagentTimeoutSec;
    const timeoutSec = reqTimeout > 0 ? reqTimeout : 0;
    const job = {
      id, description: desc, subagent_type: task && task.subagent_type || null, status: 'running', startedAt, finishedAt: null,
      result: '', error: '', controller, timeoutSec,
      progress: { toolCalls: 0, lastTool: '', step: 0, updatedAt: startedAt },
      tokens: { input: 0, output: 0, total: 0 }
    };
    this.subagentJobs.set(id, job);
    if (parentHooks.signal) {
      if (parentHooks.signal.aborted) controller.abort();
      else if (typeof parentHooks.signal.addEventListener === 'function') parentHooks.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    let timer = null;
    if (timeoutSec > 0) {
      timer = setTimeout(() => {
        job.timedOut = true;
        try { controller.abort(); } catch (e) { /* ignore */ }
      }, timeoutSec * 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    // 进度回调：统计工具调用次数 / 最近工具 / 步数，供 task_status 查看
    const trackHooks = Object.assign({}, parentHooks, {
      onToolStart: (e) => {
        job.progress.toolCalls++;
        job.progress.lastTool = (e && e.name) || '';
        job.progress.updatedAt = Date.now();
        if (parentHooks.onToolStart) parentHooks.onToolStart(e);
      },
      onToolResult: (e) => {
        job.progress.step++;
        job.progress.updatedAt = Date.now();
        if (parentHooks.onToolResult) parentHooks.onToolResult(e);
      }
    });
    const finish = (status, extra) => {
      if (timer) { clearTimeout(timer); timer = null; }
      job.status = status;
      if (extra && extra.result != null) job.result = extra.result;
      if (extra && extra.error != null) job.error = extra.error;
      job.finishedAt = Date.now();
      const sub = job._sub;
      if (sub && sub.usage) {
        job.tokens = { input: sub.usage.inputTokens || 0, output: sub.usage.outputTokens || 0, total: sub.usage.totalTokens || 0 };
      }
      this._persistJob(job);
      if (status !== 'cancelled') {
        // 写入完成通知队列：主循环下一步会把它作为消息交给模型，不必轮询 task_status
        this.subagentInbox.push({
          id: job.id, description: desc, status, error: job.error || '',
          result: typeof job.result === 'string' ? job.result : String(job.result == null ? '' : job.result),
          finishedAt: job.finishedAt
        });
      }
      if (status === 'done' && this.hooksEnabled) {
        fireHooks(this.hooksConfig, 'Notification', { title: '后台子 Agent 完成', message: desc, job_id: id, cwd: this.rootDir });
      }
    };
    Promise.resolve()
      .then(() => this._execSubagent(task, def, desc, Object.assign({}, trackHooks, { signal: controller.signal, _timeoutHandled: true, _onSubCreated: (s) => { job._sub = s; } })))
      .then((r) => { finish('done', { result: r }); })
      .catch((e) => {
        if (job.status === 'cancelled') { finish('cancelled'); return; }
        const msg = String(e && e.message || e);
        if (job.timedOut) finish('timeout', { error: `子 Agent 超时（${timeoutSec} 秒）已中止` });
        else finish(controller.signal.aborted ? 'cancelled' : 'error', { error: msg });
      });
    this._persistJob(job);
    return `已启动后台子 Agent：${id}（${desc}）${timeoutSec ? '（超时 ' + timeoutSec + ' 秒）' : ''}。可用 task_status 查询进度与结果，或 task_cancel 取消；完成后会自动通知。`;
  }

  _persistJob(job) {
    if (!this.jobStore || !job) return;
    try {
      this.jobStore.save({
        id: job.id, description: job.description, subagent_type: job.subagent_type || null, status: job.status,
        startedAt: job.startedAt, finishedAt: job.finishedAt || null, result: job.result || '', error: job.error || '',
        progress: job.progress || null, tokens: job.tokens || null, timeoutSec: job.timeoutSec || 0
      });
    } catch (e) { /* 持久化失败不影响主流程 */ }
  }

  _cancelSubagent(id) {
    const job = this.subagentJobs && this.subagentJobs.get(String(id || ''));
    if (!job) return `未找到后台任务：${id}`;
    if (job.status !== 'running') return `后台任务 ${id} 已结束（状态：${job.status}）。`;
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    try { job.controller.abort(); } catch (e) { /* ignore */ }
    this._persistJob(job);
    return `已取消后台任务 ${id}（${job.description}）。`;
  }

  /** 取出后台子 Agent 的完成通知并拼成给模型的消息（没有则返回空串） */
  _drainSubagentInbox() {
    const inbox = this.subagentInbox;
    if (!Array.isArray(inbox) || !inbox.length) return '';
    const items = inbox.splice(0, inbox.length);
    const parts = items.map(it => {
      const head = it.status === 'done'
        ? `✅ 后台子 Agent 已完成：${it.description}`
        : `⚠️ 后台子 Agent 结束（${it.status}）：${it.description}${it.error ? ' — ' + it.error : ''}`;
      const body = it.status === 'done' && it.result ? String(it.result).slice(0, 1500) : '';
      return head + (body ? '\n' + body : '');
    });
    return `【后台子 Agent 完成通知】\n${parts.join('\n\n')}\n（结果已就绪，可直接使用；需要完整结果可调用 task_status 查询。）`;
  }

  /** 子 Agent：上下文隔离地运行一个独立任务（最多嵌套 2 层），token 消耗计入父 Agent */
  async _runSubagent(task, parentHooks = {}) {
    if (this.depth >= 2) return '❌ 子 Agent 嵌套层级已达上限（最多 2 层），无法继续创建子 Agent。';
    const desc = (task && task.description) || '子任务';
    let def = null;
    if (task && task.subagent_type) {
      def = getSubagent(task.subagent_type, this.rootDir);
      if (!def) {
        const names = require('./subagents').listSubagents(this.rootDir).map(a => a.name);
        return `❌ 未找到子 Agent 类型「${task.subagent_type}」。${names.length ? '可用类型：' + names.join(', ') : '项目里还没有 .apicode/agents/*.md 定义。'}`;
      }
    }
    if (task && task.background) return this._startBackgroundSubagent(task, def, desc, parentHooks);
    return this._execSubagent(task, def, desc, parentHooks);
  }

  async _execSubagent(task, def, desc, parentHooks = {}) {
    if (parentHooks.onNotice) parentHooks.onNotice(`\n🧩 子 Agent 启动：${desc}${def ? ' [' + def.name + ']' : ''}\n`);
    const subConfig = Object.assign({}, this.config, {
      depth: this.depth + 1,
      backupSession: this.backupSession,
      readFiles: new Set(this.readFiles),
      todos: [],
      sessionState: Object.assign({}, this.sessionState, { todos: [] }),
      memory: this.memory,
      mcp: null,
      logger: this.logger,
      trace: this.trace,
      cost: this.cost
    });
    if (def && def.model) subConfig.model = def.model;
    if (task && task.cwd) subConfig.rootDir = path.resolve(this.rootDir, String(task.cwd));
    delete subConfig.messages;
    delete subConfig.client;
    const sub = new Agent(subConfig);
    sub.skills = this.skills;
    sub.styleId = this.styleId;
    sub.mode = this.mode;
    sub.permissionMode = this.permissionMode;
    sub.agentsMd = this.agentsMd;
    sub.reasoningEffort = def && def.reasoning ? def.reasoning : this.reasoningEffort;
    // task.allowedTools（如 code_review 的只读评审子 Agent）优先于类型化子 Agent 的工具集限制
    if (Array.isArray(task && task.allowedTools) && task.allowedTools.length) sub.allowedTools = task.allowedTools.slice();
    else sub.allowedTools = def && def.tools ? def.tools : (this.allowedTools ? this.allowedTools.slice() : null);
    sub._syncSystemPrompt();
    if (def) {
      const extra = buildSubagentPrompt(def);
      if (extra) {
        sub.systemPrompt += extra;
        if (sub.type !== 'anthropic' && sub.messages.length && sub.messages[0].role === 'system') sub.messages[0].content = sub.systemPrompt;
      }
    }
    if (parentHooks._onSubCreated) { try { parentHooks._onSubCreated(sub); } catch (e) { /* ignore */ } }
    // 前台子任务超时：task.timeout_sec（后台任务已在 _startBackgroundSubagent 里处理超时）
    const timeoutSec = task && Number(task.timeout_sec) > 0 && !parentHooks._timeoutHandled ? Number(task.timeout_sec) : 0;
    let subSignal = parentHooks.signal;
    let localTimer = null;
    let timedOut = false;
    if (timeoutSec > 0) {
      const ctrl = new AbortController();
      if (parentHooks.signal) {
        if (parentHooks.signal.aborted) ctrl.abort();
        else if (typeof parentHooks.signal.addEventListener === 'function') parentHooks.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
      }
      localTimer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeoutSec * 1000);
      if (localTimer && typeof localTimer.unref === 'function') localTimer.unref();
      subSignal = ctrl.signal;
    }
    // 在调度器并发上限内运行（嵌套子任务会复用当前槽位，不会死锁）
    const runOnce = () => sub.run(String((task && task.prompt) || ''), {
      signal: subSignal,
      confirm: parentHooks.confirm,
      onNotice: parentHooks.onNotice,
      onText: parentHooks.onText ? (t) => parentHooks.onText(t, { subagent: desc }) : undefined,
      onToolStart: parentHooks.onToolStart ? (e) => parentHooks.onToolStart(Object.assign({ subagent: desc }, e)) : undefined,
      onToolResult: parentHooks.onToolResult ? (e) => parentHooks.onToolResult(Object.assign({ subagent: desc }, e)) : undefined
    });
    let res;
    try {
      res = this.scheduler && typeof this.scheduler.run === 'function'
        ? await this.scheduler.run(runOnce, { label: desc, priority: task && task.priority })
        : await runOnce();
    } catch (e) {
      if (timedOut) throw new Error(`子 Agent 超时（${timeoutSec} 秒）已中止`);
      throw e;
    } finally {
      if (localTimer) clearTimeout(localTimer);
    }
    // 子 Agent 自己的后台任务完成通知若未被其主循环取走，这里一并丢弃（避免遗留）
    sub.subagentInbox.length = 0;
    this.usage.inputTokens += sub.usage.inputTokens || 0;
    this.usage.outputTokens += sub.usage.outputTokens || 0;
    this.usage.totalTokens += sub.usage.totalTokens || 0;
    if (parentHooks.onNotice) parentHooks.onNotice(`\n🧩 子 Agent 完成：${desc}\n`);
    if (this.hooksEnabled) {
      try {
        await runHooks(this.hooksConfig, 'SubagentStop', { event: 'SubagentStop', subagent: def ? def.name : null, description: desc, result: String((res && res.content) || '').slice(0, 4000), cwd: this.rootDir }, { cwd: this.rootDir });
      } catch (e) { /* ignore */ }
    }
    return (res && res.content) || '';
  }

  /** 编辑后自动收集 LSP 诊断 */
  async _collectDiagnosticsForTool(name, args) {
    let cfg = this.lspConfig;
    if (!cfg || cfg.enabled === false) return '';
    // 未显式配置 servers 时按项目语言自动探测（必要时自动安装）
    const servers = effectiveServers(cfg, this.rootDir, { autoInstall: this.lspAutoInstall === true });
    if (!servers.length) return '';
    cfg = Object.assign({}, cfg, { servers });
    const files = [];
    if (name === 'batch_edit') {
      for (const e of Array.isArray(args.edits) ? args.edits : []) if (e && e.path) files.push(e.path);
      for (const w of Array.isArray(args.writes) ? args.writes : []) if (w && w.path) files.push(w.path);
    } else if (args && args.path) files.push(args.path);
    const out = [];
    for (const f of Array.from(new Set(files)).slice(0, 5)) {
      const r = await collectDiagnostics({ file: path.resolve(this.rootDir, f), rootDir: this.rootDir, config: cfg, timeoutMs: cfg.timeoutMs });
      if (r && r.text) out.push(r.text);
    }
    return out.join('\n');
  }

  /** 记录一次模型调用的费用；返回 CostTracker.add 的结果 */
  _trackCost(usage) {
    if (!this.cost || !usage) return { exceeded: false };
    try {
      const r = this.cost.add(this.model, usage);
      if (r.exceeded) this.logger.warn('cost.budget_exceeded', { totalUSD: r.totalUSD, budgetUSD: r.budgetUSD, model: this.model });
      return r;
    } catch (e) { return { exceeded: false }; }
  }

  _ctx(hooks) {
    // skills 传给工具层，load_skill 据此按名查表；mode 决定确认/拒绝策略；backupSession 用于修改前自动备份
    return {
      rootDir: this.rootDir,
      confirm: hooks.confirm,
      skills: this.skills,
      signal: hooks && hooks.signal,
      mode: this.mode,
      backupSession: this.backupSession,
      mcp: this.mcp,
      hooks: this.hooksEnabled ? this.hooksConfig : null,
      permissions: this.permissions,
      configFile: this.configFile,
      readFiles: this.readFiles,
      todos: this.todos,
      sessionState: this.sessionState,
      allowOutside: this.allowOutside,
      requireReadBeforeWrite: this.requireReadBeforeWrite,
      onRemember: (rule) => { if (hooks.onNotice) hooks.onNotice(`\n📌 已记住权限规则：${rule}\n`); },
      runSubagent: (t) => this._runSubagent(t, hooks),
      permissionMode: this.permissionMode,
      sandbox: this._getSandbox(),
      checkpoints: this.checkpoints,
      customTools: this.customTools,
      allowedTools: this.allowedTools,
      lspConfig: this.lspConfig,
      diagnostics: (this.lspConfig && this.lspConfig.enabled !== false)
        ? (info) => this._collectDiagnosticsForTool(info.name, info.args)
        : undefined,
      config: this.config,
      subagentJobs: this.subagentJobs,
      cancelSubagent: (id) => this._cancelSubagent(id),
      scheduler: this.scheduler,
      schedulerStats: () => (this.scheduler && typeof this.scheduler.stats === 'function' ? this.scheduler.stats() : null),
      logger: this.logger,
      trace: this.trace
    };
  }

  /** 当前 MCP 工具 schema（服务未连接时为空数组）+ 用户自定义工具 */
  _mcpSchemas() {
    let list = [];
    try {
      if (this.mcp && typeof this.mcp.toolSchemas === 'function') list = this.mcp.toolSchemas() || [];
      else if (typeof this.mcp === 'function') list = this.mcp() || [];
    } catch (e) { /* ignore */ }
    if (Array.isArray(this.customTools) && this.customTools.length) list = list.concat(customToolSchemas(this.customTools));
    return this._filterTools(list);
  }

  /** 按子 Agent 工具集限制过滤 schema */
  _filterTools(list) {
    const arr = Array.isArray(list) ? list : [];
    if (!Array.isArray(this.allowedTools) || !this.allowedTools.length) return arr;
    const allow = new Set(this.allowedTools);
    return arr.filter(t => t && allow.has(t.name));
  }

  setMcp(mcp) {
    this.mcp = mcp || null;
  }

  // 移除 content 和 tool_calls 都为空的助手消息；这类消息会让接口报
  // 400 Invalid assistant message: content or tool_calls must be set。
  // 同时连带丢弃紧跟其后、因此失去对应 tool_call 的 tool 结果消息。
  // 用于自动修复之前已被污染、持续 400 的会话。
  _sanitizeOpenAIMessages() {
    const cleaned = [];
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i];
      if (m && m.role === 'assistant') {
        const hasText = (typeof m.content === 'string' && m.content.trim() !== '')
          || (Array.isArray(m.content) && m.content.length > 0);
        const hasCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
        if (!hasText && !hasCalls) {
          // 跳过这条空助手消息，并丢弃紧随其后、已无对应 tool_call 的 tool 消息
          while (i + 1 < this.messages.length && this.messages[i + 1] && this.messages[i + 1].role === 'tool') i++;
          continue;
        }
      }
      cleaned.push(m);
    }
    this.messages = cleaned;
  }

  /**
   * 跑一轮用户输入直到给出最终回答。
   * hooks: { onText(text), onToolStart({name,args}), onToolResult({name,result}), confirm({name,args,preview}), signal(AbortSignal) }
   */
  async run(userMessage, hooks = {}) {
    hooks = hooks || {};
    // SessionStart hook：会话首次运行前触发，可附加上下文
    if (this.hooksEnabled && !this._sessionStarted) {
      this._sessionStarted = true;
      const start = await fireHooks(this.hooksConfig, 'SessionStart', { cwd: this.rootDir, model: this.model }, { cwd: this.rootDir });
      if (start.contexts && start.contexts.length && typeof userMessage === 'string') userMessage = userMessage + '\n\n' + start.contexts.join('\n');
    }
    // UserPromptSubmit hook：可拦截提示词或附加上下文
    if (this.hooksEnabled && typeof userMessage === 'string') {
      try {
        const r = await runHooks(this.hooksConfig, 'UserPromptSubmit', { event: 'UserPromptSubmit', prompt: userMessage, cwd: this.rootDir });
        if (r.blocked) return { content: `⛔ 提示词被 UserPromptSubmit hook 拦截：${r.reason}`, usage: this.usage };
        if (r.contexts && r.contexts.length) userMessage = userMessage + '\n\n' + r.contexts.join('\n');
      } catch (e) { /* hook 异常不影响主流程 */ }
    }
    await this._ensureClient();
    if (!this.trace) { try { this.trace = this.logger.startTrace('run'); } catch (e) { /* ignore */ } }
    // 自动模型路由：仅影响本次 run，结束后恢复用户选择的模型
    let routedFrom = null;
    try {
      const routed = routeModel({ prompt: typeof userMessage === 'string' ? userMessage : '', messages: this.messages, config: { routing: this.routing, model: this.baseModel || this.model }, currentModel: this.baseModel || this.model });
      if (routed.tier !== 'none' && routed.model && routed.model !== this.model) {
        routedFrom = this.model;
        this.model = routed.model;
        this._syncSystemPrompt();
        if (hooks.onNotice) hooks.onNotice(`\n🔀 自动路由模型：${routed.model}（${routed.reason}）\n`);
      }
    } catch (e) { /* 路由失败按原模型 */ }
    let res;
    try {
      res = this.type === 'anthropic'
        ? await this._runAnthropic(userMessage, hooks)
        : (this.protocol === 'responses' ? await this._runResponses(userMessage, hooks) : await this._runOpenAI(userMessage, hooks));
    } finally {
      if (routedFrom) { this.model = routedFrom; this._syncSystemPrompt(); }
    }
    if (this.hooksEnabled) {
      try {
        const stop = await runHooks(this.hooksConfig, 'Stop', { event: 'Stop', response: String((res && res.content) || '').slice(0, 4000), cwd: this.rootDir });
        if (stop.blocked && hooks.onNotice) hooks.onNotice(`\n⛔ Stop hook：${stop.reason}\n`);
        else if (stop.contexts && stop.contexts.length && hooks.onNotice) hooks.onNotice('\n' + stop.contexts.join('\n') + '\n');
      } catch (e) { /* ignore */ }
    }
    return res;
  }

  /**
   * 为单次模型请求创建组合信号：用户 Esc 中断 + 空闲/整体超时。
   * 流式响应每收到一个 chunk 调用 touch() 重置空闲计时；超时与用户中断用 timedOut/userAborted 区分。
   */
  _sleep(ms, signal) {
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer) clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', done);
        resolve();
      };
      timer = setTimeout(done, ms);
      if (signal) {
        if (signal.aborted) done();
        else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', done, { once: true });
      }
    });
  }

  _makeRequestSignal(hooks) {
    const ctrl = new AbortController();
    const userSignal = hooks && hooks.signal;
    let timedOut = false;
    let timer = null;
    const onUserAbort = () => { try { ctrl.abort(); } catch (e) { /* ignore */ } };
    if (userSignal) {
      if (userSignal.aborted) ctrl.abort();
      else if (typeof userSignal.addEventListener === 'function') userSignal.addEventListener('abort', onUserAbort, { once: true });
    }
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) { /* ignore */ } }, this.streamIdleMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };
    arm();
    return {
      signal: ctrl.signal,
      touch: arm,
      dispose: () => {
        if (timer) clearTimeout(timer);
        if (userSignal && typeof userSignal.removeEventListener === 'function') userSignal.removeEventListener('abort', onUserAbort);
      },
      isTimedOut: () => timedOut,
      isUserAborted: () => !!(userSignal && userSignal.aborted)
    };
  }

  async _runOpenAI(userMessage, hooks) {
    this.messages.push({ role: 'user', content: userMessage });
    const tools = toOpenAITools(this._mcpSchemas()).filter(t => !this.allowedTools || !this.allowedTools.length || this.allowedTools.includes(t.function.name));
    let combinedText = '';       // 自动续写累计的正文
    let autoContinues = 0;
    let emptyRetries = 0;

    for (let step = 0; step < this.maxSteps; step++) {
      // 后台子 Agent 完成通知：在下一步开始时交给模型，避免模型反复轮询
      const inboxMsg = this._drainSubagentInbox();
      if (inboxMsg) {
        this.messages.push({ role: 'user', content: inboxMsg });
        if (hooks.onNotice) hooks.onNotice('\n📬 已合并后台子 Agent 完成通知\n');
      }
      if (this.cost && this.cost.exceeded()) {
        if (hooks.onNotice) hooks.onNotice('\n💰 已达到费用预算上限，本轮停止。\n');
        return { content: combinedText || '（已达到费用预算上限，停止）', usage: this.usage, budgetExceeded: true };
      }
      // 发送前清洗历史，剔除可能残留的空助手消息（及其失去归属的 tool 消息），
      // 避免历史一旦被污染就每轮 400。
      this._sanitizeOpenAIMessages();

      const requestOptions = {
        model: this.model,
        messages: this.messages,
        tools,
        tool_choice: 'auto',
        max_tokens: this._maxTokensFor(0),
        stream: true,
        stream_options: { include_usage: true }
      };
      // 思考强度：OpenAI 兼容接口用顶层 reasoning_effort（部分推理模型/网关支持）
      if (this.reasoningEffort !== 'off') {
        requestOptions.reasoning_effort = this.reasoningEffort;
      }
      // 提示缓存前缀优化：OpenAI 官方端点加稳定 prompt_cache_key；自动前缀缓存网关保证 system 在首位
      applyOpenAIPromptCache(requestOptions, {
        promptCaching: this.promptCaching,
        baseUrl: this.config && this.config.baseUrl,
        systemPrompt: this.systemPrompt,
        rootDir: this.rootDir,
        forceCacheKey: this.config && this.config.forcePromptCacheKey === true
      });

      // 组合信号：用户中断 + 空闲超时（每收到 chunk 重置）
      const reqSig = this._makeRequestSignal(hooks);
      requestOptions.signal = reqSig.signal;

      let stream;
      const endModelSpan = this.logger && this.trace ? this.logger.startSpan(this.trace, 'model.openai', { model: this.model, step }) : null;
      try {
        stream = await withRetry(
          () => this._createWithReasoningFallback((opts) => this.client.chat.completions.create(opts), requestOptions),
          {
            retries: this.retry.retries, baseDelayMs: this.retry.baseDelayMs, maxDelayMs: this.retry.maxDelayMs,
            signal: reqSig.signal,
            onRetry: (info) => { if (hooks.onNotice) hooks.onNotice(`\n↻ 请求失败（${info.error && info.error.status || info.error && info.error.message || '网络错误'}），${Math.round(info.delay / 1000)} 秒后重试（第 ${info.attempt}/${this.retry.retries} 次）…\n`); }
          }
        );
      } catch (error) {
        reqSig.dispose();
        if (endModelSpan) endModelSpan({ status: 'error', error: String(error && error.message || error) });
        if (reqSig.isTimedOut()) {
          throw new Error(`模型响应超时（${Math.round(this.streamIdleMs / 1000)} 秒无数据），已中止本次请求。可重试，或调低思考强度 / 换模型。`);
        }
        if (error.name === 'AbortError' || error.code === 'ABORT_ERR' || reqSig.isUserAborted()) {
          return { content: '（请求已中断）', usage: this.usage };
        }
        if (isMaxTokensError(error)) {
          const next = this._shrinkMaxTokens(requestOptions.max_tokens);
          if (next > 0) {
            this._autoMaxTokensCap = next;
            if (hooks.onNotice) hooks.onNotice(`\n↪ 服务商不接受 max_tokens=${requestOptions.max_tokens}，自动调低为 ${next} 后重试…\n`);
            step--;
            continue;
          }
        }
        throw error;
      }

      // 处理流式响应
      let textContent = '';
      let reasoningContent = '';   // 推理模型的思考内容（不作为最终答案，仅展示/兜底）
      let toolCalls = [];
      let currentToolCall = null;
      let usageData = null;
      let finishReason = null;     // 结束原因：length 表示被 max_tokens 截断

      try {
        for await (const chunk of stream) {
          reqSig.touch();   // 收到数据就重置空闲计时
          // 检查是否被中断
          if ((hooks.signal && hooks.signal.aborted) || reqSig.isUserAborted()) {
            return { content: '（请求已中断）', usage: this.usage };
          }

          const delta = chunk.choices?.[0]?.delta;

          // 文本内容
          if (delta?.content) {
            textContent += delta.content;
            if (hooks.onText) hooks.onText(delta.content);
          }

          // 推理内容：DeepSeek-R1 用 reasoning_content，部分网关（如 OpenRouter）用 reasoning。
          // 单独收集并通过 onReasoning 展示，避免被当成「空响应」而提前结束回合。
          const reasoningDelta = delta?.reasoning_content ?? delta?.reasoning;
          if (reasoningDelta) {
            reasoningContent += reasoningDelta;
            if (hooks.onReasoning) hooks.onReasoning(reasoningDelta);
          }

          // 工具调用
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              if (tc.index !== undefined) {
                if (!toolCalls[tc.index]) {
                  toolCalls[tc.index] = {
                    id: tc.id || '',
                    type: 'function',
                    function: { name: '', arguments: '' }
                  };
                }
                if (tc.id) toolCalls[tc.index].id = tc.id;
                if (tc.function?.name) toolCalls[tc.index].function.name += tc.function.name;
                if (tc.function?.arguments) toolCalls[tc.index].function.arguments += tc.function.arguments;
              }
            }
          }

          // 结束原因（最后一个 chunk 带上）
          if (chunk.choices?.[0]?.finish_reason) {
            finishReason = chunk.choices[0].finish_reason;
          }

          // usage 信息
          if (chunk.usage) {
            usageData = chunk.usage;
          }
        }
      } catch (error) {
        if (reqSig.isTimedOut()) {
          throw new Error(`模型响应超时（${Math.round(this.streamIdleMs / 1000)} 秒无数据），已中止本次请求。可重试，或调低思考强度 / 换模型。`);
        }
        if (error.name === 'AbortError' || error.code === 'ABORT_ERR' || reqSig.isUserAborted()) {
          return { content: combinedText + '（请求已中断）', usage: this.usage };
        }
        throw error;
      } finally {
        reqSig.dispose();
      }

      // 更新 usage
      if (usageData) {
        this.usage.inputTokens += usageData.prompt_tokens || 0;
        this.usage.outputTokens += usageData.completion_tokens || 0;
        this.usage.totalTokens += usageData.total_tokens || 0;
        const costRes = this._trackCost({ inputTokens: usageData.prompt_tokens || 0, outputTokens: usageData.completion_tokens || 0, cachedTokens: usageData.prompt_tokens_details && usageData.prompt_tokens_details.cached_tokens || 0 });
        if (costRes.exceeded && hooks.onNotice) hooks.onNotice(`\n💰 已达到费用预算上限（${costRes.totalUSD.toFixed(2)} / ${costRes.budgetUSD.toFixed(2)} USD），本轮将停止。\n`);
      }
      if (endModelSpan) endModelSpan({ status: 'ok', inputTokens: usageData && usageData.prompt_tokens || 0, outputTokens: usageData && usageData.completion_tokens || 0, maxTokens: requestOptions.max_tokens, cachedTokens: usageData && usageData.prompt_tokens_details && usageData.prompt_tokens_details.cached_tokens || 0 });

      const truncated = finishReason === 'length';
      let droppedToolCalls = false;
      // 截断时工具调用参数可能不完整，丢弃这次调用让模型在续写里重新输出
      if (truncated && toolCalls.length > 0) {
        toolCalls = [];
        droppedToolCalls = true;
        if (hooks.onNotice) hooks.onNotice('\n⚠️ 工具调用参数被 max_tokens 截断，已丢弃不完整的调用并继续。');
      }

      // 注意：reasoning_content 只是思考过程，不能当成最终回答返回。
      // 如果模型这一步只产出了思考内容（content 为空且没有工具调用），
      // 必须自动继续请求，直到模型真正给出正文或工具调用，否则对话会静默中断。
      const finalText = textContent;

      // 构建消息对象
      const msg = {
        role: 'assistant',
        content: finalText || null
      };

      if (toolCalls.length > 0) {
        msg.tool_calls = toolCalls;
        // 规范化：有 tool_calls 时 content 必须是 null
        msg.content = null;
        // 推理续传：DeepSeek reasoner 等要求工具回合回传 reasoning_content；
        // 带思考内容的助手消息原样保留，模型才能接着上一段推理继续。
        if (reasoningContent) msg.reasoning_content = reasoningContent;
      }

      // 只有当助手消息真正有内容或工具调用时才写入历史。
      // 否则会往历史塞一条 content 和 tool_calls 都为空的助手消息，
      // 下一轮就会被接口拒绝：400 content or tool_calls must be set。
      const hasText = typeof msg.content === 'string' && msg.content.trim() !== '';
      const hasCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      if (hasText || hasCalls) {
        this.messages.push(msg);
      }

      // 被 max_tokens 截断且没有工具调用：自动续写，不再让用户手动输入「继续」
      if (truncated && toolCalls.length === 0) {
        combinedText += finalText;
        if (autoContinues < this.maxAutoContinue) {
          autoContinues++;
          if (hooks.onNotice) hooks.onNotice(`\n↪ 输出达到 max_tokens 上限，正在自动继续（${this._autoContinueProgress(autoContinues)}）…\n`);
          this.messages.push({ role: 'user', content: droppedToolCalls
            ? '上一条回复因长度限制被截断，工具调用参数不完整已被丢弃。请重新发起该工具调用；如果内容过大，请拆分成多次较小的调用（例如分段写入文件），不要重复已经输出的部分。'
            : '上一条回复因长度限制被截断。请从中断处直接继续输出剩余内容，不要重复已经输出的部分。' });
          step--;   // 自动续写不占用工具步数，直到模型完整输出
          continue;
        }
        if (hooks.onNotice) hooks.onNotice(`\n⚠️ 输出被 max_tokens 截断，已连续自动续写 ${this.maxAutoContinue} 次，本轮到此为止。可输入「继续」接着输出。`);
        return { content: combinedText || '（模型本轮未返回任何内容，可能是空响应或被中断，已跳过写入历史）', usage: this.usage };
      }

      // 如果没有工具调用，返回结果；空响应 / 只返回思考内容则自动继续，直到模型真正完成
      if (toolCalls.length === 0) {
        if (!String(finalText || '').trim() && emptyRetries < this.maxEmptyRetries) {
          emptyRetries++;
          const onlyThinking = String(reasoningContent || '').trim() !== '';
          if (hooks.onNotice) {
            const limit = Number.isFinite(this.maxEmptyRetries) ? `/${this.maxEmptyRetries}` : '';
            hooks.onNotice(onlyThinking
              ? `\n↪ 模型只返回了思考内容，正在自动继续（${emptyRetries}${limit}）…\n`
              : `\n↪ 模型本轮未返回内容，正在自动重试（${emptyRetries}${limit}）…\n`);
          }
          await this._sleep(300, hooks && hooks.signal);
          if (hooks.signal && hooks.signal.aborted) {
            return { content: combinedText + '（请求已中断）', usage: this.usage };
          }
          this.messages.push({ role: 'user', content: '上一条没有返回正文内容。请接着刚才的任务继续输出或调用工具，不要只输出思考过程。' });
          continue;
        }
        if (!String(finalText || '').trim() && hooks.onNotice) {
          hooks.onNotice('\n⚠️ 模型连续未返回内容，本轮已停止。可输入「继续」重试，或切换模型。');
        }
        return { content: (combinedText + finalText) || '（模型本轮未返回任何内容，可能是空响应或被中断，已跳过写入历史）', usage: this.usage };
      }

      // 一轮里的多个工具调用并行执行（确认框通过 serializeConfirm 排队，一次只弹一个）
      const toolMessages = [];
      const imageDataCache = new Map(); // 缓存图像数据，避免重复读取
      const confirmSerial = serializeConfirm(hooks.confirm);
      const toolCtx = Object.assign({}, this._ctx(hooks), { confirm: confirmSerial });
      const toolOutcomes = await mapWithConcurrency(toolCalls, this.maxParallelTools, async (call) => {
        let args = {};
        try { args = JSON.parse(call.function.arguments || '{}'); } catch (e) { args = {}; }
        const callId = call.id || call.function.name;
        if (hooks.onToolStart) hooks.onToolStart({ id: callId, name: call.function.name, args });
        const endSpan = this.logger && this.trace ? this.logger.startSpan(this.trace, 'tool.' + call.function.name, { tool: call.function.name }) : null;
        const callCtx = Object.assign({}, toolCtx, { _diffs: [] });
        let result;
        try {
          result = await executeTool(call.function.name, args, callCtx);
          if (endSpan) endSpan({ status: String(result).startsWith('❌') || String(result).startsWith('⛔') ? 'error' : 'ok' });
        } catch (e) {
          if (endSpan) endSpan({ status: 'error', error: String(e && e.message || e) });
          throw e;
        }
        if (hooks.onToolResult) hooks.onToolResult({ id: callId, name: call.function.name, result, diffs: callCtx._diffs.length ? callCtx._diffs : undefined });
        return { call, result };
      });

      for (const { call, result } of toolOutcomes) {
        // 处理图像结果 - OpenAI 需要特殊格式
        if (call.function.name === 'read_image') {
          try {
            const imageData = JSON.parse(result);
            if (imageData.type === 'image') {
              // 缓存图像数据供后续使用
              imageDataCache.set(call.id, imageData);
              // OpenAI: tool 消息返回文本确认，图像通过 user 消息传递
              toolMessages.push({ role: 'tool', tool_call_id: call.id, content: `已读取图像: ${imageData.path}` });
              continue;
            }
            if (imageData.type === 'media') {
              const m = { ok: true, kind: imageData.kind, mime: imageData.source && imageData.source.media_type, data: imageData.source && imageData.source.data, name: imageData.name, bytes: 0 };
              const part = media.toOpenAIPart(m);
              if (part) {
                imageDataCache.set(call.id, { path: imageData.path, part });
                toolMessages.push({ role: 'tool', tool_call_id: call.id, content: `已读取${imageData.kind}: ${imageData.path}` });
              } else {
                toolMessages.push({ role: 'tool', tool_call_id: call.id, content: media.unsupportedText(m, 'OpenAI 兼容') });
              }
              continue;
            }
          } catch (e) {
            // 不是 JSON 或解析失败，保持原样
          }
        }

        toolMessages.push({ role: 'tool', tool_call_id: call.id, content: this._capToolResult(result, call.function.name) });
      }

      // 添加所有 tool 消息
      this.messages.push(...toolMessages);

      // 如果有图像数据，通过 user 消息传递图像内容
      if (imageDataCache.size > 0) {
        const userContent = [];

        for (const [callId, imageData] of imageDataCache) {
          if (imageData.part) { userContent.push(imageData.part); continue; }
          userContent.push({
            type: 'image_url',
            image_url: {
              url: `data:${imageData.source.media_type};base64,${imageData.source.data}`
            }
          });
        }

        if (userContent.length > 0) {
          // 添加文本提示和图像
          userContent.unshift({ type: 'text', text: '这是你请求读取的图像：' });
          this.messages.push({ role: 'user', content: userContent });
        }
      }
    }
    if (hooks.onNotice) hooks.onNotice(`\n⚠️ 已达到最大步数上限（${this.maxSteps} 步），本轮自动停止。输入「继续」可接着执行剩余任务。`);
    return { content: `（已达到最大步数上限 ${this.maxSteps} 步，停止）`, usage: this.usage };
  }

  async _runAnthropic(userMessage, hooks) {
    this.messages.push({ role: 'user', content: userMessage });
    const tools = toAnthropicTools(this._mcpSchemas()).filter(t => !this.allowedTools || !this.allowedTools.length || this.allowedTools.includes(t.name));
    let combinedText = '';
    let autoContinues = 0;
    let emptyRetries = 0;

    for (let step = 0; step < this.maxSteps; step++) {
      const inboxMsg = this._drainSubagentInbox();
      if (inboxMsg) {
        this.messages.push({ role: 'user', content: inboxMsg });
        if (hooks.onNotice) hooks.onNotice('\n📬 已合并后台子 Agent 完成通知\n');
      }
      const thinkBudget = this.reasoningEffort !== 'off' ? ((REASONING_META[this.reasoningEffort] || REASONING_META.medium).budget || 0) : 0;
      const requestOptions = {
        model: this.model,
        max_tokens: this._maxTokensFor(thinkBudget),
        system: this.systemPrompt,
        tools,
        messages: this.messages
      };
      // 提示缓存：system / 最后一个工具 / 最后一条消息打上 cache_control，降低重复前缀成本
      if (this.promptCaching) {
        const cached = applyAnthropicCache(requestOptions.system, requestOptions.tools, requestOptions.messages);
        requestOptions.system = cached.system;
        requestOptions.tools = cached.tools;
        requestOptions.messages = cached.messages;
      }
      // 思考强度：Anthropic 用 extended thinking（budget_tokens 必须小于 max_tokens）
      if (thinkBudget > 0 && thinkBudget < requestOptions.max_tokens) {
        requestOptions.thinking = { type: 'enabled', budget_tokens: thinkBudget };
      }

      // 组合信号：用户中断 + 空闲/整体超时
      const reqSig = this._makeRequestSignal(hooks);
      requestOptions.signal = reqSig.signal;

      let resp;
      const endModelSpan = this.logger && this.trace ? this.logger.startSpan(this.trace, 'model.anthropic', { model: this.model, step }) : null;
      try {
        resp = await withRetry(
          () => this._createWithReasoningFallback((opts) => this.client.messages.create(opts), requestOptions),
          {
            retries: this.retry.retries, baseDelayMs: this.retry.baseDelayMs, maxDelayMs: this.retry.maxDelayMs,
            signal: reqSig.signal,
            onRetry: (info) => { if (hooks.onNotice) hooks.onNotice(`\n↻ 请求失败（${info.error && info.error.status || info.error && info.error.message || '网络错误'}），${Math.round(info.delay / 1000)} 秒后重试（第 ${info.attempt}/${this.retry.retries} 次）…\n`); }
          }
        );
      } catch (error) {
        reqSig.dispose();
        if (endModelSpan) endModelSpan({ status: 'error', error: String(error && error.message || error) });
        if (reqSig.isTimedOut()) {
          throw new Error(`模型响应超时（${Math.round(this.streamIdleMs / 1000)} 秒无响应），已中止本次请求。可重试，或调低思考强度 / 换模型。`);
        }
        if (error.name === 'AbortError' || error.code === 'ABORT_ERR' || reqSig.isUserAborted()) {
          return { content: combinedText + '（请求已中断）', usage: this.usage };
        }
        if (isMaxTokensError(error)) {
          const next = this._shrinkMaxTokens(requestOptions.max_tokens);
          if (next > 0) {
            this._autoMaxTokensCap = next;
            if (hooks.onNotice) hooks.onNotice(`\n↪ 服务商不接受 max_tokens=${requestOptions.max_tokens}，自动调低为 ${next} 后重试…\n`);
            step--;
            continue;
          }
        }
        throw error;
      }
      reqSig.dispose();
      if (resp.usage) {
        this.usage.inputTokens += resp.usage.input_tokens || 0;
        this.usage.outputTokens += resp.usage.output_tokens || 0;
        this.usage.totalTokens += (resp.usage.input_tokens || 0) + (resp.usage.output_tokens || 0);
        const costRes = this._trackCost({ inputTokens: resp.usage.input_tokens || 0, outputTokens: resp.usage.output_tokens || 0, cachedTokens: resp.usage.cache_read_input_tokens || 0 });
        if (costRes.exceeded && hooks.onNotice) hooks.onNotice(`\n💰 已达到费用预算上限（${costRes.totalUSD.toFixed(2)} / ${costRes.budgetUSD.toFixed(2)} USD），本轮将停止。\n`);
      }
      if (endModelSpan) endModelSpan({ status: 'ok', inputTokens: resp.usage && resp.usage.input_tokens || 0, outputTokens: resp.usage && resp.usage.output_tokens || 0, cacheReadTokens: resp.usage && resp.usage.cache_read_input_tokens || 0, cacheWriteTokens: resp.usage && resp.usage.cache_creation_input_tokens || 0, maxTokens: requestOptions.max_tokens });

      // 收集文字块和工具请求块（thinking 块通过 onReasoning 展示，原样留在历史里供工具回合回传）
      const toolUses = [];
      let textOut = '';
      let hadThinking = false;
      for (const block of resp.content) {
        if (block.type === 'text') textOut += block.text;
        else if (block.type === 'thinking') {
          if (block.thinking) hadThinking = true;
          if (block.thinking && hooks.onReasoning) hooks.onReasoning(block.thinking);
        }
        else if (block.type === 'tool_use') toolUses.push(block);
      }
      const truncated = resp.stop_reason === 'max_tokens';
      // 截断时 tool_use 参数可能不完整：丢弃这些块，只保留文本/思考块写入历史
      let contentToPush = Array.isArray(resp.content) ? resp.content : [];
      // 推理续传：保留 thinking 块（含 signature）供工具回合回传；显式关闭时剔除以节省上下文
      if (this.preserveReasoning === false) contentToPush = contentToPush.filter(b => b && b.type !== 'thinking' && b.type !== 'redacted_thinking');
      let droppedToolCalls = false;
      if (truncated && toolUses.length > 0) {
        toolUses.length = 0;
        droppedToolCalls = true;
        contentToPush = contentToPush.filter(b => b && b.type !== 'tool_use');
        if (hooks.onNotice) hooks.onNotice('\n⚠️ 工具调用参数被 max_tokens 截断，已丢弃不完整的调用并继续。');
      }
      // 只有当返回了内容块时才写入历史，避免空 content 数组污染历史导致后续 400
      if (contentToPush.length > 0) {
        this.messages.push({ role: 'assistant', content: contentToPush });
      }
      if (textOut && hooks.onText) hooks.onText(textOut);

      // 安全策略拒绝（Fable 5 / Opus 5 等：HTTP 200 但 stop_reason=refusal），
      // 明确告知用户原因，而不是安静地空结束
      if (resp.stop_reason === 'refusal') {
        const detail = resp.stop_details?.explanation
          || (resp.stop_details?.category ? `类别：${resp.stop_details.category}` : '');
        const suffix = detail ? `：${detail}` : '';
        if (hooks.onNotice) hooks.onNotice(`\n⛔ 模型拒绝了本次请求（stop_reason=refusal）${suffix}`);
        return { content: textOut || `（请求被安全策略拒绝${suffix}）`, usage: this.usage };
      }

      // 中标安全策略拒绝（已在上面处理）；输出被 max_tokens 截断且无工具调用：自动续写
      if (truncated && toolUses.length === 0) {
        combinedText += textOut;
        if (autoContinues < this.maxAutoContinue) {
          autoContinues++;
          if (hooks.onNotice) hooks.onNotice(`\n↪ 输出达到 max_tokens 上限，正在自动继续（${this._autoContinueProgress(autoContinues)}）…\n`);
          this.messages.push({ role: 'user', content: droppedToolCalls
            ? '上一条回复因长度限制被截断，工具调用参数不完整已被丢弃。请重新发起该工具调用；如果内容过大，请拆分成多次较小的调用（例如分段写入文件），不要重复已经输出的部分。'
            : '上一条回复因长度限制被截断。请从中断处直接继续输出剩余内容，不要重复已经输出的部分。' });
          step--;   // 自动续写不占用工具步数，直到模型完整输出
          continue;
        }
        if (hooks.onNotice) hooks.onNotice(`\n⚠️ 输出被 max_tokens 截断，已连续自动续写 ${this.maxAutoContinue} 次，本轮到此为止。可输入「继续」接着输出。`);
        return { content: combinedText, usage: this.usage };
      }

      if (toolUses.length === 0 || resp.stop_reason !== 'tool_use') {
        if (!String(textOut || '').trim() && emptyRetries < this.maxEmptyRetries) {
          emptyRetries++;
          if (hooks.onNotice) {
            const limit = Number.isFinite(this.maxEmptyRetries) ? `/${this.maxEmptyRetries}` : '';
            hooks.onNotice(hadThinking
              ? `\n↪ 模型只返回了思考内容，正在自动继续（${emptyRetries}${limit}）…\n`
              : `\n↪ 模型本轮未返回内容，正在自动重试（${emptyRetries}${limit}）…\n`);
          }
          await this._sleep(300, hooks && hooks.signal);
          if (hooks.signal && hooks.signal.aborted) {
            return { content: combinedText + '（请求已中断）', usage: this.usage };
          }
          this.messages.push({ role: 'user', content: '上一条没有返回正文内容。请接着刚才的任务继续输出或调用工具，不要只输出思考过程。' });
          continue;
        }
        if (!String(textOut || '').trim() && hooks.onNotice) {
          hooks.onNotice('\n⚠️ 模型连续未返回内容，本轮已停止。可输入「继续」重试，或切换模型。');
        }
        return { content: combinedText + textOut, usage: this.usage };
      }

      // 一轮里的多个工具调用并行执行（确认框串行排队）
      const toolResults = [];
      const confirmSerial = serializeConfirm(hooks.confirm);
      const toolCtx = Object.assign({}, this._ctx(hooks), { confirm: confirmSerial });
      const toolOutcomes = await mapWithConcurrency(toolUses, this.maxParallelTools, async (tu) => {
        const callId = tu.id || tu.name;
        if (hooks.onToolStart) hooks.onToolStart({ id: callId, name: tu.name, args: tu.input });
        const endSpan = this.logger && this.trace ? this.logger.startSpan(this.trace, 'tool.' + tu.name, { tool: tu.name }) : null;
        const callCtx = Object.assign({}, toolCtx, { _diffs: [] });
        let result;
        try {
          result = await executeTool(tu.name, tu.input || {}, callCtx);
          if (endSpan) endSpan({ status: String(result).startsWith('❌') || String(result).startsWith('⛔') ? 'error' : 'ok' });
        } catch (e) {
          if (endSpan) endSpan({ status: 'error', error: String(e && e.message || e) });
          throw e;
        }
        if (hooks.onToolResult) hooks.onToolResult({ id: callId, name: tu.name, result, diffs: callCtx._diffs.length ? callCtx._diffs : undefined });
        return { tu, result };
      });

      for (const { tu, result } of toolOutcomes) {
        // 处理图像结果 - Anthropic 原生支持
        let toolContent = this._capToolResult(result, tu.name);
        if (tu.name === 'read_image') {
          try {
            const imageData = JSON.parse(result);
            if (imageData.type === 'image') {
              // Anthropic 接受数组格式，包含文本和图像
              toolResults.push({
                type: 'tool_result',
                tool_use_id: tu.id,
                content: [
                  { type: 'text', text: `已读取图像: ${imageData.path}` },
                  { type: 'image', source: imageData.source }
                ]
              });
              continue;
            }
            if (imageData.type === 'media') {
              const m = { ok: true, kind: imageData.kind, mime: imageData.source && imageData.source.media_type, data: imageData.source && imageData.source.data, name: imageData.name, bytes: 0 };
              const part = media.toAnthropicPart(m);
              if (part) {
                toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: [{ type: 'text', text: `已读取${imageData.kind}: ${imageData.path}` }, part] });
              } else {
                toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: media.unsupportedText(m, 'Anthropic') });
              }
              continue;
            }
          } catch (e) {
            // 不是 JSON 或解析失败，保持原样
          }
        }

        toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: toolContent });
      }
      this.messages.push({ role: 'user', content: toolResults });
    }
    if (hooks.onNotice) hooks.onNotice(`\n⚠️ 已达到最大步数上限（${this.maxSteps} 步），本轮自动停止。输入「继续」可接着执行剩余任务。`);
    return { content: `（已达到最大步数上限 ${this.maxSteps} 步，停止）`, usage: this.usage };
  }


  /** OpenAI Responses API（/responses）主循环：config.protocol = 'responses' 时启用 */
  async _runResponses(userMessage, hooks) {
    this.messages.push({ role: 'user', content: userMessage });
    const tools = toOpenAITools(this._mcpSchemas()).filter(t => !this.allowedTools || !this.allowedTools.length || this.allowedTools.includes(t.function.name));
    let combinedText = '';
    for (let step = 0; step < this.maxSteps; step++) {
      const inboxMsg = this._drainSubagentInbox();
      if (inboxMsg) {
        this.messages.push({ role: 'user', content: inboxMsg });
        if (hooks.onNotice) hooks.onNotice('\n📬 已合并后台子 Agent 完成通知\n');
      }
      if (this.cost && this.cost.exceeded()) {
        if (hooks.onNotice) hooks.onNotice('\n💰 已达到费用预算上限，本轮停止。\n');
        return { content: combinedText || '（已达到费用预算上限，停止）', usage: this.usage, budgetExceeded: true };
      }
      this._sanitizeOpenAIMessages();
      const reqSig = this._makeRequestSignal(hooks);
      const endModelSpan = this.logger && this.trace ? this.logger.startSpan(this.trace, 'model.responses', { model: this.model, step }) : null;
      let r;
      try {
        const baseUrl = normalizeBaseUrl(this.config.baseUrl, 'openai') || 'https://api.openai.com/v1';
        r = await withRetry(() => streamResponses({
          apiKey: this.config.apiKey,
          baseUrl,
          model: this.model,
          messages: this.messages,
          tools,
          max_tokens: this._maxTokensFor(0),
          reasoning_effort: this.reasoningEffort,
          stream: true,
          signal: reqSig.signal,
          onEvent: (inc) => {
            reqSig.touch();
            if (inc.type === 'text' && hooks.onText) hooks.onText(inc.delta);
            if (inc.type === 'reasoning' && hooks.onReasoning) hooks.onReasoning(inc.delta);
          }
        }), { retries: this.retry.retries, baseDelayMs: this.retry.baseDelayMs, maxDelayMs: this.retry.maxDelayMs, signal: reqSig.signal });
      } catch (error) {
        reqSig.dispose();
        if (endModelSpan) endModelSpan({ status: 'error', error: String(error && error.message || error) });
        if (reqSig.isTimedOut()) throw new Error(`模型响应超时（${Math.round(this.streamIdleMs / 1000)} 秒无数据），已中止本次请求。`);
        if (error.name === 'AbortError' || error.code === 'ABORT_ERR' || reqSig.isUserAborted()) return { content: combinedText + '（请求已中断）', usage: this.usage };
        throw error;
      }
      reqSig.dispose();
      if (r.usage) {
        this.usage.inputTokens += r.usage.inputTokens || 0;
        this.usage.outputTokens += r.usage.outputTokens || 0;
        this.usage.totalTokens += r.usage.totalTokens || 0;
        const costRes = this._trackCost(r.usage);
        if (costRes.exceeded && hooks.onNotice) hooks.onNotice(`\n💰 已达到费用预算上限（${costRes.totalUSD.toFixed(2)} / ${costRes.budgetUSD.toFixed(2)} USD）。\n`);
      }
      if (endModelSpan) endModelSpan({ status: 'ok', inputTokens: r.usage && r.usage.inputTokens || 0, outputTokens: r.usage && r.usage.outputTokens || 0, cachedTokens: r.usage && r.usage.cachedTokens || 0 });
      const toolCalls = r.toolCalls || [];
      if (r.text) combinedText += r.text;
      const msg = { role: 'assistant', content: toolCalls.length ? null : (r.text || null) };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      const hasText = typeof msg.content === 'string' && msg.content.trim() !== '';
      if (hasText || toolCalls.length) this.messages.push(msg);
      if (!toolCalls.length) {
        if (!String(r.text || '').trim() && hooks.onNotice) hooks.onNotice('\n⚠️ 模型未返回内容。\n');
        return { content: combinedText || '（模型本轮未返回任何内容）', usage: this.usage };
      }
      const toolMessages = [];
      const imageParts = [];
      const confirmSerial = serializeConfirm(hooks.confirm);
      const toolCtx = Object.assign({}, this._ctx(hooks), { confirm: confirmSerial });
      const outcomes = await mapWithConcurrency(toolCalls, this.maxParallelTools, async (call) => {
        let args = {};
        try { args = JSON.parse(call.function.arguments || '{}'); } catch (e) { args = {}; }
        if (hooks.onToolStart) hooks.onToolStart({ id: call.id, name: call.function.name, args });
        const endSpan = this.logger && this.trace ? this.logger.startSpan(this.trace, 'tool.' + call.function.name, { tool: call.function.name }) : null;
        const callCtx = Object.assign({}, toolCtx, { _diffs: [] });
        let result;
        try {
          result = await executeTool(call.function.name, args, callCtx);
          if (endSpan) endSpan({ status: String(result).startsWith('❌') || String(result).startsWith('⛔') ? 'error' : 'ok' });
        } catch (e) {
          if (endSpan) endSpan({ status: 'error', error: String(e && e.message || e) });
          throw e;
        }
        if (hooks.onToolResult) hooks.onToolResult({ id: call.id, name: call.function.name, result, diffs: callCtx._diffs.length ? callCtx._diffs : undefined });
        return { call, result };
      });
      for (const { call, result } of outcomes) {
        if (call.function.name === 'read_image') {
          try {
            const d = JSON.parse(result);
            if ((d.type === 'image' || d.type === 'media') && d.source && d.source.data) {
              imageParts.push({ type: 'image_url', image_url: { url: `data:${d.source.media_type};base64,${d.source.data}` } });
              toolMessages.push({ role: 'tool', tool_call_id: call.id, content: `已读取图像: ${d.path}` });
              continue;
            }
          } catch (e) { /* 非图像结果 */ }
        }
        toolMessages.push({ role: 'tool', tool_call_id: call.id, content: this._capToolResult(result, call.function.name) });
      }
      this.messages.push(...toolMessages);
      if (imageParts.length) this.messages.push({ role: 'user', content: [{ type: 'text', text: '这是你请求读取的图像：' }, ...imageParts] });
    }
    if (hooks.onNotice) hooks.onNotice(`\n⚠️ 已达到最大步数上限（${this.maxSteps} 步），本轮自动停止。\n`);
    return { content: `（已达到最大步数上限 ${this.maxSteps} 步，停止）`, usage: this.usage };
  }

  clear() {
    this.messages = this.type === 'anthropic' ? [] : [{ role: 'system', content: this.systemPrompt }];
  }

  /**
   * 重建 system prompt 并同步到已固化的历史消息：
   * - Anthropic：system 每次请求现取（见 _runAnthropic），改完即生效。
   * - OpenAI：system 固化在 messages[0]，这里同步改写（后续 clear() 也会用新 prompt 重播）。
   */
  _syncSystemPrompt() {
    this.systemPrompt = buildSystemPrompt(this.model, this.skills, this.styleId, { mode: this.mode, agentsMd: this.agentsMd, memory: this.memoryEnabled ? this.memory : null });
    if (this.type !== 'anthropic' && this.messages.length > 0 && this.messages[0].role === 'system') {
      this.messages[0].content = this.systemPrompt;
    }
  }

  /** 会话中热更新运行模式（default / auto / plan） */
  setMode(id) {
    this.mode = normalizeMode(id);
    this._syncSystemPrompt();
    return this.mode;
  }

  /** 热更新项目规范（AGENTS.md 内容变化后调用） */
  setAgentsMd(agentsMd) {
    this.agentsMd = agentsMd || { files: [], text: '', chars: 0 };
    this._syncSystemPrompt();
    return this.agentsMd;
  }

  /** 估算当前上下文（system 提示 + 全部消息）的 token 数 */
  contextTokens() {
    return estimateTokens(this.messages, this.systemPrompt, this.model);
  }

  /**
   * 上下文压缩：让模型把当前历史压成结构化摘要，并用「摘要用户消息 + 助手确认」替换旧历史。
   * 手动 /compact 与自动压缩（超过阈值）共用。压缩请求本身不走工具、不流式。
   * @returns {Promise<{summary:string, usage:object, beforeTokens:number, afterTokens:number, beforeMessages:number, afterMessages:number}>}
   */
  async compact(hooks = {}) {
    await this._ensureClient();
    const beforeTokens = this.contextTokens();
    const beforeMessages = this.messages.length;
    // 语言自适应：英文对话用英文摘要指令与摘要包装
    const lang = detectTranscriptLanguage(this.messages);
    // 保留最近一段「完整对话尾部」（从普通用户消息开始）不参与摘要，摘要之后原样接回
    let tail = this.compactKeepRecent > 0 ? safeTail(this.messages, this.compactKeepRecent) : [];
    let head = tail.length ? this.messages.slice(0, this.messages.length - tail.length) : this.messages;
    // 头部至少要有可概括的对话（一条普通用户消息 + 后续内容），否则整段一起摘要
    if (!head.some(m => isPlainUserMessage(m))) { head = this.messages; tail = []; }
    // 尾部不能占掉全部非 system 消息（否则没有东西可压缩）
    if (tail.length && !head.some(m => m && m.role !== 'system')) { head = this.messages; tail = []; }
    let prompt = buildSummaryPrompt(head, { lang });
    const signal = hooks && hooks.signal;
    // PreCompact hook：可取消本次压缩，或用 additionalContext 补充摘要要求
    if (this.hooksEnabled) {
      const pre = await fireHooks(this.hooksConfig, 'PreCompact', { trigger: hooks.trigger || 'manual', tokens: beforeTokens, messages: beforeMessages, cwd: this.rootDir }, { cwd: this.rootDir });
      if (pre.blocked) throw new Error(`上下文压缩被 PreCompact hook 拦截：${pre.reason}`);
      if (pre.contexts && pre.contexts.length) prompt += '\n\n【PreCompact hook 附加要求】\n' + pre.contexts.join('\n');
    }
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let summary = '';

    if (this.type === 'anthropic') {
      const resp = await this.client.messages.create({
        model: this.model,
        max_tokens: this._maxTokensFor(0),
        system: summarizerSystemPrompt(lang),
        messages: [{ role: 'user', content: prompt }]
      }, signal ? { signal } : undefined);
      for (const block of (resp && resp.content) || []) {
        if (block && block.type === 'text') summary += block.text || '';
      }
      if (resp && resp.usage) {
        usage.inputTokens += resp.usage.input_tokens || 0;
        usage.outputTokens += resp.usage.output_tokens || 0;
        usage.totalTokens += (resp.usage.input_tokens || 0) + (resp.usage.output_tokens || 0);
      }
    } else {
      const resp = await this.client.chat.completions.create({
        model: this.model,
        messages: [
          { role: 'system', content: summarizerSystemPrompt(lang) },
          { role: 'user', content: prompt }
        ],
        max_tokens: this._maxTokensFor(0),
        stream: false
      }, signal ? { signal } : undefined);
      const msg = resp && resp.choices && resp.choices[0] && resp.choices[0].message;
      summary = (msg && msg.content) || '';
      if (resp && resp.usage) {
        usage.inputTokens += resp.usage.prompt_tokens || 0;
        usage.outputTokens += resp.usage.completion_tokens || 0;
        usage.totalTokens += resp.usage.total_tokens || 0;
      }
    }

    summary = String(summary || '').trim();
    if (!summary) throw new Error('上下文压缩失败：模型没有返回摘要内容');

    this.usage.inputTokens += usage.inputTokens || 0;
    this.usage.outputTokens += usage.outputTokens || 0;
    this.usage.totalTokens += usage.totalTokens || 0;

    this.messages = buildCompactedMessages(summary, this.type, this.systemPrompt, {
      recentMessages: tail,
      pinned: buildPinnedState({ todos: this.todos, changedFiles: this._changedFiles() }, lang),
      lang
    });
    this.compactionCount = (this.compactionCount || 0) + 1;
    const afterTokens = this.contextTokens();
    return {
      summary,
      usage,
      beforeTokens,
      afterTokens,
      beforeMessages,
      afterMessages: this.messages.length,
      keptRecent: tail.length,
      lang
    };
  }

  /** 本会话已修改的文件列表（来自备份会话记录） */
  _changedFiles() {
    const entries = (this.backupSession && Array.isArray(this.backupSession.entries)) ? this.backupSession.entries : [];
    const out = [];
    for (const e of entries) {
      if (!e) continue;
      const rel = e.rel || (e.path ? path.relative(this.rootDir, e.path) : '');
      if (rel) out.push(String(rel).replace(/\\/g, '/'));
    }
    return out;
  }

  /**
   * 兜底压缩（摘要器不可用 / 调用失败时）：不调用模型，直接丢弃较旧的对话消息，
   * 只保留 system 提示 + 最近的安全尾部，避免上下文爆掉。
   * @returns {{dropped:number, beforeTokens:number, afterTokens:number, beforeMessages:number, afterMessages:number}}
   */
  compactFallback(hooks = {}) {
    const beforeMessages = this.messages.length;
    const keepRecent = this.compactKeepRecent > 0 ? this.compactKeepRecent : 4;
    const r = fallbackDropOldest(this.messages, { keepRecent: Math.max(keepRecent, 4), model: this.model });
    this.messages = r.messages;
    this.compactionCount = (this.compactionCount || 0) + 1;
    return {
      dropped: r.dropped,
      beforeTokens: r.beforeTokens,
      afterTokens: r.afterTokens,
      beforeMessages,
      afterMessages: this.messages.length
    };
  }

  /** 单个工具结果进入上下文前的长度保护：超长时保留头尾、中间截断 */
  _capToolResult(text, name) {
    const limit = this.toolResultMaxChars;
    const s = typeof text === 'string' ? text : String(text == null ? '' : text);
    if (!limit || limit <= 0 || s.length <= limit) return s;
    const note = `\n... [工具${name ? ' ' + name + ' ' : ''}结果过长，已截断：原长 ${s.length} 字符，仅保留开头与结尾；需要细节请重新调用工具并缩小范围] ...\n`;
    const remain = Math.max(0, limit - note.length);
    const headLen = Math.floor(remain * 0.7);
    const tailLen = Math.max(0, remain - headLen);
    return s.slice(0, headLen) + note + (tailLen ? s.slice(-tailLen) : '');
  }

  /** 会话中热更新技能表 */
  setSkills(skills) {
    this.skills = Array.isArray(skills) ? skills : [];
    this._syncSystemPrompt();
  }

  /** 会话中热更新表达风格（只影响提示词末尾的风格段落） */
  setStyle(id) {
    this.styleId = id || DEFAULT_STYLE;
    this._syncSystemPrompt();
  }

  /** 会话中热更新思考强度（off / low / medium / high / max） */
  setReasoningEffort(level) {
    this.reasoningEffort = normalizeReasoningEffort(level);
    return this.reasoningEffort;
  }

  /** 局部压缩：只截断较早的大体积工具输出，保留对话主线（返回前后 token 估算） */
  compactPartial(opts = {}) {
    const r = partialCompactMessages(this.messages, Object.assign({ model: this.model }, opts));
    this.messages = r.messages;
    this.partialCompactions = (this.partialCompactions || 0) + 1;
    return r;
  }

  /** 判断是否为普通用户消息（排除 Anthropic 的 tool_result 消息） */
  _isPlainUserMessage(m) {
    if (!m || m.role !== 'user') return false;
    if (typeof m.content === 'string') return true;
    if (Array.isArray(m.content)) return m.content.every(b => b && typeof b === 'object' && ['text', 'image', 'image_url', 'document', 'file', 'input_audio'].includes(b.type));
    return false;
  }

  /** 最后一条普通用户消息的下标（找不到返回 -1） */
  lastUserIndex() {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this._isPlainUserMessage(this.messages[i])) return i;
    }
    return -1;
  }

  /** 最后一条普通用户消息的文本 */
  lastUserText() {
    const i = this.lastUserIndex();
    if (i < 0) return '';
    const c = this.messages[i].content;
    if (typeof c === 'string') return c;
    return c.filter(b => b && b.type === 'text').map(b => b.text || '').join('\n');
  }

  /**
   * 编辑最后一条用户消息并截断其后的全部历史（用于「编辑并重跑」）。
   * 不传 newText 时只返回下标，不改动历史。
   */
  editLastUser(newText) {
    const i = this.lastUserIndex();
    if (i < 0) return -1;
    if (newText !== undefined) {
      this.messages[i] = Object.assign({}, this.messages[i], { content: String(newText) });
      this.messages = this.messages.slice(0, i + 1);
    }
    return i;
  }

  /** 会话分叉：复制当前上下文生成一个独立 Agent（后续消息互不影响） */
  fork(overrides = {}) {
    const todosCopy = this.todos.map(t => Object.assign({}, t));
    const cfg = Object.assign({}, this.config, overrides, {
      readFiles: new Set(this.readFiles),
      todos: todosCopy,
      sessionState: { todos: todosCopy, memoryNotes: (this.sessionState.memoryNotes || []).slice() },
      memory: this.memory,
      mcp: this.mcp,
      logger: this.logger
    });
    delete cfg.client;
    delete cfg.messages;
    const child = new Agent(cfg);
    child.messages = JSON.parse(JSON.stringify(this.messages));
    child.usage = Object.assign({}, this.usage);
    child.skills = this.skills;
    child.styleId = this.styleId;
    child.mode = this.mode;
    child.agentsMd = this.agentsMd;
    child.reasoningEffort = this.reasoningEffort;
    child.backupSession = this.backupSession;
    child.trace = this.trace;
    child._syncSystemPrompt();
    return child;
  }

  /** 重新读取长期记忆并刷新系统提示 */
  refreshMemory() {
    this.memory = loadMemories(this.rootDir);
    this._syncSystemPrompt();
    return this.memory;
  }

  /** 热更新权限规则（allow/deny/ask） */
  setPermissions(permissions) {
    this.permissions = permissions || null;
    return this.permissions;
  }

  /** 热更新 hooks 配置 */
  /** 热重载插件：重新读取已启用插件导出的工具与 hooks（/plugin 切换启用状态后调用） */
  reloadPlugins() {
    this.customTools = loadCustomTools(this.rootDir);
    this.hooksConfig = loadHookConfig(this.config, this.rootDir);
    try {
      const ps = require('./marketplace').loadPlugins(this.rootDir);
      return ps.map(p => p.name + '（工具 ' + p.tools.length + '）').join('、');
    } catch (e) { return ''; }
  }

  setHooks(hooksConfig) {
    this.hooksConfig = hooksConfig || {};
    return this.hooksConfig;
  }

  /** 当前任务清单 */
  getTodos() {
    return this.todos;
  }

  /**
   * 带思考参数的请求失败兜底：部分站点不认 reasoning_effort / thinking 参数会返回 400，
   * 此时去掉思考参数重试一次，避免用户开了思考强度反而完全不能用。
   */
  async _createWithReasoningFallback(createFn, requestOptions) {
    try {
      return await createFn(requestOptions);
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) throw error;
      const hasReasoning = !!requestOptions.reasoning_effort || !!requestOptions.thinking;
      if (!hasReasoning) throw error;
      const status = (error && (error.status || error.statusCode)) || (error && error.response && error.response.status);
      const msg = String((error && error.message) || '');
      const mentionsParam = /reasoning_effort|thinking|budget_tokens|enable_thinking/i.test(msg)
        || (/unknown|unrecognized|unsupported|unexpected|invalid/i.test(msg) && /param|field|argument|parameter/i.test(msg));
      if (status !== 400 || !mentionsParam) throw error;
      const clean = Object.assign({}, requestOptions);
      delete clean.reasoning_effort;
      delete clean.thinking;
      return await createFn(clean);
    }
  }
}

Agent.buildSystemPrompt = buildSystemPrompt;
module.exports = Agent;

/**
 * Agent - 带工具调用的对话循环（类似 Claude Code 的 agentic loop）
 * 模型输出 tool_calls → 本地执行工具 → 把结果回灌 → 反复，直到模型给出最终回答。
 * 同时支持 OpenAI 兼容接口（function calling）和 Anthropic（tool_use）。
 */

const OpenAI = require('openai');
const Anthropic = require('@anthropic-ai/sdk');
const { DEFAULT_STYLE } = require('./styles');
const { normalizeReasoningEffort, REASONING_META } = require('./reasoning');
const { normalizeMode } = require('./modes');
const { loadAgentsMd } = require('./agents-md');
const { createBackupSession } = require('./backups');
const {
  estimateTokens, buildSummaryPrompt, buildCompactedMessages, partialCompactMessages,
  detectTranscriptLanguage, safeTail, isPlainUserMessage, buildPinnedState, fallbackDropOldest, summarizerSystemPrompt
} = require('./context-compact');
const { computeMaxTokens, normalizeOutputOverride, getModelLimits, MIN_OUTPUT } = require('./model-limits');
const { resolveProvider } = require('./providers');
const { loadHookConfig, runHooks, fireHooks } = require('./hooks');
const { routeModel } = require('./model-router');
const { loadMemories } = require('./memory');
const { defaultLogger } = require('./logger');
const media = require('./media');
const path = require('path');
const { createSandbox } = require('./sandbox');
const { createCheckpointStore } = require('./checkpoints');
const { resolveToolProfile } = require('./tool-profile');
const { getSubagent, buildSubagentPrompt } = require('./subagents');
const { loadCustomTools, customToolSchemas } = require('./custom-tools');
const { collectDiagnostics, effectiveServers } = require('./lsp-client');
const { CostTracker } = require('./cost');
const { createScheduler } = require('./task-scheduler');
const {
  normalizePermissionMode, DEFAULT_MAX_STEPS, buildSystemPrompt, normalizeBaseUrl
} = require('./agent-prompt');
const { runOpenAI, runAnthropic, runResponses } = require('./agent-runners');
const { TOOL_SCHEMAS } = require('./agent-tools');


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
    // 空响应/只返回思考内容时自动继续：默认最多重试 3 次（可用 config.maxEmptyRetries 或 APICODE_MAX_EMPTY_RETRIES 覆盖），
    // 避免中转站连续返回空包时无限循环刷额度
    this.maxEmptyRetries = (() => {
      const raw = config.maxEmptyRetries;
      if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw))) return Math.max(0, Math.floor(Number(raw)));
      const envRaw = process.env.APICODE_MAX_EMPTY_RETRIES;
      if (envRaw !== undefined && envRaw !== '' && Number.isFinite(Number(envRaw))) return Math.max(0, Math.floor(Number(envRaw)));
      return 3;
    })();
    // 流式响应空闲超时（毫秒）：超过该时间没有收到任何数据就中止请求，避免界面永远「思考中」
    this.streamIdleMs = Number(config.streamIdleMs) > 0 ? Number(config.streamIdleMs) : 120000;
    // 输出被 max_tokens 截断时自动续写的次数：默认最多 5 次（可用 config.maxAutoContinue 或 APICODE_MAX_AUTO_CONTINUE 覆盖），
    // 避免模型 / 中转站反复截断时无限续写
    this.maxAutoContinue = (() => {
      const raw = config.maxAutoContinue;
      if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw))) return Math.max(0, Math.floor(Number(raw)));
      const envRaw = process.env.APICODE_MAX_AUTO_CONTINUE;
      if (envRaw !== undefined && envRaw !== '' && Number.isFinite(Number(envRaw))) return Math.max(0, Math.floor(Number(envRaw)));
      return 5;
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
    // 工具配置档：默认只暴露核心工具（读/写/改/搜/终端/子任务），其余按需启用（见 tool-profile.js）
    this.toolProfile = config.toolProfile || process.env.APICODE_TOOL_PROFILE || 'core';
    this.enabledTools = Array.isArray(config.enabledTools) ? config.enabledTools : (config.enabledTools ? String(config.enabledTools).split(/[\s,]+/) : []);
    this._profileAllowed = resolveToolProfile({ toolProfile: this.toolProfile, enabledTools: this.enabledTools, allowedTools: this.allowedTools });
    this._extraToolNames = new Set();
    this.cost = config.cost || new CostTracker({ budgetUSD: config.budgetUSD || config.maxCostUSD || 0, pricing: config.pricing });
    this.retry = Object.assign({ retries: 3, baseDelayMs: 500 }, config.retry || {});
    this.protocol = String(config.protocol || config.apiFormat || '').toLowerCase();

    // 动态生成系统提示（模型名 + AGENTS.md 规范 + 运行模式 + 本机技能索引 + 长期记忆 + 表达风格）
    this.systemPrompt = this._buildSystemPrompt();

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
    // 显式工具集（子 Agent 定义 / task.allowedTools）是权威白名单，不再叠加 core 档限制
    if (Array.isArray(sub.allowedTools) && sub.allowedTools.length) sub._profileAllowed = null;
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
    this._extraToolNames = new Set((list || []).map(t => t && t.name).filter(Boolean));
    return this._filterTools(list);
  }

  /**
   * 当前是否允许把某个内置工具暴露给模型：
   *   - allowedTools（子 Agent / 白名单）优先；
   *   - 默认 core 档只放行核心工具 + 用户 enabledTools 启用的工具；
   *   - MCP / 自定义插件工具始终放行。
   */
  _toolAllowed(name) {
    if (Array.isArray(this.allowedTools) && this.allowedTools.length && !this.allowedTools.includes(name)) return false;
    if (this._profileAllowed && !this._profileAllowed.has(name)) {
      return !!(this._extraToolNames && this._extraToolNames.has(name));
    }
    return true;
  }

  /** 当前实际暴露给模型的内置工具名（系统提示据此只提及已启用的工具） */
  _enabledBuiltinToolNames() {
    const names = [];
    for (const t of TOOL_SCHEMAS) {
      if (t && t.name && this._toolAllowed(t.name)) names.push(t.name);
    }
    return names;
  }

  /** 按当前工具集生成系统提示 */
  _buildSystemPrompt() {
    return buildSystemPrompt(this.model, this.skills, this.styleId, {
      mode: this.mode, agentsMd: this.agentsMd, memory: this.memoryEnabled ? this.memory : null,
      tools: this._enabledBuiltinToolNames()
    });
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

  clear() {
    this.messages = this.type === 'anthropic' ? [] : [{ role: 'system', content: this.systemPrompt }];
  }

  /**
   * 重建 system prompt 并同步到已固化的历史消息：
   * - Anthropic：system 每次请求现取（见 _runAnthropic），改完即生效。
   * - OpenAI：system 固化在 messages[0]，这里同步改写（后续 clear() 也会用新 prompt 重播）。
   */
  _syncSystemPrompt() {
    this.systemPrompt = this._buildSystemPrompt();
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

// 三套模型对话循环拆到 agent-runners.js，以原型方法挂载，保持原有方法名与行为
Agent.prototype._runOpenAI = runOpenAI;
Agent.prototype._runAnthropic = runAnthropic;
Agent.prototype._runResponses = runResponses;

Agent.buildSystemPrompt = buildSystemPrompt;
module.exports = Agent;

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
const { loadMemories } = require('./memory');
const { defaultLogger } = require('./logger');
const media = require('./media');
const path = require('path');
const { createSandbox } = require('./sandbox');
const { createCheckpointStore } = require('./checkpoints');
const { resolveToolProfile, normalizeToolProfile, TOOL_GROUPS, EXTENSION_GROUPS, SEARCH_TOOLS_TOOL } = require('./tool-profile');
const { getSubagent, buildSubagentPrompt } = require('./subagents');
const { loadCustomTools, customToolSchemas } = require('./custom-tools');
const { collectDiagnostics, effectiveServers } = require('./lsp-client');
const { CostTracker } = require('./cost');
const { createScheduler } = require('./task-scheduler');
const {
  normalizePermissionMode, DEFAULT_MAX_STEPS, buildSystemPrompt, normalizeBaseUrl
} = require('./agent-prompt');
const { runOpenAI, runAnthropic, runResponses } = require('./agent-runners');
const { requestAnthropic, readAnthropicMessage } = require('./anthropic-message');
const { TOOL_SCHEMAS } = require('./agent-tools');
const { createDiagnostics } = require('./doctor');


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
    // 输出被 max_tokens 截断时自动续写的次数：默认最多 5 次，Persistent 10 次（可用 config.maxAutoContinue 或 APICODE_MAX_AUTO_CONTINUE 覆盖），
    // 避免模型 / 中转站反复截断时无限续写
    this._configuredContinuations = (() => {
      const raw = config.maxAutoContinue;
      if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(Number(raw))) return Math.max(0, Math.floor(Number(raw)));
      const envRaw = process.env.APICODE_MAX_AUTO_CONTINUE;
      if (envRaw !== undefined && envRaw !== '' && Number.isFinite(Number(envRaw))) return Math.max(0, Math.floor(Number(envRaw)));
      return undefined;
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
    // 结构化任务状态（原始目标 / 已改文件 / 测试结果 / 待办）与客观验收闸门
    this.taskState = null;
    this.pendingReviews = new Set();
    this.acceptanceGate = config.acceptanceGate !== false;
    this._configuredNudges = Number.isFinite(Number(config.acceptanceGateMaxNudges))
      ? Math.max(0, Math.floor(Number(config.acceptanceGateMaxNudges))) : undefined;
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
    // 工具配置档（见 tool-profile.js）：默认 lazy = 首轮只暴露 Core-9 + search_tools，其余工具按需解锁；
    // core = 只暴露 Core-9；full = 一次性暴露全部内置工具。
    const rawProfile = config.toolProfile != null && config.toolProfile !== '' ? config.toolProfile : (process.env.APICODE_TOOL_PROFILE || 'lazy');
    this.toolProfile = normalizeToolProfile(rawProfile);
    this.enabledTools = Array.isArray(config.enabledTools) ? config.enabledTools : (config.enabledTools ? String(config.enabledTools).split(/[\s,]+/) : []);
    this._profileAllowed = resolveToolProfile({ toolProfile: this.toolProfile, enabledTools: this.enabledTools, allowedTools: this.allowedTools });
    this._extraToolNames = new Set();
    // 会话级动态工具集合：模型经 search_tools 解锁的扩展工具名（存 sessionState，子 Agent 共享同一份）
    if (!Array.isArray(this.sessionState.unlockedTools)) this.sessionState.unlockedTools = [];
    this.cost = config.cost || new CostTracker({ budgetUSD: config.budgetUSD || config.maxCostUSD || 0, pricing: config.pricing });
    // 透明诊断：记录最近 50 次模型请求快照（请求模型 vs 实际返回模型、思考 tokens、缓存命中、延迟），供 /doctor、apicode doctor 查看
    this.diagnostics = config.diagnostics || createDiagnostics({
      limit: 50,
      defaults: { requestedModel: this.model, reasoningEffort: this.reasoningEffort, provider: this.providerType }
    });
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
    // adaptive 模式的 max_tokens 是响应总上限，兼容预算也从这个上限内分配。
    if (!budget && this.type === 'anthropic' && this.reasoningEffort !== 'off' && !REASONING_META[this.reasoningEffort]?.effort) {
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
      .then((r) => {
        if (job.timedOut || controller.signal.aborted || /^❌/.test(r)) throw new Error(r);
        finish('done', { result: r });
      })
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
        const names = require('./subagents').availableRoles(this.rootDir).map(a => a.name);
        return `❌ 未找到子 Agent 类型「${task.subagent_type}」。${names.length ? '可用类型：' + names.join(', ') : '项目里还没有 .apicode/agents/*.md 定义。'}`;
      }
    }
    if (task && task.background) return this._startBackgroundSubagent(task, def, desc, parentHooks);
    return this._execSubagent(task, def, desc, parentHooks);
  }

  async _execSubagent(task, def, desc, parentHooks = {}) {
    const subWorktree = require('./subagent-worktree');
    const scopes = [this.allowedTools, def?.tools, task?.allowedTools].filter(a => Array.isArray(a) && a.length);
    const subAllowed = scopes.length ? scopes.reduce((a, b) => a.filter(tool => b.includes(tool))) : null;
    if (subAllowed && !subAllowed.length) return '❌ 子任务没有共同可用的工具，已停止。';
    if (this.cost?.exceeded()) return '❌ 已达到会话预算上限，未启动子任务。';
    // 写操作子 Agent 默认进入独立 git worktree（只读调研共享主工作区）；task.isolation / config.subagentWorktree 可覆盖
    let wt = null;
    if (subWorktree.isGitRepo(this.rootDir) && !(task && task.cwd) && subWorktree.resolveIsolation(task, def, this.config, subAllowed)) {
      try { wt = subWorktree.prepareSubagentWorktree(this.rootDir); } catch (e) { return '❌ 未能创建隔离工作区，已停止子任务：' + e.message; }
    }
    if (parentHooks.onNotice) parentHooks.onNotice(`\n🧩 子 Agent 启动：${desc}${def ? ' [' + def.name + ']' : ''}${wt ? '（独立 worktree 隔离）' : ''}\n`);
    const subConfig = Object.assign({}, this.config, {
      depth: this.depth + 1,
      backupSession: this.backupSession,
      readFiles: new Set(this.readFiles),
      todos: [],
      sessionState: Object.assign({}, this.sessionState, { todos: [], unlockedTools: [] }),
      memory: this.memory,
      mcp: null,
      logger: this.logger,
      trace: this.trace,
      cost: this.cost,
      // 已经在 worktree 里的子 Agent 不再为嵌套子任务重复开 worktree
      subagentWorktree: false
    });
    subConfig.model = this.model; // 子任务沿用用户选定的模型
    if (wt) subConfig.rootDir = wt.path;
    else if (task && task.cwd) subConfig.rootDir = path.resolve(this.rootDir, String(task.cwd));
    delete subConfig.messages;
    delete subConfig.client;
    const sub = typeof this.subagentFactory === 'function' ? this.subagentFactory(subConfig) : new Agent(subConfig);
    sub.skills = this.skills;
    sub.styleId = this.styleId;
    sub.mode = this.mode;
    sub.permissionMode = this.permissionMode;
    sub.agentsMd = this.agentsMd;
    sub.reasoningEffort = def && def.reasoning ? def.reasoning : this.reasoningEffort;
    // 父任务、角色和当前请求的白名单取交集。
    sub.allowedTools = subAllowed ? subAllowed.slice() : null;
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
    if (wt) {
      const note = `\n\n【工作区隔离】你正在独立 git worktree（${wt.path}，分支 ${wt.branch}）中工作，可以放心直接编辑文件，不会影响主工作区和其他并行子 Agent。完成后你的改动会被自动提交为干净 diff，由主 Agent 验收合并。`;
      sub.systemPrompt += note;
      if (sub.type !== 'anthropic' && sub.messages.length && sub.messages[0].role === 'system') sub.messages[0].content = sub.systemPrompt;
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
      if (wt) { try { subWorktree.discardSubagentWorktree(wt); } catch (e2) { /* ignore */ } }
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
    if (parentHooks.onNotice) parentHooks.onNotice(`\n🧩 子 Agent ${res?.verification?.ok === false ? '未通过验收' : '完成'}：${desc}\n`);
    if (this.hooksEnabled) {
      try {
        await runHooks(this.hooksConfig, 'SubagentStop', { event: 'SubagentStop', subagent: def ? def.name : null, description: desc, result: String((res && res.content) || '').slice(0, 4000), cwd: this.rootDir }, { cwd: this.rootDir });
      } catch (e) { /* ignore */ }
    }
    let content = (res && res.content) || '';
    if (!content.trim() || res?.verification?.ok === false || res?.budgetExceeded || res?.stopped || timedOut || subSignal?.aborted)
      content = '❌ 子任务未完成：' + content;
    if (!wt && sub.taskState?.changedFiles?.length) {
      this._noteEditedFiles(sub.taskState.changedFiles.map(file => path.relative(this.rootDir, path.resolve(sub.rootDir, file))));
    }
    // worktree 隔离：把子 Agent 的改动提交成干净 diff 并登记待验收（主 Agent 用 worktree 工具 accept / discard）
    if (wt) {
      try {
        const cm = subWorktree.commitSubagentWorktree(wt, `subagent: ${desc}`);
        if (cm.committed) {
          const overlaps = subWorktree.listPendingWorktrees().filter(w => w.rootDir === wt.rootDir)
            .flatMap(w => (w.files || []).filter(file => cm.files.includes(file)).map(file => w.id + ' / ' + file));
          if (overlaps.length) content += '\n⚠️ 与其他待合并任务修改了相同文件，请先审查冲突：' + overlaps.join(', ');
          subWorktree.registerPendingWorktree({
            id: wt.id, rootDir: wt.rootDir, path: wt.path, branch: wt.branch, base: wt.base,
            description: desc, files: cm.files, stat: cm.stat, commit: cm.commit, createdAt: wt.createdAt
          });
          this.pendingReviews.add(wt.id);
          const info = `\n\n【worktree 待验收】子 Agent 在独立 worktree 中修改了 ${cm.files.length} 个文件（分支 ${wt.branch}，id ${wt.id}）：\n${cm.files.map(f => '  - ' + f).join('\n')}\n主 Agent 请审查 diff 后决定是否合并：worktree(action="diff", id="${wt.id}") 查看，worktree(action="accept", id="${wt.id}") 合并进主工作区，worktree(action="discard", id="${wt.id}") 丢弃。`;
          content += info;
          if (parentHooks.onNotice) parentHooks.onNotice(`\n🌿 子 Agent 改动已提交到独立 worktree（${wt.id}，${cm.files.length} 个文件），等待主 Agent 验收\n`);
        } else {
          try { subWorktree.discardSubagentWorktree(wt); } catch (e2) { /* ignore */ }
        }
      } catch (e) {
        content = `❌ ${content}\n\n【worktree 隔离】提交子 Agent 改动失败：${e && e.message ? e.message : e}（改动仍保留在 ${wt.path}）`;
      }
    }
    return content;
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
    const resident = !(cfg && cfg.resident === false);
    const lspSession = resident ? require('./lsp-session') : null;
    for (const f of Array.from(new Set(files)).slice(0, 5)) {
      const abs = path.resolve(this.rootDir, f);
      let r = null;
      // 常驻 LSP 优先：复用后台进程，只发 didChange 拉取最新诊断（毫秒级）；失败再回退一次性冷启动
      if (lspSession) {
        r = await lspSession.residentDiagnostics({ file: abs, rootDir: this.rootDir, config: cfg, servers, timeoutMs: cfg.timeoutMs });
        if (r && r.ok === false) r = null;
      }
      if (!r) r = await collectDiagnostics({ file: abs, rootDir: this.rootDir, config: cfg, timeoutMs: cfg.timeoutMs });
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

  /**
   * 记录一次模型请求的诊断快照（由 agent-runners.js 在每次请求结束后调用）。
   * 任何异常都吞掉，诊断失败绝不影响正常对话。
   */
  _recordTurnDiagnostics(entry) {
    if (!this.diagnostics || typeof this.diagnostics.record !== 'function') return null;
    try {
      return this.diagnostics.record(Object.assign({
        requestedModel: this.model,
        provider: this.providerType,
        reasoningEffort: this.reasoningEffort
      }, entry || {}));
    } catch (e) { return null; }
  }

  _ctx(hooks) {
    // skills 传给工具层，load_skill 据此按名查表；mode 决定确认/拒绝策略；backupSession 用于修改前自动备份
    return {
      rootDir: this.rootDir,
      confirm: hooks.confirm,
      interactiveOutside: hooks.interactiveOutside === true,
      askUser: hooks.askUser,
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
      searchTools: (a) => this._searchTools(a || {}),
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
      onReviewClosed: id => this.pendingReviews.delete(id),
      currentRevision: () => this.taskState?.revision,
      recordTestResult: (r) => this._recordTestResult(r),
      noteEditedFiles: (files) => this._noteEditedFiles(files),
      onNotice: (msg) => { if (hooks && typeof hooks.onNotice === 'function') hooks.onNotice(msg); },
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

  /** 白名单（子 Agent）模式下某工具是否被显式允许 */
  _whitelisted(name) {
    return Array.isArray(this.allowedTools) && this.allowedTools.includes(name);
  }

  /** 当前档位下的基础工具集是否包含某工具（lazy 且启用时由 _profileAllowed 决定；白名单模式看白名单） */
  _baseAllowed(name) {
    return this._profileAllowed ? this._profileAllowed.has(name) : this._whitelisted(name);
  }

  /**
   * lazy 档是否启用：
   *   - 普通会话：toolProfile=lazy 且存在基础档位集合（full 档不启用）；
   *   - 子 Agent 白名单：只有白名单显式包含 search_tools 时才启用按需解锁（解锁范围仍受白名单限制），
   *     没有 search_tools 的白名单子 Agent 保持「白名单即全部」的旧语义。
   */
  _lazyEnabled() {
    if (this.toolProfile !== 'lazy') return false;
    if (this._profileAllowed) return true;
    return this._whitelisted(SEARCH_TOOLS_TOOL);
  }

  /** 会话级动态解锁集合（数组，保持解锁顺序 = 工具列表末尾的追加顺序） */
  _unlockedList() {
    const ss = this.sessionState;
    return ss && Array.isArray(ss.unlockedTools) ? ss.unlockedTools : [];
  }

  /** 该工具是否已在会话内被 search_tools 解锁，且仍符合子 Agent 白名单 / permissions.deny */
  _isUnlocked(name) {
    if (!this._lazyEnabled()) return false;
    if (!this._unlockedList().includes(name)) return false;
    return this._unlockBlockedReason(name) === '';
  }

  /** 返回不可解锁的原因（'' 表示可以解锁）：仅 lazy 档、子 Agent 白名单、permissions.deny 三类约束 */
  _unlockBlockedReason(name) {
    if (Array.isArray(this.allowedTools) && this.allowedTools.length && !this.allowedTools.includes(name)) {
      return '不在当前子 Agent / 白名单允许的工具集内';
    }
    try {
      const { evaluatePermission } = require('./permissions');
      const r = evaluatePermission(this.permissions, name, {}, { rootDir: this.rootDir, sessionState: this.sessionState });
      if (r && r.action === 'deny') return '被 permissions.deny 规则禁止';
    } catch (e) { /* 权限规则异常时放行，实际调用仍会再校验 */ }
    return '';
  }

  /**
   * 当前是否允许把某个内置工具暴露给模型：
   *   - allowedTools（子 Agent / 白名单）优先；
   *   - 默认 lazy / core 档只放行基础工具 + 用户 enabledTools 启用的工具；
   *   - lazy 档额外放行本会话经 search_tools 解锁的工具；
   *   - MCP / 自定义插件工具始终放行。
   */
  _toolAllowed(name) {
    if (Array.isArray(this.allowedTools) && this.allowedTools.length && !this.allowedTools.includes(name)) return false;
    if (this._profileAllowed && !this._profileAllowed.has(name)) {
      if (this._extraToolNames && this._extraToolNames.has(name)) return true;
      return this._isUnlocked(name);
    }
    return true;
  }

  /**
   * 当前请求要发给模型的完整工具 schema 列表（顺序即缓存前缀，必须稳定）：
   *   1. 基础内置工具：当前档位允许的（lazy：Core-9 + search_tools；core：Core-9；full：全部）；
   *   2. MCP / 自定义插件工具（_mcpSchemas 已按白名单过滤）；
   *   3. lazy 档本会话动态解锁的工具 —— 严格追加在末尾（按解锁顺序），
   *      已发出的前缀（system + 前序工具）逐字节不变，不打断 Prompt Cache。
   */
  _activeToolSchemas() {
    const base = [];
    const lazy = this._lazyEnabled();
    for (const t of TOOL_SCHEMAS) {
      if (!t || !t.name) continue;
      if (t.name === SEARCH_TOOLS_TOOL) continue; // search_tools 只在 lazy 档末尾显式追加
      if (lazy) {
        if (this._baseAllowed(t.name)) base.push(t);
      } else if (this._toolAllowed(t.name)) {
        base.push(t);
      }
    }
    if (lazy && this._baseAllowed(SEARCH_TOOLS_TOOL)) {
      const st = TOOL_SCHEMAS.find(t => t && t.name === SEARCH_TOOLS_TOOL);
      if (st) base.push(st);
    }
    const extras = this._mcpSchemas();
    if (!lazy) return base.concat(extras);
    const unlocked = [];
    const seen = new Set(base.map(t => t.name).concat(extras.map(t => t && t.name)));
    const builtin = new Map(TOOL_SCHEMAS.map(t => [t && t.name, t]));
    for (const name of this._unlockedList()) {
      if (seen.has(name)) continue;
      const sc = builtin.get(name);
      if (!sc) continue;
      if (this._unlockBlockedReason(name)) continue;
      unlocked.push(sc);
      seen.add(name);
    }
    return base.concat(extras, unlocked);
  }

  /**
   * search_tools 的实现：返回分组目录，或按关键词 / 分组 / 工具名解锁扩展工具。
   * 只解锁通过白名单与 permissions.deny 校验的内置工具；结果在下一步请求时追加到工具列表末尾。
   */
  _searchTools(args = {}) {
    if (!this._lazyEnabled()) {
      return '当前工具档位不是 lazy，search_tools 不可用（可设置 toolProfile: "lazy" 或通过 enabledTools 直接启用）。';
    }
    const builtin = new Map(TOOL_SCHEMAS.map(t => [t && t.name, t]));
    const isBase = (n) => this._baseAllowed(n);
    const unlockedList = this._unlockedList();

    const groupOf = (name) => {
      for (const g of EXTENSION_GROUPS) if (TOOL_GROUPS[g].includes(name)) return g;
      return '';
    };
    const candidates = [];
    for (const g of EXTENSION_GROUPS) {
      for (const n of TOOL_GROUPS[g]) {
        if (!builtin.has(n) || isBase(n)) continue; // 不在 schema 里 / 已在基础工具集中
        if (!candidates.some(c => c.name === n)) candidates.push({ name: n, group: g });
      }
    }
    const descOf = (n) => String((builtin.get(n) && builtin.get(n).description) || '');

    const fmtCatalog = () => {
      const lines = ['工具分组目录（用 groups / query / names 解锁；解锁后本会话内持续可用）：'];
      for (const g of EXTENSION_GROUPS) {
        const names = TOOL_GROUPS[g].filter(n => builtin.has(n));
        if (!names.length) continue;
        const avail = names.filter(n => !isBase(n));
        lines.push(`  • ${g.padEnd(10)} ${avail.length ? `可解锁 ${avail.length} 个：${avail.join(', ')}` : '（已全部在基础工具集中）'}`);
      }
      return lines.join('\n');
    };

    const listOnly = args.list === true || args.list === 'true';
    const q = String(args.query == null ? '' : args.query).trim().toLowerCase();
    const wantGroups = (Array.isArray(args.groups) ? args.groups : (typeof args.groups === 'string' && args.groups ? args.groups.split(/[\s,]+/) : [])).map(s => String(s || '').trim().toLowerCase()).filter(Boolean);
    const wantNames = (Array.isArray(args.names) ? args.names : (typeof args.names === 'string' && args.names ? args.names.split(/[\s,]+/) : [])).map(s => String(s || '').trim()).filter(Boolean);

    if (listOnly || (!q && !wantGroups.length && !wantNames.length)) return fmtCatalog();

    /** @type {string[]} */
    const picked = [];
    const notes = [];
    const add = (name) => { if (!picked.includes(name)) picked.push(name); };

    // 1) 显式工具名
    for (const n of wantNames) {
      if (isBase(n)) { notes.push(`${n} 已在当前工具列表中`); continue; }
      if (!builtin.has(n)) { notes.push(`未知内置工具 ${n}`); continue; }
      if (!TOOL_GROUPS.core.includes(n) && !groupOf(n)) { notes.push(`${n} 不属于可解锁分组的扩展工具`); continue; }
      const why = this._unlockBlockedReason(n);
      if (why) { notes.push(`${n} 无法解锁（${why}）`); continue; }
      add(n);
    }
    // 2) 显式分组名
    for (const g of wantGroups) {
      const key = Object.keys(TOOL_GROUPS).find(k => k.toLowerCase() === g);
      if (!key || key === 'core') { notes.push(`未知分组 ${g}（可用：${EXTENSION_GROUPS.join(' / ')}）`); continue; }
      for (const n of TOOL_GROUPS[key]) {
        if (!builtin.has(n) || isBase(n)) continue;
        const why = this._unlockBlockedReason(n);
        if (why) { notes.push(`${n} 无法解锁（${why}）`); continue; }
        add(n);
      }
    }
    // 3) 关键词搜索：按 名称 > 分组 > 描述 打分，取前 12 个
    if (q && !picked.length) {
      const tokens = q.split(/[\s,，、/]+/).filter(Boolean);
      const ranked = [];
      for (const c of candidates) {
        const name = c.name.toLowerCase();
        const desc = descOf(c.name).toLowerCase();
        let score = 0;
        for (const tk of tokens) {
          if (name === tk) score += 12;
          else if (name.includes(tk)) score += 6;
          if (c.group.includes(tk)) score += 4;
          if (desc.includes(tk)) score += 2;
        }
        if (score > 0) ranked.push({ name: c.name, score });
      }
      ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      for (const r of ranked.slice(0, 12)) {
        if (isBase(r.name)) continue;
        const why = this._unlockBlockedReason(r.name);
        if (why) { notes.push(`${r.name} 无法解锁（${why}）`); continue; }
        add(r.name);
      }
      if (!picked.length && !notes.length && !ranked.length) {
        return `没有找到与「${args.query}」匹配的扩展工具。\n${fmtCatalog()}`;
      }
    }

    const newly = [];
    for (const n of picked) {
      if (unlockedList.includes(n)) continue;
      unlockedList.push(n);
      newly.push(n);
    }

    const lines = [];
    if (newly.length) {
      lines.push(`🔓 已解锁 ${newly.length} 个工具（本会话内持续可用，已追加到工具列表末尾，下一步即可调用）：`);
      for (const n of picked) lines.push(`  • ${n} — ${descOf(n).split('\n')[0].slice(0, 90)}`);
    }
    if (!newly.length && picked.length) {
      lines.push(`这些工具已在之前的步骤解锁，可直接调用：${picked.join(', ')}`);
    }
    if (notes.length) lines.push('说明：' + notes.join('；'));
    if (!picked.length) {
      lines.push(fmtCatalog());
    } else {
      lines.push('如还需要其他工具，可继续调用 search_tools（传 query 关键词 / groups 分组名，或 list=true 查看全部分组）。');
    }
    return lines.join('\n');
  }

  /** 当前实际暴露给模型的内置工具名（系统提示据此只提及已启用的工具；lazy 档只算基础工具，不含动态解锁的） */
  _enabledBuiltinToolNames() {
    const names = [];
    if (this._lazyEnabled()) {
      for (const t of TOOL_SCHEMAS) {
        if (!t || !t.name || t.name === SEARCH_TOOLS_TOOL) continue;
        if (this._baseAllowed(t.name)) names.push(t.name);
      }
      if (this._baseAllowed(SEARCH_TOOLS_TOOL)) names.push(SEARCH_TOOLS_TOOL);
      return names;
    }
    for (const t of TOOL_SCHEMAS) {
      if (t && t.name && t.name !== SEARCH_TOOLS_TOOL && this._toolAllowed(t.name)) names.push(t.name);
    }
    return names;
  }

  /** 按当前工具集生成系统提示（只在初始化 / 显式切换模型 / 模式 / 风格时重建；解锁工具不会触发重建） */
  _buildSystemPrompt() {
    const fam = require('./model-family');
    return buildSystemPrompt(this.model, this.skills, this.styleId, {
      mode: this.mode, agentsMd: this.agentsMd, memory: this.memoryEnabled ? this.memory : null,
      tools: this._enabledBuiltinToolNames(), lazyTools: this._lazyEnabled(),
      type: this.type, familyTuning: fam.familyTuningEnabled(this.config)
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
    const originalGoal = typeof hooks.userGoal === 'string' ? hooks.userGoal : userMessage;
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
    // 结构化任务状态：新会话首轮记录原始目标；后续轮次沿用同一状态块（压缩时强制保留，结束前做验收闸门）
    try {
      const fresh = !this.messages.some(m => m && m.role === 'user');
      this._ensureTaskState(typeof originalGoal === 'string' ? originalGoal : '', fresh);
    } catch (e) { /* 状态维护失败不影响主流程 */ }
    require('./task-progress').start(this, originalGoal, hooks);
    require('./task-reliability').begin(this);
    this._toolCallRepeat = null;   // 每轮用户输入重置「相同工具调用重复」计数（失败自纠偏用）
    if (!this.trace) { try { this.trace = this.logger.startTrace('run'); } catch (e) { /* ignore */ } }
    const stream = require('./task-evidence').guardText(this,hooks);
    const res = this.type === 'anthropic'
      ? await this._runAnthropic(userMessage, stream.hooks)
      : (this.protocol === 'responses' ? await this._runResponses(userMessage, stream.hooks) : await this._runOpenAI(userMessage, stream.hooks));
    stream.flush();
    const check = this._checkAcceptanceGate(this.acceptanceGateMaxNudges, res.content);
    if (check?.requirements) {
      this.taskState.assessment = check.requirements;
      if (check.ok) res.verification={ok:true,reasons:[],requirements:check.requirements};
    }
    if (res.stopped || res.budgetExceeded || hooks.signal?.aborted) {
      res.verification = { ok: false, status: 'stopped', reasons: [res.budgetExceeded ? '已达到费用上限' : this._recovery?.stopped ? '工具循环没有进展，已暂停' : '任务提前停止'] };
    }
    if (check && !check.ok) {
      const status = check.status === 'unverified' && res.verification?.status === 'stopped' ? 'stopped' : check.status || 'failed';
      res.verification = { ok: false, status, reasons: [...(res.verification?.reasons || []), ...check.reasons] };
      if (check.requirements) res.verification.requirements = check.requirements;
      if (check.unsupported) {
        res.verification.unsupported=true;
        res.content = check.warning;
      }
      else if (check.warning && !res.content.includes(check.warning))
        res.content += '\n\n' + check.warning;
      if (check.warning) hooks.onNotice?.('\n' + check.warning + '\n', { verification: true });
    }
    if (check?.ok && this.taskState?.changedFiles.some(require('./task-state').isCodeFile) &&
        !this.taskState.tests.passed.some(x=>x.revision===this.taskState.revision && x.evidence!==false) &&
        !this.taskState.tests.failed.length && !/未(?:能|运行|执行|进行|做|跑).{0,8}测试|无法(?:运行|执行|测试)|tests? (?:were )?not run/i.test(res.content||'')) {
      const why=this.taskState.evidence?.omitTests ? '按要求跳过' :
        this.taskState.declined ? '操作被拒绝或取消' : '本轮没有可核实的测试结果';
      const note='测试提示 · '+why+'，当前改动的回归风险仍需确认。';
      res.content=(res.content||'')+'\n\n'+note;
      hooks.onNotice?.('\n'+note+'\n', { verification: true });
    }
    if (this.taskState && !this._isConsultation()) {
      this.taskState.closed = res.verification?.ok !== false && !this.taskState.uncertain?.length;
      if (res.verification?.status === 'pending') this.taskState.phase = '待核实';
    }
    if (this.taskState?.plan && !this._isConsultation()) {
      this.taskState.plan.phase = this.taskState.phase = this.taskState.closed ? '完成' :
        res.verification?.status === 'pending' ? '待核实' : res.verification?.status === 'unverified' ? '待验证' : '待恢复';
      if (this.taskState.closed && this.taskState.plan.nodes) {
        const review = this.taskState.plan.nodes.find(n => n.id === 'review');
        if (review) review.status = 'done';
        require('./task-plan').format(this.taskState.plan);
      }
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
      // 不要 unref：空闲超时是等待流数据期间唯一能中止请求的定时器，unref 后事件循环可能提前退出
      timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) { /* ignore */ } }, this.streamIdleMs);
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
    this.pendingReviews.clear();
    this.readFiles.clear();
    this.sessionState.unlockedTools = [];
    this.todos.length = 0;
    this.sessionState.todos = this.todos;
    // 新会话：结构化任务状态一并重置
    this.taskState = null;
    try { require('./task-state').clearTaskState(this.rootDir); } catch (e) { /* ignore */ }
  }

  /** 结构化任务状态块（压缩时强制保留；没有状态时返回空串） */
  _taskStateBlock(lang) {
    if (!this.taskState) return '';
    try { return require('./task-state').formatStateBlock(this.taskState, lang); } catch (e) { return ''; }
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
    return require('./context-report').contextReport(this).total;
  }

  /**
   * 上下文压缩：让模型把当前历史压成结构化摘要，并用「摘要用户消息 + 助手确认」替换旧历史。
   * 手动 /compact 与自动压缩（超过阈值）共用。压缩请求不走工具，收到完整摘要再替换历史。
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
      const raw = await requestAnthropic(this.client.messages, {
        signal, model: this.model,
        max_tokens: this._maxTokensFor(0),
        system: summarizerSystemPrompt(lang),
        messages: [{ role: 'user', content: prompt }]
      });
      const resp = await readAnthropicMessage(raw, signal);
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
      pinned: [buildPinnedState({ todos: this.todos, changedFiles: this._changedFiles() }, lang), this._taskStateBlock(lang)].filter(Boolean).join('\n\n'),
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

  // ── 结构化任务状态与验收闸门（src/task-state.js） ──

  /** 取（或新建 / 重置）结构化任务状态；fresh=true 表示新会话首轮 */
  _ensureTaskState(goal, fresh) {
    // 即使关闭验收，也保留状态供上下文压缩使用。
    const ts = require('./task-state');
    if (!this.taskState?.uncertain?.length && (fresh || this.taskState?.closed || this.taskState?.plan?.phase === '完成')) {
      if (!fresh) this.todos.length = 0;
      this.taskState = ts.createTaskState(goal);
    } else {
      if (!this.taskState) { try { this.taskState = ts.loadTaskState(this.rootDir); } catch (e) { this.taskState = null; } }
      if (!this.taskState) this.taskState = ts.createTaskState(goal);
      else if (!this.taskState.goal && goal) this.taskState.goal = String(goal).trim().slice(0, 1000);
    }
    // 不在这里落盘：只在真正发生编辑 / 测试记录时保存，避免只读场景顺手创建数据目录
    return this.taskState;
  }

  /** 记录本次编辑改动的文件（executeToolBatch 在编辑类工具执行后调用） */
  _noteEditedFiles(files) {
    if (!this.taskState) return;
    try {
      require('./task-state').recordEdit(this.taskState, files);
      if (!this.depth) require('./task-state').saveTaskState(this.rootDir, this.taskState);
    } catch (e) { /* ignore */ }
  }

  /**
   * 编辑后的分层自动验证：
   *   1. 受影响单测（按依赖映射只跑相关测试文件，秒级反馈）；
   *   2. 前端文件改动 → 无头浏览器扫 Console 报错 / 白屏（配置了 frontendUrl 或改了 html 时）。
   * 返回要附在工具结果末尾的文本（没有可跑的内容返回空串）。
   */
  async _postEditChecks(diffs, signal) {
    const files = (Array.isArray(diffs) ? diffs : []).map(d => d && d.path).filter(Boolean);
    if (!files.length) return '';
    const revision = this.taskState?.revision;
    const parts = [];
    const cfg = this.config || {};
    if (cfg.affectedTests !== false) {
      try {
        const at = require('./affected-tests');
        const now = Date.now();
        if (!this._affectedGraph || this._affectedGraph.rootDir !== this.rootDir || now - this._affectedGraph.at > 1500) {
          this._affectedGraph = { rootDir: this.rootDir, at: now, graph: at.buildDependencyGraph(this.rootDir) };
        }
        const r = await at.runAffectedTests({ rootDir: this.rootDir, changedFiles: files, graph: this._affectedGraph.graph, timeoutMs: cfg.affectedTestTimeoutMs || 45000 });
        if (r.ran) {
          this._recordTestResult({ revision, automatic: true, cwd: this.rootDir, kind: 'test', ok: !!r.ok, cmd: r.cmd, summary: r.summary });
          if (r.text) parts.push(r.text);
        }
      } catch (e) { /* 受影响单测失败不影响主流程 */ }
    }
    if (cfg.frontendCheck !== false) {
      try {
        const fc = require('./frontend-check');
        if (files.some(fc.isFrontendFile)) {
          const r = await fc.runFrontendCheck({ rootDir: this.rootDir, files, url: cfg.frontendUrl, browser: cfg.frontendBrowser, signal, responsive: cfg.responsiveCheck, timeoutMs: cfg.frontendCheckTimeoutMs || 15000 });
          if (r.ran) {
            this._recordTestResult({ revision, cwd: this.rootDir, kind: 'build', ok: !!r.ok, cmd: 'frontend-check', summary: r.ok ? '通过' : (r.errors || []).join(' / ').slice(0,500) });
          }
          if (r.text) parts.push(r.text);
        }
      } catch (e) { parts.push('前端验证未完成：' + e.message); }
    }
    return parts.join('\n\n');
  }

  /** 影响面提示：改了导出符号 / 签名时，用代码索引把其他文件的调用点精简附在编辑结果里 */
  _impactNotice(diffs) {
    if (this.config && this.config.autoImpact === false) return '';
    try {
      const r = require('./impact').analyzeImpact(diffs, { rootDir: this.rootDir });
      return r && r.text ? r.text : '';
    } catch (e) { return ''; }
  }

  /** 记录一次测试 / 构建结果（run_tests / run_build 工具执行后调用） */
  _recordTestResult(r) {
    if (!this.taskState) return;
    try {
      require('./task-state').recordTestResult(this.taskState, r);
      if (!this.depth) require('./task-state').saveTaskState(this.rootDir, this.taskState);
    } catch (e) { /* ignore */ }
  }

  /** 同步待办清单到结构化状态 */
  _syncTaskTodos() {
    if (!this.taskState) return;
    try {
      require('./task-state').syncTodos(this.taskState, this.todos);
      if (!this.depth) require('./task-state').saveTaskState(this.rootDir, this.taskState);
    } catch (e) { /* ignore */ }
  }

  _isConsultation() {
    return this._consultationRevision != null && this._consultationRevision === this.taskState?.revision &&
      !this.taskState.uncertain?.length;
  }

  /** 验收闸门：返回 { nudge } / { warning } / null / { ok:true } */
  _checkAcceptanceGate(attempts, answer) {
    if (!this.taskState || this._isConsultation()) return null;
    if (!this.acceptanceGate) {
      if (!this.taskState.uncertain?.length) return null;
      const reliability = require('./task-reliability');
      return { ok: false, status: 'pending', reasons: [reliability.describe(this.taskState)], warning: reliability.pendingNotice(this.taskState) };
    }
    try {
      return require('./task-state').evaluateAcceptance(this.taskState, {
        answer, attempts, maxNudges: this.acceptanceGateMaxNudges, pendingReviews: [...this.pendingReviews]
      });
    } catch (e) {
      return { ok: false, warning: '⚠️ 验收状态不可用，无法确认任务完成。', reasons: ['验收状态异常'] };
    }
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

  // 每次按当前档位计算，避免 /think、fork 或角色子任务继承上个档位的默认值。
  get maxAutoContinue() {
    return this._configuredContinuations ?? (this.reasoningEffort === 'persistent' ? 10 : 5);
  }

  get acceptanceGateMaxNudges() {
    return this._configuredNudges ?? (this.reasoningEffort === 'persistent' ? 4 : 2);
  }

  /** 当前档位也决定续写与验收的默认上限，切换后立即生效。 */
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
    if (typeof m.content === 'string') return !m.content.startsWith('【验收闸门】');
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

  // Learn only from explicit parameter errors for this Agent. Never change providers or model.
  async _createWithReasoningFallback(createFn, requestOptions, onNotice, legacyBudget) {
    const { compatibleRequest } = require('./request-compat');
    this.parameterOverrides ||= new Set();
    return compatibleRequest(createFn, requestOptions, this.parameterOverrides, onNotice, legacyBudget);
  }

}

// 三套模型对话循环拆到 agent-runners.js，以原型方法挂载，保持原有方法名与行为
Agent.prototype._runOpenAI = runOpenAI;
Agent.prototype._runAnthropic = runAnthropic;
Agent.prototype._runResponses = runResponses;

Agent.buildSystemPrompt = buildSystemPrompt;
module.exports = Agent;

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
  estimateTokens, buildSummaryPrompt, buildCompactedMessages, SUMMARIZER_SYSTEM, partialCompactMessages
} = require('./context-compact');
const { computeMaxTokens } = require('./model-limits');
const { resolveProvider } = require('./providers');
const { loadHookConfig, runHooks } = require('./hooks');
const { loadMemories, buildMemoryPrompt } = require('./memory');
const { defaultLogger } = require('./logger');
const media = require('./media');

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
- 备份与回滚：每次写入 / 编辑 / 批量编辑前，系统都会自动备份原始未改动版本（用户可用 /rollback 回滚）。不要未经 read_file 就覆盖已有文件，不要删除或改动备份目录。
- 完成任何需求后：先运行 run_build 编译 / 类型检查，再运行 run_tests 跑相关测试；涉及公共模块、核心逻辑或用户要求时用 run_tests（full=true）跑全量测试。构建或测试失败必须修复并重跑，直到通过再汇报。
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
    // 输出被 max_tokens 截断时自动续写的次数
    this.maxAutoContinue = Number.isFinite(Number(config.maxAutoContinue)) ? Math.max(0, Number(config.maxAutoContinue)) : 3;
    this.skills = Array.isArray(config.skills) ? config.skills : [];
    this.styleId = config.style || DEFAULT_STYLE;
    this.reasoningEffort = normalizeReasoningEffort(config.reasoningEffort);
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
    this.maxOutputTokens = Number(config.maxOutputTokens) > 0 ? Number(config.maxOutputTokens) : 0;
    this.logger = config.logger || defaultLogger;
    this.trace = config.trace || null;
    this.depth = Number(config.depth) > 0 ? Number(config.depth) : 0;
    this.promptCaching = config.promptCaching !== false;
    this.partialCompactions = 0;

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
    return computeMaxTokens({ model: this.model, inputTokens, override: this.maxOutputTokens, reasoningBudget: budget });
  }

  /** 子 Agent：上下文隔离地运行一个独立任务（最多嵌套 2 层），token 消耗计入父 Agent */
  async _runSubagent(task, parentHooks = {}) {
    if (this.depth >= 2) return '❌ 子 Agent 嵌套层级已达上限（最多 2 层），无法继续创建子 Agent。';
    const desc = (task && task.description) || '子任务';
    if (parentHooks.onNotice) parentHooks.onNotice(`\n🧩 子 Agent 启动：${desc}\n`);
    const subConfig = Object.assign({}, this.config, {
      depth: this.depth + 1,
      backupSession: this.backupSession,
      readFiles: this.readFiles,
      todos: this.todos,
      sessionState: this.sessionState,
      memory: this.memory,
      mcp: null,
      logger: this.logger,
      trace: this.trace
    });
    delete subConfig.messages;
    const sub = new Agent(subConfig);
    sub.skills = this.skills;
    sub.styleId = this.styleId;
    sub.mode = this.mode;
    sub.agentsMd = this.agentsMd;
    sub.reasoningEffort = this.reasoningEffort;
    sub._syncSystemPrompt();
    const res = await sub.run(String((task && task.prompt) || ''), {
      signal: parentHooks.signal,
      confirm: parentHooks.confirm,
      onNotice: parentHooks.onNotice,
      onToolStart: parentHooks.onToolStart ? (e) => parentHooks.onToolStart(Object.assign({ subagent: desc }, e)) : undefined,
      onToolResult: parentHooks.onToolResult ? (e) => parentHooks.onToolResult(Object.assign({ subagent: desc }, e)) : undefined
    });
    this.usage.inputTokens += sub.usage.inputTokens || 0;
    this.usage.outputTokens += sub.usage.outputTokens || 0;
    this.usage.totalTokens += sub.usage.totalTokens || 0;
    if (parentHooks.onNotice) parentHooks.onNotice(`\n🧩 子 Agent 完成：${desc}\n`);
    return (res && res.content) || '';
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
      logger: this.logger,
      trace: this.trace
    };
  }

  /** 当前 MCP 工具 schema（服务未连接时为空数组） */
  _mcpSchemas() {
    try {
      if (this.mcp && typeof this.mcp.toolSchemas === 'function') return this.mcp.toolSchemas();
      if (typeof this.mcp === 'function') return this.mcp() || [];
    } catch (e) { /* ignore */ }
    return [];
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
    const res = this.type === 'anthropic' ? await this._runAnthropic(userMessage, hooks) : await this._runOpenAI(userMessage, hooks);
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
    const tools = toOpenAITools(this._mcpSchemas());
    let combinedText = '';       // 自动续写累计的正文
    let autoContinues = 0;
    let emptyRetries = 0;

    for (let step = 0; step < this.maxSteps; step++) {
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

      // 组合信号：用户中断 + 空闲超时（每收到 chunk 重置）
      const reqSig = this._makeRequestSignal(hooks);
      requestOptions.signal = reqSig.signal;

      let stream;
      const endModelSpan = this.logger && this.trace ? this.logger.startSpan(this.trace, 'model.openai', { model: this.model, step }) : null;
      try {
        stream = await this._createWithReasoningFallback(
          (opts) => this.client.chat.completions.create(opts),
          requestOptions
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
      }
      if (endModelSpan) endModelSpan({ status: 'ok', inputTokens: usageData && usageData.prompt_tokens || 0, outputTokens: usageData && usageData.completion_tokens || 0, maxTokens: requestOptions.max_tokens, cachedTokens: usageData && usageData.prompt_tokens_details && usageData.prompt_tokens_details.cached_tokens || 0 });

      const truncated = finishReason === 'length';
      // 截断时工具调用参数可能不完整，丢弃这次调用让模型在续写里重新输出
      if (truncated && toolCalls.length > 0) {
        toolCalls = [];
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
          if (hooks.onNotice) hooks.onNotice(`\n↪ 输出达到 max_tokens 上限，正在自动继续（${autoContinues}/${this.maxAutoContinue}）…\n`);
          this.messages.push({ role: 'user', content: '上一条回复因长度限制被截断。请从中断处直接继续输出剩余内容，不要重复已经输出的部分。' });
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
        let result;
        try {
          result = await executeTool(call.function.name, args, toolCtx);
          if (endSpan) endSpan({ status: String(result).startsWith('❌') || String(result).startsWith('⛔') ? 'error' : 'ok' });
        } catch (e) {
          if (endSpan) endSpan({ status: 'error', error: String(e && e.message || e) });
          throw e;
        }
        if (hooks.onToolResult) hooks.onToolResult({ id: callId, name: call.function.name, result });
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

        toolMessages.push({ role: 'tool', tool_call_id: call.id, content: result });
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
    const tools = toAnthropicTools(this._mcpSchemas());
    let combinedText = '';
    let autoContinues = 0;
    let emptyRetries = 0;

    for (let step = 0; step < this.maxSteps; step++) {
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
        resp = await this._createWithReasoningFallback(
          (opts) => this.client.messages.create(opts),
          requestOptions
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
        throw error;
      }
      reqSig.dispose();
      if (resp.usage) {
        this.usage.inputTokens += resp.usage.input_tokens || 0;
        this.usage.outputTokens += resp.usage.output_tokens || 0;
        this.usage.totalTokens += (resp.usage.input_tokens || 0) + (resp.usage.output_tokens || 0);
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
      if (truncated && toolUses.length > 0) {
        toolUses.length = 0;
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
          if (hooks.onNotice) hooks.onNotice(`\n↪ 输出达到 max_tokens 上限，正在自动继续（${autoContinues}/${this.maxAutoContinue}）…\n`);
          this.messages.push({ role: 'user', content: '上一条回复因长度限制被截断。请从中断处直接继续输出剩余内容，不要重复已经输出的部分。' });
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
        let result;
        try {
          result = await executeTool(tu.name, tu.input || {}, toolCtx);
          if (endSpan) endSpan({ status: String(result).startsWith('❌') || String(result).startsWith('⛔') ? 'error' : 'ok' });
        } catch (e) {
          if (endSpan) endSpan({ status: 'error', error: String(e && e.message || e) });
          throw e;
        }
        if (hooks.onToolResult) hooks.onToolResult({ id: callId, name: tu.name, result });
        return { tu, result };
      });

      for (const { tu, result } of toolOutcomes) {
        // 处理图像结果 - Anthropic 原生支持
        let toolContent = result;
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
    const prompt = buildSummaryPrompt(this.messages);
    const signal = hooks && hooks.signal;
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let summary = '';

    if (this.type === 'anthropic') {
      const resp = await this.client.messages.create({
        model: this.model,
        max_tokens: 4096,
        system: SUMMARIZER_SYSTEM,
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
          { role: 'system', content: SUMMARIZER_SYSTEM },
          { role: 'user', content: prompt }
        ],
        max_tokens: 4096,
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

    this.messages = buildCompactedMessages(summary, this.type, this.systemPrompt);
    this.compactionCount = (this.compactionCount || 0) + 1;
    const afterTokens = this.contextTokens();
    return {
      summary,
      usage,
      beforeTokens,
      afterTokens,
      beforeMessages,
      afterMessages: this.messages.length
    };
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

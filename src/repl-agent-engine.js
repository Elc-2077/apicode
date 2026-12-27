/**
 * REPL Agent Engine - 带工具调用能力的 REPL 引擎（滚动式输出）
 * 整合了 agent.js 的工具循环 + 原 repl-engine 的统计追踪
 */

const Agent = require('./agent');
const { addRecord } = require('./tracker');
const { readSkillBody, isSkillRecordSafe } = require('./skills');
const { normalizeMode } = require('./modes');
const { loadAgentsMd } = require('./agents-md');
const { createBackupSession, rollbackBackups, listBackups } = require('./backups');
const { resolveCompactThreshold, estimateTokens } = require('./context-compact');
const { McpManager } = require('./mcp');
const { Logger } = require('./logger');
const { loadHookConfig } = require('./hooks');
const { loadRules } = require('./permissions');
const chalk = require('chalk');

class REPLAgentEngine {
  constructor(config) {
    this.config = config;
    // 会话级备份：所有文件修改前的原始版本都记在这里，/rollback 一键回滚
    this.backupSession = createBackupSession();
    // MCP 客户端管理器：外部服务（IDE / 画图 / 剪辑 / PCB 等）的工具接入
    this.mcp = new McpManager({ rootDir: process.cwd() });
    // 日志 / trace：日志分级写文件，trace 记录每次模型与工具调用的耗时
    this.logger = config.logger || new Logger();
    // 跨工具调用共享的状态：已读文件（先读后写校验）、任务清单、权限规则
    this.readFiles = new Set();
    this.todos = [];
    this.sessionState = { todos: this.todos, memoryNotes: [] };
    this.permissions = loadRules(config.permissions || config);
    this.hooksConfig = loadHookConfig(config, process.cwd());
    this.agent = new Agent(this._agentConfig());
    this.agentConfig = this._agentConfig();

    // 会话统计
    this.sessionStats = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cost: 0,
      messageCount: 0
    };

    // 技能队列：用户选中但尚未随消息发出的技能
    this.pendingSkills = [];
    // 已随消息进入对话历史的技能名（正文此后每轮都会重发，/clear 才移除）
    this.loadedSkillNames = [];
    // 上下文用量接近阈值时只提醒一次（回落到阈值 60% 以下后重置）
    this._compactWarned = false;
  }

  /** 构造 Agent 所需配置（构造函数、switchModel、fork 共用） */
  _agentConfig() {
    const c = this.config || {};
    return {
      baseUrl: c.baseUrl,
      apiKey: c.apiKey,
      model: c.model,
      type: c.type,
      rootDir: process.cwd(), // 当前工作目录
      skills: Array.isArray(c.skills) ? c.skills : [], // 本机技能表（进 system prompt + 供 load_skill 查表）
      style: c.style || 'code', // 表达风格（只追加提示词末尾的风格段落）
      reasoningEffort: c.reasoningEffort || 'off', // 思考强度
      mode: c.mode || 'default', // 运行模式（default / auto / plan）
      backupSession: this.backupSession,
      mcp: this.mcp,
      logger: this.logger,
      permissions: this.permissions,
      configFile: c.configFile || null,
      hooksConfig: this.hooksConfig,
      hooksEnabled: c.hooksEnabled !== false,
      readFiles: this.readFiles,
      todos: this.todos,
      sessionState: this.sessionState,
      allowOutsideProject: c.allowOutsideProject === true,
      requireReadBeforeWrite: c.requireReadBeforeWrite !== false,
      maxOutputTokens: c.maxOutputTokens,
      maxAutoContinue: c.maxAutoContinue,
      maxSteps: c.maxSteps,
      maxParallelTools: c.maxParallelTools,
      promptCaching: c.promptCaching,
      // 托管通道参数
      deployment: c.deployment,
      apiVersion: c.apiVersion,
      region: c.region,
      projectId: c.projectId,
      headers: c.headers,
      query: c.query,
      // v1.13：沙箱 / 权限模式 / LSP 诊断 / 协议 / 预算与重试 / 子 Agent 定义
      sandbox: c.sandbox,
      sandboxNetwork: c.sandboxNetwork === true,
      sandboxFsIsolation: c.sandboxFsIsolation !== false,
      permissionMode: c.permissionMode || (c.mode === 'auto' ? 'bypassPermissions' : undefined),
      lsp: c.lsp,
      protocol: c.protocol,
      apiFormat: c.apiFormat,
      budgetUSD: c.budgetUSD,
      maxCostUSD: c.maxCostUSD,
      pricing: c.pricing,
      retry: c.retry,
      customTools: c.customTools,
      // v1.16：自动模型路由 / 提示缓存 / 自动记忆 / 终端内联图片 / 音频转写 / LSP 自动安装
      subagentWorktree: c.subagentWorktree, acceptanceGate: c.acceptanceGate, acceptanceGateMaxNudges: c.acceptanceGateMaxNudges,
      toolTimeoutMs: c.toolTimeoutMs, browserFlowStepMs: c.browserFlowStepMs,
      autoPlan: c.autoPlan, responsiveCheck: c.responsiveCheck, affectedTests: c.affectedTests, frontendCheck: c.frontendCheck, frontendUrl: c.frontendUrl,
      familyCorrection: c.familyCorrection, familyTuning: c.familyTuning,
      promptCaching: c.promptCaching,
      forcePromptCacheKey: c.forcePromptCacheKey,
      inlineImages: c.inlineImages === true,
      autoMemory: c.autoMemory,
      audio: c.audio,
      lspAutoInstall: c.lspAutoInstall,
      // 默认只暴露核心工具；toolProfile: 'full' 或 enabledTools 按需启用其余工具
      toolProfile: c.toolProfile,
      enabledTools: c.enabledTools
    };
  }

  /**
   * 选入技能：读取 SKILL.md 正文放进待发送队列，等下一条用户消息一起发出。
   * 先过 isSkillRecordSafe：记录必须确实是「技能根 / <技能目录> / SKILL.md」，
   * 手搓或越界的记录直接拒掉，不去碰文件系统。
   * @returns {{ok:boolean, name?:string, chars?:number, reason?:'no-skill'|'pending'|'already'|'read-fail', error?:string}}
   */
  queueSkill(skill) {
    if (!skill || !skill.name || !isSkillRecordSafe(skill)) return { ok: false, reason: 'no-skill' };
    const name = skill.name;
    if (this.pendingSkills.some(s => s.name === name)) return { ok: false, reason: 'pending', name };
    if (this.loadedSkillNames.includes(name)) return { ok: false, reason: 'already', name };

    let r;
    try {
      r = readSkillBody(skill);
    } catch (e) {
      return { ok: false, reason: 'read-fail', name, error: e.message };
    }
    this.pendingSkills.push({ name, body: r.body, chars: r.body.length });
    return { ok: true, name, chars: r.body.length };
  }

  getPendingSkills() {
    return this.pendingSkills.map(s => ({ name: s.name, chars: s.chars }));
  }

  getLoadedSkills() {
    return this.loadedSkillNames.slice();
  }

  /**
   * 把待发送技能拼到用户消息最前面（一次性：发出后记入已加载）。
   * 队列为空时原样返回，保证老行为零变化。
   */
  _composeMessage(userMessage) {
    if (this.pendingSkills.length === 0) return userMessage;

    const blocks = this.pendingSkills.map(s =>
      `【已加载技能：${s.name}】以下是该技能 SKILL.md 的完整指令，请在本次任务中严格遵循：\n\n${s.body}`
    );
    const names = this.pendingSkills.map(s => s.name);
    this.pendingSkills = [];
    names.forEach(n => { if (!this.loadedSkillNames.includes(n)) this.loadedSkillNames.push(n); });

    return blocks.join('\n\n') + '\n\n【用户消息】\n' + userMessage;
  }

  /**
   * 上下文压缩阈值（默认 726K tokens，可用 config.compactThreshold 或环境变量 APICODE_COMPACT_AT 覆盖）
   */
  getCompactThreshold() {
    return resolveCompactThreshold(this.config && this.config.compactThreshold, this.agent && this.agent.model);
  }

  /** 估算当前上下文 token 数 */
  getContextTokens() {
    if (!this.agent) return 0;
    if (typeof this.agent.contextTokens === 'function') return this.agent.contextTokens();
    return estimateTokens(this.agent.messages || [], this.agent.systemPrompt || '', this.agent.model);
  }

  /** 局部压缩：只截断较早的大体积工具输出（/compact partial） */
  compactPartial(opts = {}) {
    if (!this.agent || typeof this.agent.compactPartial !== 'function') throw new Error('当前引擎不支持局部压缩');
    const res = this.agent.compactPartial(opts);
    this.logger.info('compact.partial', { changed: res.changed, savedChars: res.savedChars, beforeTokens: res.beforeTokens, afterTokens: res.afterTokens });
    return res;
  }

  /** 当前任务清单 */
  getTodos() {
    return Array.isArray(this.todos) ? this.todos : [];
  }

  /** 重新读取长期记忆并刷新系统提示 */
  refreshMemory() {
    if (this.agent && typeof this.agent.refreshMemory === 'function') return this.agent.refreshMemory();
    return null;
  }

  /** 最近一次运行的 trace（含各模型/工具调用耗时） */
  getTrace(id) {
    return this.logger ? this.logger.getTrace(id) : null;
  }

  getLogger() {
    return this.logger;
  }

  /** 设置日志级别（silent / error / warn / info / debug） */
  setLogLevel(level) {
    return this.logger ? this.logger.setLevel(level) : null;
  }

  /** 热更新权限规则（会同步到当前 Agent） */
  setPermissions(permissions) {
    this.permissions = loadRules(permissions || {});
    if (this.agent && typeof this.agent.setPermissions === 'function') this.agent.setPermissions(this.permissions);
    return this.permissions;
  }

  /** 允许访问项目根目录以外的路径 */
  enableOutsideProject(on = true) {
    this.config.allowOutsideProject = on !== false;
    if (this.agent) this.agent.allowOutside = on !== false;
    return this.config.allowOutsideProject;
  }

  /** 热重载插件（/plugin 切换启用状态后调用）：重新加载插件工具与 hooks，返回启用插件摘要 */
  reloadPlugins() {
    let summary = '';
    if (this.agent && typeof this.agent.reloadPlugins === 'function') summary = this.agent.reloadPlugins();
    this.hooksConfig = this.agent ? this.agent.hooksConfig : loadHookConfig(this.config || {}, process.cwd());
    return summary;
  }

  /** 热重载 hooks 配置 */
  reloadHooks() {
    this.hooksConfig = loadHookConfig(this.config || {}, process.cwd());
    if (this.agent && typeof this.agent.setHooks === 'function') this.agent.setHooks(this.hooksConfig);
    return this.hooksConfig;
  }

  /**
   * 会话分叉：复制当前 Agent 的全部上下文生成一个独立分支（消息、用量、任务清单互不影响）。
   * @returns {Agent} 新的 Agent 实例（调用方负责决定如何保存/切换）
   */
  fork() {
    const child = this.agent.fork(this._agentConfig());
    return child;
  }

  /** 会话分叉并直接切换当前引擎到新分支（/fork） */
  forkSession() {
    if (!this.agent || typeof this.agent.fork !== 'function') throw new Error('当前引擎不支持会话分叉');
    const child = this.agent.fork(this._agentConfig());
    this.agent = child;
    return child;
  }

  /**
   * 编辑最后一条用户消息并截断其后的历史（之后由调用方重新 sendMessage 重跑）。
   * @returns {{ok:boolean, index?:number, text?:string}}
   */
  editLastUser(newText) {
    if (!this.agent || typeof this.agent.editLastUser !== 'function') return { ok: false };
    if (newText === undefined) {
      const idx = this.agent.lastUserIndex();
      return { ok: idx >= 0, index: idx, text: idx >= 0 ? this.agent.lastUserText() : '' };
    }
    const idx = this.agent.editLastUser(newText);
    if (idx < 0) return { ok: false };
    return { ok: true, index: idx, text: String(newText) };
  }

  /** 最后一条用户消息文本（/retry 用） */
  getLastUserText() {
    if (this.agent && typeof this.agent.lastUserText === 'function') return this.agent.lastUserText();
    return '';
  }

  /**
   * 压缩上下文（/compact 与自动压缩共用）：把历史压成摘要并替换旧消息。
   * 压缩请求本身的 token 用量计入会话统计与本地记录。
   * @returns {Promise<{summary:string, usage:object, beforeTokens:number, afterTokens:number, beforeMessages:number, afterMessages:number}>}
   */
  async compact(hooks = {}) {
    if (!this.agent || typeof this.agent.compact !== 'function') throw new Error('当前引擎不支持上下文压缩');
    const trigger = hooks.trigger || 'manual';
    const list = this.agent.messages || [];
    const nonSystem = list.filter(m => m && m.role !== 'system').length;
    if (nonSystem === 0) throw new Error('当前会话没有可压缩的对话内容');
    const res = await this.agent.compact({ signal: hooks.signal, trigger });
    const usage = res.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    this.sessionStats.inputTokens += usage.inputTokens || 0;
    this.sessionStats.outputTokens += usage.outputTokens || 0;
    this.sessionStats.totalTokens += usage.totalTokens || 0;
    const cost = this._calculateCost(usage);
    this.sessionStats.cost += cost;
    this._saveRecord(usage, cost);
    return res;
  }

  /**
   * 发送前检查是否需要自动压缩（渐进式）：
   *   1. 用量达到阈值 70%：提醒一次，可用 /compact 手动压缩；
   *   2. 达到阈值：先尝试局部压缩（截断较早的大工具输出，保留对话主线与最近消息）；
   *      仍超阈值再调用模型做完整摘要压缩（带语言自适应、最近消息尾部、状态快照）；
   *   3. 摘要失败：兜底丢弃最旧消息（compactFallback），不让上下文直接爆掉。
   */
  async _maybeAutoCompact(hooks = {}) {
    const threshold = this.getCompactThreshold();
    const before = this.getContextTokens();
    if (before < threshold) {
      if (before >= threshold * 0.7 && !this._compactWarned) {
        this._compactWarned = true;
        if (hooks.onNotice) hooks.onNotice(`\n📈 上下文已用约 ${Math.round(before / 1000)}K / ${Math.round(threshold / 1000)}K tokens（${Math.round(before / threshold * 100)}%），接近自动压缩阈值；可用 /compact 手动压缩，或 /compact partial 仅清理旧工具输出。\n`);
      } else if (before < threshold * 0.6) {
        this._compactWarned = false;
      }
      return null;
    }
    // 至少已有两轮非 system 消息才值得压缩（只有当前这一条用户消息时压了也省不下什么）
    const msgs = (this.agent && this.agent.messages) || [];
    const nonSystem = msgs.filter(m => m && m.role !== 'system').length;
    if (nonSystem < 2) return null;
    this._compactWarned = false;

    // 第一步：局部压缩（零模型调用，只截断较早的旧工具输出）
    try {
      if (typeof this.agent.compactPartial === 'function') {
        const p = this.compactPartial({ keepLast: 6, maxChars: 400 });
        if (p && p.changed > 0) {
          const afterPartial = this.getContextTokens();
          if (afterPartial < threshold) {
            if (hooks.onNotice) hooks.onNotice(`✅ 已局部压缩上下文：约 ${Math.round(p.beforeTokens / 1000)}K → ${Math.round(afterPartial / 1000)}K tokens（清理 ${p.changed} 条较早的工具输出），无需全文摘要。\n`);
            return { partial: true, beforeTokens: p.beforeTokens, afterTokens: afterPartial, changed: p.changed, beforeMessages: msgs.length, afterMessages: (this.agent.messages || []).length };
          }
        }
      }
    } catch (e) { /* 局部压缩失败不影响后续完整压缩 */ }

    // 第二步：完整摘要压缩
    if (hooks.onNotice) hooks.onNotice(`\n🗜 上下文约 ${Math.round(before / 1000)}K tokens，已达自动压缩阈值 ${Math.round(threshold / 1000)}K，正在压缩为摘要…\n`);
    try {
      const res = await this.compact({ signal: hooks.signal, trigger: 'auto' });
      if (hooks.onNotice) hooks.onNotice(`✅ 已自动压缩上下文：约 ${Math.round(res.beforeTokens / 1000)}K → ${Math.round(res.afterTokens / 1000)}K tokens（${res.beforeMessages} 条消息 → ${res.afterMessages} 条${res.keptRecent ? '，保留最近 ' + res.keptRecent + ' 条' : ''}）\n`);
      return res;
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) throw e;
      // 第三步：摘要失败 → 兜底丢弃最旧消息，保证还能继续对话
      if (this.agent && typeof this.agent.compactFallback === 'function') {
        try {
          const fb = this.agent.compactFallback();
          if (hooks.onNotice) hooks.onNotice(`\n⚠️ 自动摘要失败（${e && e.message ? e.message : e}），已兜底丢弃 ${fb.dropped} 条较旧消息：约 ${Math.round(fb.beforeTokens / 1000)}K → ${Math.round(fb.afterTokens / 1000)}K tokens。\n`);
          return Object.assign({ fallback: true }, fb);
        } catch (e2) { /* 兜底也失败则继续原样发送 */ }
      }
      if (hooks.onNotice) hooks.onNotice(`\n⚠️ 自动压缩上下文失败（${e && e.message ? e.message : e}），继续按原上下文发送。\n`);
      return null;
    }
  }

  /**
   * 发送消息（带工具调用循环）
   */
  async sendMessage(userMessage, hooks = {}) {
    try {
      // 超过压缩阈值时先自动把历史压成摘要，避免超出模型上下文
      await this._maybeAutoCompact(hooks);
      // 调用 agent 的工具循环（待发送的技能正文会拼在消息前面一起发出）
      const result = await this.agent.run(this._composeMessage(userMessage), {
        onText: hooks.onText,
        onReasoning: hooks.onReasoning,
        onNotice: hooks.onNotice,
        onToolStart: hooks.onToolStart,
        onOperationStart: hooks.onOperationStart,
        onOperationEnd: hooks.onOperationEnd,
        onToolResult: hooks.onToolResult,
        userGoal: userMessage, askUser: hooks.askUser, checkpoint: hooks.checkpoint, takeSteering: hooks.takeSteering, hasSteering: hooks.hasSteering,
        confirm: hooks.confirm,
        interactiveOutside: hooks.interactiveOutside === true,
        signal: hooks.signal  // 传递 AbortSignal
      });
      this.logger.info('turn.complete', { model: this.agent.model, tokens: result.usage && result.usage.totalTokens, todos: this.todos.length });
      // 自动记忆：从用户消息里提取「记住 / 以后都 / 偏好」等指令性句子写入项目记忆（去重）
      if (this.config && this.config.autoMemory !== false && typeof userMessage === 'string') {
        try {
          const added = require('./memory').autoRemember(process.cwd(), userMessage, { scope: 'project' });
          if (added.length) {
            if (hooks.onNotice) hooks.onNotice(`\n📌 已自动记住 ${added.length} 条：${added.map(a => a.text).join('；').slice(0, 160)}\n`);
            this.refreshMemory();
          }
        } catch (e) { /* 自动记忆失败不影响主流程 */ }
      }

      const usage = result.usage;

      // 更新会话统计
      this.sessionStats.inputTokens += usage.inputTokens;
      this.sessionStats.outputTokens += usage.outputTokens;
      this.sessionStats.totalTokens += usage.totalTokens;
      this.sessionStats.cacheCreationTokens += usage.cacheCreationTokens || 0;
      this.sessionStats.cacheReadTokens += usage.cacheReadTokens || 0;
      this.sessionStats.messageCount++;

      // 计算成本
      const cost = this._calculateCost(usage);
      this.sessionStats.cost += cost;

      // 保存到本地记录
      this._saveRecord(usage, cost);

      if (hooks.onComplete) {
        hooks.onComplete(result.content, usage, this.sessionStats);
      }

      return {
        content: result.content,
        verification: result.verification,
        usage: usage,
        sessionStats: this.sessionStats
      };

    } catch (error) {
      // 如果是中断错误，不抛出，静默处理
      if (error.name === 'AbortError' || error.code === 'ABORT_ERR') {
        return {
          content: '（请求已中断）',
          usage: this.agent.usage,
          sessionStats: this.sessionStats
        };
      }
      throw error;
    }
  }

  /**
   * 计算成本
   */
  _calculateCost(usage) {
    const prices = this._getModelPrices();
    if (!prices) return 0;

    const inputCost = (usage.inputTokens / 1000) * prices.input;
    const outputCost = (usage.outputTokens / 1000) * prices.output;

    let cacheCost = 0;
    if (usage.cacheReadTokens && prices.cacheRead) {
      cacheCost = (usage.cacheReadTokens / 1000) * prices.cacheRead;
    }

    return inputCost + outputCost + cacheCost;
  }

  /**
   * 获取模型价格（每1K tokens，单位：美元）
   */
  _getModelPrices() {
    const modelLower = this.config.model.toLowerCase();

    const openaiPrices = {
      'gpt-4': { input: 0.03, output: 0.06 },
      'gpt-4-turbo': { input: 0.01, output: 0.03 },
      'gpt-4o': { input: 0.005, output: 0.015 },
      'gpt-4o-mini': { input: 0.00015, output: 0.0006 },
      'gpt-3.5-turbo': { input: 0.0005, output: 0.0015 }
    };

    const anthropicPrices = {
      'claude-3-opus': { input: 0.015, output: 0.075 },
      'claude-3-sonnet': { input: 0.003, output: 0.015 },
      'claude-3-haiku': { input: 0.00025, output: 0.00125 },
      'claude-3-5-sonnet': { input: 0.003, output: 0.015 },
      'claude-3.5-sonnet': { input: 0.003, output: 0.015 }
    };

    const deepseekPrices = {
      'deepseek-chat': { input: 0.00014, output: 0.00028 },
      'deepseek-coder': { input: 0.00014, output: 0.00028 }
    };

    const allPrices = { ...openaiPrices, ...anthropicPrices, ...deepseekPrices };

    for (const [key, price] of Object.entries(allPrices)) {
      if (modelLower.includes(key)) {
        return price;
      }
    }

    return { input: 0.001, output: 0.002 };
  }

  /**
   * 保存记录到本地
   */
  _saveRecord(usage, cost) {
    try {
      addRecord({
        platform: this.config.type || 'openai',
        model: this.config.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cost: cost,
        note: 'REPL session',
        apiName: this.config.name
      });
    } catch (error) {
      console.error('Failed to save record:', error.message);
    }
  }

  /**
   * 获取会话统计
   */
  getSessionStats() {
    return { ...this.sessionStats };
  }

  /**
   * 清空会话
   */
  clearSession() {
    this.agent.clear();
    // 新会话：技能队列与「已进上下文」记录一并作废（正文随历史一起清掉）
    this.pendingSkills = [];
    this.loadedSkillNames = [];
    this.sessionStats = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cost: 0,
      messageCount: 0
    };
  }

  /**
   * 切换模型
   */
  switchModel(newModel) {
    // 切换前留存当前对话历史，切换后继续同一上下文（不清空）
    const prevMessages = this.agent ? this.agent.messages : null;
    this.config.model = newModel;
    this.agent = new Agent(Object.assign({}, this._agentConfig(), {
      model: newModel,
      agentsMd: this.agent ? this.agent.agentsMd : undefined
    }));
    // 恢复上下文：Anthropic 直接沿用；OpenAI 保留新模型的 system 提示再接上旧对话
    if (prevMessages && prevMessages.length) {
      if (this.agent.type === 'anthropic') {
        this.agent.messages = prevMessages;
      } else {
        const history = prevMessages.filter(m => m.role !== 'system');
        this.agent.messages = [this.agent.messages[0], ...history];
      }
    }
  }

  /**
   * 会话中热更新技能表（/skills 重新扫描后调用），透传给 Agent 重建 system prompt。
   */
  setSkills(skills) {
    this.config.skills = Array.isArray(skills) ? skills : [];
    if (this.agent) this.agent.setSkills(this.config.skills);
  }

  getSkills() {
    return Array.isArray(this.config.skills) ? this.config.skills : [];
  }

  /**
   * 切换表达风格（/style）：透传给 Agent 重建 system prompt。
   * 风格是全局偏好，不随 clearSession 清除。
   */
  setStyle(id) {
    this.config.style = id || 'code';
    if (this.agent) this.agent.setStyle(this.config.style);
    return this.config.style;
  }

  getStyle() {
    return this.config.style || 'code';
  }

  /**
   * 切换思考强度（/think）：透传给 Agent，下一轮请求生效。
   * 属于当前会话设置，另由 cli 写入 config.json 作为全局偏好。
   */
  setReasoningEffort(level) {
    const want = level || 'off';
    this.config.reasoningEffort = want;
    if (this.agent) this.agent.setReasoningEffort(want);
    return this.agent ? this.agent.reasoningEffort : want;
  }

  getReasoningEffort() {
    return this.config.reasoningEffort || 'off';
  }

  /**
   * 切换运行模式（/mod）：default / auto / plan，透传给 Agent 重建 system prompt。
   * 属于当前会话设置，另由 cli 写入 config.json 作为全局偏好。
   */
  setMode(id) {
    const want = normalizeMode(id);
    this.config.mode = want;
    if (this.agent && typeof this.agent.setMode === 'function') this.agent.setMode(want);
    return want;
  }

  getMode() {
    return normalizeMode(this.config.mode);
  }

  /** 当前自动加载的 AGENTS.md 信息 */
  getAgentsMd() {
    if (this.agent && this.agent.agentsMd) return this.agent.agentsMd;
    return { files: [], text: '', chars: 0 };
  }

  /** 重新从磁盘加载 AGENTS.md 并刷新 system prompt */
  reloadAgentsMd() {
    const md = loadAgentsMd(process.cwd());
    if (this.agent && typeof this.agent.setAgentsMd === 'function') this.agent.setAgentsMd(md);
    return md;
  }

  /**
   * 启动 MCP 服务（读取 mcp.json / config.json mcpServers / 项目 .mcp.json 并连接）。
   * 单个服务失败不影响其他服务；结果里的 tools 为可用外部工具总数。
   */
  async startMcp() {
    if (!this.mcp) this.mcp = new McpManager({ rootDir: process.cwd() });
    const res = await this.mcp.startAll();
    if (this.agent && typeof this.agent.setMcp === 'function') this.agent.setMcp(this.mcp);
    return res;
  }

  /** 重新加载配置并重启全部 MCP 服务（/mcp reload） */
  async reloadMcp() {
    return this.startMcp();
  }

  getMcp() {
    return this.mcp;
  }

  /** 本会话修改过的文件（含备份信息） */
  listBackups() {
    return listBackups(this.backupSession);
  }

  /**
   * 回滚本会话修改过的文件到原始未改动版本（/rollback）。
   * 已存在文件用备份覆盖回去；会话中新建的文件直接删除。
   */
  rollback(opts) {
    const res = rollbackBackups(this.backupSession, opts || {});
    // 回滚后清空备份条目，便于之后重新开始记录
    this.backupSession.entries.length = 0;
    return res;
  }

  /** 当前对话的原始消息（用于持久化历史会话） */
  getMessages() {
    return this.agent && Array.isArray(this.agent.messages) ? this.agent.messages : [];
  }

  /**
   * 恢复历史会话：把保存的消息装回 Agent。
   * OpenAI 路径保留当前 system 提示在前；Anthropic 路径直接沿用。技能队列一并清空。
   */
  loadMessages(messages) {
    if (!this.agent || !Array.isArray(messages)) return false;
    const hist = [];
    for (const m of messages) {
      if (!m || m.role === 'system') continue;
      try { hist.push(JSON.parse(JSON.stringify(m))); } catch (e) { /* skip */ }
    }
    if (!hist.length) return false;
    if (this.agent.type === 'anthropic') {
      this.agent.messages = hist;
    } else {
      const sys = this.agent.messages && this.agent.messages[0] && this.agent.messages[0].role === 'system'
        ? [this.agent.messages[0]]
        : [{ role: 'system', content: this.agent.systemPrompt }];
      this.agent.messages = [...sys, ...hist];
    }
    this.pendingSkills = [];
    this.loadedSkillNames = [];
    return true;
  }
}

module.exports = REPLAgentEngine;

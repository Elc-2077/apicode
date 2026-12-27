/**
 * ProviderAdapter：把 OpenAI Chat / Anthropic / Responses 三种协议对话循环里的共性抽成标准适配层：
 *   - 请求构造（工具 schema、思考强度 / 预算、提示缓存断点）
 *   - 重试（withRetry + 重试提示）、空闲超时 / 用户中断映射、max_tokens 不被接受时自动调低
 *   - 用量归一化与记账（usage 累计 + 费用预算）、trace span、透明诊断快照
 * 三个 runner（agent-runners.js）只保留各自「循环语义」（截断续写、空响应重试、工具结果回灌格式），
 * 所有与协议相关的共性都通过这里的 adapter 走同一套代码，避免三端行为漂移。
 *
 * 每个 adapter 需要实现：
 *   id / protocol / canShrink
 *   prepare(agent, hooks, step)  → { requestOptions, reqSig, reqStartedAt, endSpan, budget, extra }
 *   send(agent, ctx, hooks)      → 原始响应（流 / 非流）
 *   consume(agent, raw, ctx, hooks) → { text, reasoningText, toolCalls, usage, actualModel, ... } 或 { aborted } / { timedOut }
 *   usageTotals(usage)           → { inputTokens, outputTokens, totalTokens, cachedTokens, cacheWriteTokens, cost }
 *   timeoutMessage(agent)        → string
 *   budgetNotice                 → string 前缀
 */

const { REASONING_META, providerEffort } = require('./reasoning');
const { withRetry } = require('./retry');
const { isMaxTokensError } = require('./model-limits');
const { applyOpenAIPromptCache } = require('./model-router');
const { applyAnthropicCache, toOpenAITool, toAnthropicTool, normalizeBaseUrl } = require('./agent-prompt');
const { streamResponses } = require('./responses-api');
const { requestAnthropic, readAnthropicMessage } = require('./anthropic-message');
const { familyNudge, familyCorrectionEnabled, trackToolRepeat } = require('./model-family');

function isAbortError(error) {
  return !!error && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
}

function retryOptions(agent, hooks, reqSig) {
  return {
    retries: agent.retry.retries,
    baseDelayMs: agent.retry.baseDelayMs,
    maxDelayMs: agent.retry.maxDelayMs,
    signal: reqSig.signal,
    onRetry: (info) => {
      if (hooks && hooks.onNotice) hooks.onNotice(`\n↻ 请求失败（${info.error && info.error.status || info.error && info.error.message || '网络错误'}），${Math.round(info.delay / 1000)} 秒后重试（第 ${info.attempt}/${agent.retry.retries} 次）…\n`);
    }
  };
}

function startModelSpan(agent, protocol, step) {
  return agent.logger && agent.trace ? agent.logger.startSpan(agent.trace, 'model.' + protocol, { model: agent.model, step }) : null;
}

// ───────────────────────── OpenAI Chat Completions ─────────────────────────

const openaiAdapter = {
  id: 'openai',
  protocol: 'openai',
  canShrink: true,
  budgetNotice: '\n💰 已达到费用预算上限',
  budgetTail: '，本轮将停止。\n',

  prepare(agent, hooks, step) {
    const tools = agent._activeToolSchemas().map(toOpenAITool);
    const requestOptions = {
      model: agent.model,
      messages: require('./task-progress').requestMessages(agent),
      tools,
      tool_choice: 'auto',
      max_tokens: agent._maxTokensFor(0),
      stream: true,
      stream_options: { include_usage: true }
    };
    if (agent.reasoningEffort !== 'off') requestOptions.reasoning_effort = providerEffort(agent.reasoningEffort);
    applyOpenAIPromptCache(requestOptions, {
      promptCaching: agent.promptCaching,
      baseUrl: agent.config && agent.config.baseUrl,
      systemPrompt: agent.systemPrompt,
      rootDir: agent.rootDir,
      forceCacheKey: agent.config && agent.config.forcePromptCacheKey === true
    });
    const reqSig = agent._makeRequestSignal(hooks);
    requestOptions.signal = reqSig.signal;
    return {
      requestOptions, reqSig, reqStartedAt: Date.now(),
      endSpan: startModelSpan(agent, 'openai', step),
      budget: (REASONING_META[agent.reasoningEffort] || {}).budget || 0
    };
  },

  send(agent, ctx, hooks = {}) {
    return agent._createWithReasoningFallback(
      ({signal, ...body}) => agent.client.chat.completions.create(body, {signal}), ctx.requestOptions, hooks.onNotice);
  },

  async consume(agent, stream, ctx, hooks) {
    let textContent = '';
    let reasoningContent = '';
    let toolCalls = [];
    let usageData = null;
    let actualModel = null;
    let finishReason = null;
    try {
      for await (const chunk of stream) {
        ctx.reqSig.touch();   // 收到数据就重置空闲计时
        if ((hooks.signal && hooks.signal.aborted) || ctx.reqSig.isUserAborted()) return { aborted: true };
        if (!actualModel && chunk && chunk.model) actualModel = String(chunk.model);
        const delta = chunk.choices?.[0]?.delta;

        if (delta?.content) {
          textContent += delta.content;
          if (hooks.onText) hooks.onText(delta.content);
        }

        // 推理内容：DeepSeek-R1 用 reasoning_content，部分网关（如 OpenRouter）用 reasoning
        const reasoningDelta = delta?.reasoning_content ?? delta?.reasoning;
        if (reasoningDelta) {
          reasoningContent += reasoningDelta;
          if (hooks.onReasoning) hooks.onReasoning(reasoningDelta);
        }

        if (delta?.tool_calls) {
          for (const [pos, tc] of delta.tool_calls.entries()) {
            // Some compatible endpoints omit index or send a complete arguments object.
            const byId = tc.id ? toolCalls.findIndex(c => c?.id === tc.id) : -1;
            const i = tc.index ?? (byId >= 0 ? byId : (tc.id && toolCalls[pos]?.id ? toolCalls.length : pos));
            if (!Number.isInteger(i) || i < 0 || i >= 256) throw new Error('无效工具调用序号');
            const item = toolCalls[i] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
            if (tc.id) item.id = tc.id;
            if (tc.function?.name && item.function.name !== tc.function.name) item.function.name += tc.function.name;
            const part = tc.function?.arguments;
            if (part != null) item.function.arguments += typeof part === 'string' ? part : JSON.stringify(part);
          }
        }

        if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
        if (chunk.usage) usageData = chunk.usage;
      }
    } catch (error) {
      if (ctx.reqSig.isTimedOut()) return { timedOut: true };
      if (isAbortError(error) || ctx.reqSig.isUserAborted()) return { aborted: true };
      throw error;
    }
    toolCalls = toolCalls.filter(Boolean);
    for (const [i, call] of toolCalls.entries()) {
      if (!call.id) call.id = 'call_' + agent.messages.length + '_' + i;
    }
    return { text: textContent, reasoningText: reasoningContent, toolCalls, usage: usageData, actualModel, finishReason };
  },

  usageTotals(usage) {
    const u = usage || {};
    const cached = u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens || 0;
    return {
      inputTokens: u.prompt_tokens || 0,
      outputTokens: u.completion_tokens || 0,
      totalTokens: u.total_tokens || 0,
      cachedTokens: cached,
      cacheWriteTokens: 0,
      cost: { inputTokens: u.prompt_tokens || 0, outputTokens: u.completion_tokens || 0, cachedTokens: cached }
    };
  },

  spanEnd(result, totals) {
    return { status: 'ok', inputTokens: totals.inputTokens, outputTokens: totals.outputTokens, maxTokens: result && result.maxTokens, cachedTokens: totals.cachedTokens };
  },

  timeoutMessage(agent) {
    return `模型响应超时（${Math.round(agent.streamIdleMs / 1000)} 秒无数据），已中止本次请求。可重试，或调低思考强度 / 换模型。`;
  }
};

// ───────────────────────── Anthropic Messages ─────────────────────────

const anthropicAdapter = {
  id: 'anthropic',
  protocol: 'anthropic',
  canShrink: true,
  budgetNotice: '\n💰 已达到费用预算上限',
  budgetTail: '，本轮将停止。\n',

  prepare(agent, hooks, step) {
    const meta = REASONING_META[agent.reasoningEffort] || REASONING_META.off;
    const adaptive = meta.effort === 'max';
    const limit = agent._maxTokensFor(adaptive ? 0 : meta.budget);
    const thinkBudget = adaptive ? Math.max(0, Math.min(meta.budget, limit - 1024)) : meta.budget;
    const tools = agent._activeToolSchemas().map(toAnthropicTool);
    const requestOptions = {
      model: agent.model,
      max_tokens: limit,
      system: agent.systemPrompt,
      tools,
      messages: require('./task-progress').requestMessages(agent)
    };
    // 提示缓存：system / 最后一个工具 / 最后一条消息打上 cache_control，降低重复前缀成本
    if (agent.promptCaching) {
      const cached = applyAnthropicCache(requestOptions.system, requestOptions.tools, requestOptions.messages);
      requestOptions.system = cached.system;
      requestOptions.tools = cached.tools;
      requestOptions.messages = cached.messages;
    }
    // 思考强度：Anthropic 用 extended thinking（budget_tokens 必须小于 max_tokens）
    if (adaptive) {
      requestOptions.thinking = {type:'adaptive'};
      requestOptions.output_config = {effort:meta.effort};
    } else if (thinkBudget > 0 && thinkBudget < requestOptions.max_tokens) {
      requestOptions.thinking = { type: 'enabled', budget_tokens: thinkBudget };
    }
    const reqSig = agent._makeRequestSignal(hooks);
    requestOptions.signal = reqSig.signal;
    return {
      requestOptions, reqSig, reqStartedAt: Date.now(),
      endSpan: startModelSpan(agent, 'anthropic', step),
      budget: thinkBudget
    };
  },

  send(agent, ctx, hooks = {}) {
    return agent._createWithReasoningFallback(
      opts => requestAnthropic(agent.client.messages, opts), ctx.requestOptions, hooks.onNotice, ctx.budget);
  },

  async consume(agent, raw, ctx, hooks) {
    const resp = await readAnthropicMessage(raw, ctx.reqSig.signal, ctx.reqSig.touch);
    const toolUses = [];
    let textOut = '';
    let hadThinking = false;
    let thinkingText = '';
    for (const block of (resp && resp.content) || []) {
      if (block.type === 'text') textOut += block.text;
      else if (block.type === 'thinking') {
        if (block.thinking) hadThinking = true;
        if (block.thinking) thinkingText += block.thinking;
        if (block.thinking && hooks.onReasoning) hooks.onReasoning(block.thinking);
      } else if (block.type === 'tool_use') toolUses.push(block);
    }
    return {
      raw: resp,
      content: Array.isArray(resp && resp.content) ? resp.content : [],
      text: textOut,
      reasoningText: thinkingText,
      hadThinking,
      toolCalls: toolUses,
      usage: (resp && resp.usage) || null,
      actualModel: resp && resp.model ? String(resp.model) : null,
      stopReason: resp && resp.stop_reason,
      stopDetails: resp && resp.stop_details
    };
  },

  usageTotals(usage) {
    const u = usage || {};
    const i = u.input_tokens || 0;
    const o = u.output_tokens || 0;
    return {
      inputTokens: i,
      outputTokens: o,
      totalTokens: i + o,
      cachedTokens: u.cache_read_input_tokens || 0,
      cacheWriteTokens: u.cache_creation_input_tokens || 0,
      cost: { inputTokens: i, outputTokens: o, cachedTokens: u.cache_read_input_tokens || 0 }
    };
  },

  spanEnd(result, totals) {
    return { status: 'ok', inputTokens: totals.inputTokens, outputTokens: totals.outputTokens, cacheReadTokens: totals.cachedTokens, cacheWriteTokens: totals.cacheWriteTokens, maxTokens: result && result.maxTokens };
  },

  timeoutMessage(agent) {
    return `模型响应超时（${Math.round(agent.streamIdleMs / 1000)} 秒无响应），已中止本次请求。可重试，或调低思考强度 / 换模型。`;
  }
};

// ───────────────────────── OpenAI Responses API ─────────────────────────

const responsesAdapter = {
  id: 'responses',
  protocol: 'responses',
  canShrink: false,
  budgetNotice: '\n💰 已达到费用预算上限',
  budgetTail: '。\n',

  prepare(agent, hooks, step) {
    const tools = agent._activeToolSchemas().map(toOpenAITool);
    const reqSig = agent._makeRequestSignal(hooks);
    return {
      requestOptions: { tools },
      reqSig, reqStartedAt: Date.now(),
      endSpan: startModelSpan(agent, 'responses', step),
      budget: (REASONING_META[agent.reasoningEffort] || {}).budget || 0,
      step
    };
  },

  send(agent, ctx, hooks) {
    const baseUrl = normalizeBaseUrl(agent.config.baseUrl, 'openai') || 'https://api.openai.com/v1';
    return agent._createWithReasoningFallback(streamResponses, {
      apiKey: agent.config.apiKey,
      baseUrl,
      model: agent.model,
      messages: require('./task-progress').requestMessages(agent),
      tools: ctx.requestOptions.tools,
      max_tokens: agent._maxTokensFor(0),
      reasoning_effort: providerEffort(agent.reasoningEffort),
      stream: true,
      signal: ctx.reqSig.signal,
      onEvent: (inc) => {
        ctx.reqSig.touch();
        if (inc.type === 'text' && hooks.onText) hooks.onText(inc.delta);
        if (inc.type === 'reasoning' && hooks.onReasoning) hooks.onReasoning(inc.delta);
      }
    }, hooks.onNotice);
  },

  async consume(agent, r, ctx) {
    return {
      raw: r,
      finishReason: r.finishReason,
      text: r.text || '',
      reasoningText: r.reasoning || '',
      toolCalls: r.toolCalls || [],
      usage: r.usage || null,
      actualModel: r.model ? String(r.model) : null
    };
  },

  usageTotals(usage) {
    const u = usage || {};
    return {
      inputTokens: u.inputTokens || 0,
      outputTokens: u.outputTokens || 0,
      totalTokens: u.totalTokens || 0,
      cachedTokens: u.cachedTokens || 0,
      cacheWriteTokens: 0,
      cost: u
    };
  },

  spanEnd(result, totals) {
    return { status: 'ok', inputTokens: totals.inputTokens, outputTokens: totals.outputTokens, cachedTokens: totals.cachedTokens };
  },

  timeoutMessage(agent) {
    return `模型响应超时（${Math.round(agent.streamIdleMs / 1000)} 秒无数据），已中止本次请求。`;
  }
};

const ADAPTERS = { openai: openaiAdapter, anthropic: anthropicAdapter, responses: responsesAdapter };

function getAdapter(protocol) {
  const p = String(protocol || '').toLowerCase();
  if (p === 'anthropic') return anthropicAdapter;
  if (p === 'responses') return responsesAdapter;
  return openaiAdapter;
}

/**
 * 执行一次模型请求（带重试 / 超时 / 诊断 / 记账）：
 * @returns {Promise<{kind:'ok', result:object, totals:object} | {kind:'aborted'} | {kind:'shrink'}>}
 */
async function executeRequest(agent, hooks, step, adapter) {
  const h = hooks || {};
  if (Array.isArray(agent.messages)) {
    const saved = require('./context-report').deduplicateResults(agent.messages);
    agent.savedContextChars = (agent.savedContextChars || 0) + saved;
  }
  const ctx = adapter.prepare(agent, h, step);
  const { requestOptions, reqSig } = ctx;
  let raw;
  try {
    raw = await withRetry(() => adapter.send(agent, ctx, h), retryOptions(agent, h, reqSig));
  } catch (error) {
    reqSig.dispose();
    if (ctx.endSpan) ctx.endSpan({ status: 'error', error: String(error && error.message || error) });
    if (reqSig.isTimedOut()) throw new Error(adapter.timeoutMessage(agent));
    if (isAbortError(error) || reqSig.isUserAborted()) return { kind: 'aborted' };
    if (adapter.canShrink && isMaxTokensError(error)) {
      const next = agent._shrinkMaxTokens(requestOptions.max_tokens);
      if (next > 0) {
        agent._autoMaxTokensCap = next;
        if (h.onNotice) h.onNotice(`\n↪ 服务商不接受 max_tokens=${requestOptions.max_tokens}，自动调低为 ${next} 后重试…\n`);
        return { kind: 'shrink' };
      }
    }
    throw error;
  }
  let result;
  try {
    result = await adapter.consume(agent, raw, ctx, h);
  } catch (error) {
    if (reqSig.isTimedOut()) throw new Error(adapter.timeoutMessage(agent));
    if (isAbortError(error) || reqSig.isUserAborted()) return { kind: 'aborted' };
    throw error;
  } finally {
    reqSig.dispose();
  }
  if (result && result.aborted) return { kind: 'aborted' };
  if (result && result.timedOut) throw new Error(adapter.timeoutMessage(agent));

  // 用量记账（费用预算）+ span
  let totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, cost: null };
  if (result.usage) {
    totals = adapter.usageTotals(result.usage);
    agent.usage.inputTokens += totals.inputTokens || 0;
    agent.usage.outputTokens += totals.outputTokens || 0;
    agent.usage.totalTokens += totals.totalTokens || 0;
    const costRes = agent._trackCost(totals.cost || {});
    if (costRes && costRes.exceeded && h.onNotice) {
      h.onNotice(`${adapter.budgetNotice}（${costRes.totalUSD.toFixed(2)} / ${costRes.budgetUSD.toFixed(2)} USD）${adapter.budgetTail}`);
    }
  }
  if (ctx.endSpan) {
    try { ctx.endSpan(Object.assign({ maxTokens: requestOptions.max_tokens }, adapter.spanEnd(result, totals))); } catch (e) { /* ignore */ }
  }
  // 透明诊断快照：实际模型 / 思考 tokens / 缓存命中 / 延迟
  try {
    agent._recordTurnDiagnostics({
      protocol: adapter.protocol,
      actualModel: result.actualModel || null,
      usage: result.usage || null,
      reasoningText: result.reasoningText || '',
      thinkingBudget: REASONING_META[agent.reasoningEffort]?.effort
        ? (adapter.id === 'anthropic' && agent.parameterOverrides?.has('adaptive:max') &&
            !agent.parameterOverrides.has('omit:thinking:adaptive:' + ctx.budget) ? ctx.budget : 0)
        : ctx.budget || 0,
      latencyMs: Date.now() - ctx.reqStartedAt
    });
  } catch (e) { /* 诊断失败不影响主流程 */ }

  result.maxTokens = requestOptions.max_tokens;
  return { kind: 'ok', result, totals, ctx };
}

/** 统一的工具执行（含 span / onToolStart / onToolResult / 并行度），三端共用 */
async function executeToolBatch(agent, calls, hooks, mapCall) {
  const { mapWithConcurrency, serializeConfirm } = require('./agent-prompt');
  const { executeTool } = require('./agent-tools');
  const confirmSerial = serializeConfirm(hooks.confirm);
  const toolCtx = Object.assign({}, agent._ctx(hooks), { confirm: confirmSerial });
  const batch = calls.map(call => ({ call, info: mapCall(call) }));
  const question = hooks.askUser && batch.find(x => x.info.name === 'ask_user' && !x.info.parseError);
  return mapWithConcurrency(batch, agent.maxParallelTools, async ({ call, info }) => {
    // Let the model reconsider all other operations in light of the answer or new instructions.
    if ((question && info !== question.info) || hooks.hasSteering?.() || hooks.signal?.aborted) {
      return { call, info, result: '未执行。请先根据最新用户输入重新决定此操作。', reviewImages: [] };
    }
    const args = info.args || {};
    const callId = info.id ?? info.name;
    const reliability = require('./task-reliability');
    if (hooks.onToolStart) hooks.onToolStart({ id: callId, name: info.name, args });
    const endSpan = agent.logger && agent.trace ? agent.logger.startSpan(agent.trace, 'tool.' + info.name, { tool: info.name }) : null;
    const callCtx = Object.assign({}, toolCtx, { _diffs: [] });
    // 操作指纹对象按调用区分，并发的同名工具不会互相清除。
    let operation;
    callCtx.onOperationStart = () => {
      if (operation) return;
      const op = reliability.operation(info.name,args);
      if (!op) return;
      hooks.onOperationStart?.(op);
      operation = op;
    };
    let result;
    const correction = familyCorrectionEnabled(agent.config);
    if (info.parseError) {
      // 失败自纠偏：工具参数不是合法 JSON 时不执行（避免用空参数误调用），按模型家族习惯给出纠偏提示
      const errMsg = String(info.parseError && info.parseError.message || info.parseError || '解析失败');
      result = '❌ ' + familyNudge('malformedArgs', agent.model, agent.type, { name: info.name, error: errMsg });
      if (endSpan) endSpan({ status: 'error', error: 'invalid tool arguments JSON' });
    } else {
      try {
        const last = agent._toolCallRepeat;
        const family = require('./model-family');
        // Stop repeating the same failed call. A different operation resets the streak.
        const stalled = correction && last && last.count >= family.getFamilyProfile(agent.model, agent.type).loopLimit
          && last.key === info.name + '|' + family.stableArgsKey(args) && /^(❌|⛔)/.test(String(last.result));
        const blocked = reliability.blocked(agent,info.name,args);
        result = blocked || (stalled ? last.result : await reliability.invoke(agent,info.name,args,callCtx,executeTool));
        callCtx.blocked = !!blocked;
        if (stalled && hooks.onNotice) hooks.onNotice('跳过重复失败调用 ' + info.name + '，请先检查原因或调整参数。');
        callCtx.skipped = stalled;
        if (endSpan) endSpan({ status: String(result).startsWith('❌') || String(result).startsWith('⛔') ? 'error' : 'ok' });
      } catch (e) {
        if (endSpan) endSpan({ status: 'error', error: String(e && e.message || e) });
        throw e;
      } finally {
        if (operation) {
          reliability.settle(agent.taskState,operation,callCtx,result);
          hooks.onOperationEnd?.(operation);
        }
      }
    }
    // 用原始返回值识别循环，动态变化的次数和纠错提示不算新进展。
    const rawResult = result;
    // 失败自纠偏：相同参数的同一工具调用连续重复时，附带针对模型家族的提醒（防止 DeepSeek 等陷入无效循环）
    if (correction && !(info.parseError)) {
      try {
        const rep = trackToolRepeat(agent, info.name, args, result);
        if (callCtx.skipped) result = '⛔ 未重新执行，前次结果：' + result;
        if (rep.repeated) {
          result = String(result) + '\n\n' + familyNudge('toolLoop', agent.model, agent.type, { name: info.name, count: rep.count });
        }
      } catch (e) { /* 重复检测失败不影响主流程 */ }
    }
    // 结构化任务状态：编辑类工具记录已改文件，todo_write 同步待办清单（验收闸门 / 压缩保留用）
    try {
      if (callCtx._diffs && callCtx._diffs.length && typeof agent._noteEditedFiles === 'function') {
        const changes = callCtx._diffs.filter(d => d?.path && (d.oldText == null || d.oldText !== d.newText));
        agent._noteEditedFiles(changes.map(d => d.path));
        require('./task-evidence').linkChanges(agent.taskState, changes);
      }
      if (info.name === 'todo_write' && typeof agent._syncTaskTodos === 'function') agent._syncTaskTodos();
    } catch (e) { /* 状态维护失败不影响主流程 */ }
    // 影响面提示：改了导出符号 / 签名时，把其他文件的调用点精简附在工具返回值末尾
    if (callCtx._diffs && callCtx._diffs.length && typeof agent._impactNotice === 'function') {
      try {
        const notice = agent._impactNotice(callCtx._diffs);
        if (notice) result = String(result) + '\n\n' + notice;
      } catch (e) { /* 影响面分析失败不影响主流程 */ }
    }
    // 分层自动验证：受影响单测 + 前端无头浏览器检查（配置可关闭）
    if (callCtx._diffs && callCtx._diffs.length && typeof agent._postEditChecks === 'function') {
      try {
        const extra = await agent._postEditChecks(callCtx._diffs, hooks.signal);
        if (extra) result = String(result) + '\n\n' + extra;
      } catch (e) { /* 自动验证失败不影响主流程 */ }
    }
    if (callCtx._diffs.length && agent.taskState?.plan && String(result).includes('【前端检查】❌')) {
      const plan = agent.taskState.plan;
      plan.phase = agent.taskState.phase = '布局修复';
      plan.adjustments.push('按布局报告修复溢出或白屏，编辑后自动复查各视口');
      plan.adjustments = plan.adjustments.slice(-8);
      result += '\n请对照上面的错误定位组件并修复，编辑后将自动复测。';
    }
    const diagnosis = reliability.observe(agent,info.name,args,rawResult,callCtx.skipped || callCtx.blocked,callCtx.shellOutcome);
    if (diagnosis && typeof result === 'string') result += diagnosis;
    const adjustment = require('./task-progress').observe(agent, info.name, result, args, callCtx.shellOutcome);
    if (adjustment && typeof result === 'string') result += adjustment;
    if (hooks.onToolResult) hooks.onToolResult({ id: callId, name: info.name, result, diffs: callCtx._diffs.length ? callCtx._diffs : undefined });
    return { call, info, result, reviewImages: callCtx.reviewImages || [] };
  });
}

module.exports = {
  openaiAdapter, anthropicAdapter, responsesAdapter, ADAPTERS,
  getAdapter, executeRequest, executeToolBatch, retryOptions, isAbortError
};

/**
 * Agent 的三套模型对话循环（从 agent.js 拆出）：OpenAI 兼容 / Anthropic / Responses。
 * 以函数形式导出，由 agent.js 挂载到 Agent.prototype 上，方法体通过 this 访问 Agent 实例。
 */

const OpenAI = require('openai');
const Anthropic = require('@anthropic-ai/sdk');
const { executeTool } = require('./agent-tools');
const { REASONING_META } = require('./reasoning');
const { isMaxTokensError } = require('./model-limits');
const { applyOpenAIPromptCache } = require('./model-router');
const media = require('./media');
const path = require('path');
const { withRetry } = require('./retry');
const { streamResponses } = require('./responses-api');
const {
  applyAnthropicCache, toOpenAITool, toAnthropicTool, normalizeBaseUrl,
  mapWithConcurrency, serializeConfirm
} = require('./agent-prompt');

async function runOpenAI(userMessage, hooks) {
    this.messages.push({ role: 'user', content: userMessage });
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

      // 每步重建工具列表：基础工具 → MCP/自定义 → 本会话解锁的工具（追加在末尾，前缀稳定不破坏缓存）
      const tools = this._activeToolSchemas().map(toOpenAITool);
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
      const reqStartedAt = Date.now();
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
      let actualModel = null;     // 响应 chunk 里带的真实模型名（诊断用：抓中转偷换模型）
      let finishReason = null;     // 结束原因：length 表示被 max_tokens 截断

      try {
        for await (const chunk of stream) {
          reqSig.touch();   // 收到数据就重置空闲计时
          // 检查是否被中断
          if ((hooks.signal && hooks.signal.aborted) || reqSig.isUserAborted()) {
            return { content: '（请求已中断）', usage: this.usage };
          }
          if (!actualModel && chunk && chunk.model) actualModel = String(chunk.model);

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
      // 透明诊断快照：实际模型 / 思考 tokens / 缓存命中 / 延迟
      this._recordTurnDiagnostics({
        protocol: 'openai', actualModel, usage: usageData, reasoningText: reasoningContent,
        thinkingBudget: (REASONING_META[this.reasoningEffort] || {}).budget || 0,
        latencyMs: Date.now() - reqStartedAt
      });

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
        // OpenAI 允许 content 与 tool_calls 共存：保留模型调用工具前的说明文字，
        // 否则下一轮历史里只剩工具调用，模型会忘记自己刚说过的计划。
        msg.content = finalText || null;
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

async function runAnthropic(userMessage, hooks) {
    this.messages.push({ role: 'user', content: userMessage });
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
      // 每步重建工具列表：基础工具 → MCP/自定义 → 本会话解锁的工具（追加在末尾，前缀稳定不破坏缓存）
      const tools = this._activeToolSchemas().map(toAnthropicTool);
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
      const reqStartedAt = Date.now();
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
      let thinkingText = '';
      for (const block of resp.content) {
        if (block.type === 'text') textOut += block.text;
        else if (block.type === 'thinking') {
          if (block.thinking) hadThinking = true;
          if (block.thinking) thinkingText += block.thinking;
          if (block.thinking && hooks.onReasoning) hooks.onReasoning(block.thinking);
        }
        else if (block.type === 'tool_use') toolUses.push(block);
      }
      // 透明诊断快照：实际模型 / 思考 tokens（usage 或思考文本估算）/ 缓存命中 / 延迟
      this._recordTurnDiagnostics({
        protocol: 'anthropic', actualModel: resp.model ? String(resp.model) : null, usage: resp.usage || null,
        reasoningText: thinkingText, thinkingBudget: thinkBudget, latencyMs: Date.now() - reqStartedAt
      });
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
async function runResponses(userMessage, hooks) {
    this.messages.push({ role: 'user', content: userMessage });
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
      const tools = this._activeToolSchemas().map(toOpenAITool);
      const reqSig = this._makeRequestSignal(hooks);
      const reqStartedAt = Date.now();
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
      // 透明诊断快照：实际模型 / 思考 tokens / 缓存命中 / 延迟
      this._recordTurnDiagnostics({
        protocol: 'responses', actualModel: r.model ? String(r.model) : null, usage: r.usage || null,
        reasoningText: r.reasoning || '', thinkingBudget: (REASONING_META[this.reasoningEffort] || {}).budget || 0,
        latencyMs: Date.now() - reqStartedAt
      });
      const toolCalls = r.toolCalls || [];
      if (r.text) combinedText += r.text;
      const msg = { role: 'assistant', content: r.text || null };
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

module.exports = { runOpenAI, runAnthropic, runResponses };

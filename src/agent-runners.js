/**
 * Agent 的三套模型对话循环（从 agent.js 拆出）：OpenAI 兼容 / Anthropic / Responses。
 * 以函数形式导出，由 agent.js 挂载到 Agent.prototype 上，方法体通过 this 访问 Agent 实例。
 *
 * 请求构造、重试、超时 / 中断、max_tokens 自动调低、用量记账、trace span 与诊断打点
 * 统一由 src/provider-adapters.js 的 ProviderAdapter 负责；这里只保留各协议的循环语义
 * （截断续写、空响应重试、历史消息形状、工具结果回灌格式）。
 */

const media = require('./media');
const {
  openaiAdapter, anthropicAdapter, responsesAdapter, executeRequest, executeToolBatch
} = require('./provider-adapters');
const { familyNudge, familyCorrectionEnabled } = require('./model-family');

/** 按模型家族生成失败自纠偏提示（关闭时回退通用文案） */
function nudge(agent, kind, vars) {
  try {
    if (!familyCorrectionEnabled(agent && agent.config)) {
      const { getFamilyProfile } = require('./model-family');
      const p = getFamilyProfile('', '');
      const tpl = (p.nudges && p.nudges[kind]) || '';
      return String(tpl).replace(/\{name\}/g, String((vars && vars.name) || '工具')).replace(/\{error\}/g, String((vars && vars.error) || '解析失败')).replace(/\{count\}/g, String((vars && vars.count) == null ? '' : vars.count));
    }
    return familyNudge(kind, agent && agent.model, agent && agent.type, vars || {});
  } catch (e) { return ''; }
}

/** 解析 OpenAI 风格工具调用的 JSON 参数；解析失败时记录 parseError（交给 executeToolBatch 做自纠偏） */
function parseCallArgs(raw) {
  try {
    const args = typeof raw === 'object' ? raw : JSON.parse(raw || '{}');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('需要 JSON 对象');
    return { args, parseError: null };
  }
  catch (e) { return { args: {}, parseError: e }; }
}

/** 验收闸门（阶段 3）：模型想结束本轮时检查客观验收条件，返回 { nudge } 或 { warning } 或 null */
function gateCheck(agent, attempts, answer) {
  if (typeof agent._checkAcceptanceGate !== 'function') return null;
  try { return agent._checkAcceptanceGate(attempts, answer); } catch (e) { return { warning: "⚠️ 验收状态不可用" }; }
}

async function runOpenAI(userMessage, hooks) {
  this.messages.push({ role: 'user', content: userMessage });
  let combinedText = '';       // 自动续写累计的正文
  let autoContinues = 0;
  let emptyRetries = 0;
  let gateAttempts = 0;

  for (let step = 0; step < this.maxSteps; step++) {
    // 后台子 Agent 完成通知：在下一步开始时交给模型，避免模型反复轮询
    require('./task-progress').beforeRequest(this, hooks);
    if (this._recovery?.stopped) return { stopped:true, usage:this.usage,
      content:'连续操作没有进展，已暂停。请用 /progress 查看故障记录，再调整方案继续。' };
    const inboxMsg = this._drainSubagentInbox();
    if (inboxMsg) {
      this.messages.push({ role: 'user', content: inboxMsg });
      if (hooks.onNotice) hooks.onNotice('\n📬 已合并后台子 Agent 完成通知\n');
    }
    if (this.cost && this.cost.exceeded()) {
      if (hooks.onNotice) hooks.onNotice('\n💰 已达到费用预算上限，本轮停止。\n');
      return { content: combinedText || '（已达到费用预算上限，停止）', usage: this.usage, budgetExceeded: true };
    }
    // 发送前清洗历史，剔除可能残留的空助手消息（及其失去归属的 tool 消息），避免历史一旦被污染就每轮 400
    this._sanitizeOpenAIMessages();

    // 每步重建工具列表（由 adapter 构造请求并处理缓存 / 思考参数）
    const req = await executeRequest(this, hooks, step, openaiAdapter);
    if (req.kind === 'shrink') { step--; continue; }
    if (req.kind === 'aborted') return { stopped: true, content: combinedText + '（请求已中断）', usage: this.usage };
    if (require('./task-progress').steer(this, hooks)) {
      hooks.onNotice?.('\n已跳过上一条回复中尚未执行的操作。\n');
      combinedText = '';
      continue; // a pending instruction supersedes the unexecuted model response
    }
    const res = req.result;
    let textContent = res.text || '';
    let reasoningContent = res.reasoningText || '';
    let toolCalls = res.toolCalls || [];
    const finishReason = res.finishReason;

    const truncated = finishReason === 'length';
    let droppedToolCalls = false;
    // 截断时工具调用参数可能不完整，丢弃这次调用让模型在续写里重新输出
    if (truncated && toolCalls.length > 0) {
      toolCalls = [];
      droppedToolCalls = true;
      if (hooks.onNotice) hooks.onNotice('\n⚠️ 工具调用参数被 max_tokens 截断，已丢弃不完整的调用并继续。');
    }

    const finalText = textContent;

    // 构建消息对象
    const msg = { role: 'assistant', content: finalText || null };

    if (toolCalls.length > 0) {
      msg.tool_calls = toolCalls;
      // OpenAI 允许 content 与 tool_calls 共存：保留模型调用工具前的说明文字
      msg.content = finalText || null;
      // 推理续传：DeepSeek reasoner 等要求工具回合回传 reasoning_content
      if (reasoningContent) msg.reasoning_content = reasoningContent;
    }

    // 只有当助手消息真正有内容或工具调用时才写入历史
    const hasText = typeof msg.content === 'string' && msg.content.trim() !== '';
    const hasCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (hasText || hasCalls) this.messages.push(msg);

    // 被 max_tokens 截断且没有工具调用：自动续写
    if (truncated && toolCalls.length === 0) {
      combinedText += finalText;
      if (autoContinues < this.maxAutoContinue) {
        autoContinues++;
        if (hooks.onNotice) hooks.onNotice(`\n↪ 输出达到 max_tokens 上限，正在自动继续（${this._autoContinueProgress(autoContinues)}）…\n`);
        this.messages.push({ role: 'user', content: droppedToolCalls
          ? nudge(this, 'truncatedTools')
          : '上一条回复因长度限制被截断。请从中断处直接继续输出剩余内容，不要重复已经输出的部分。' });
        step--;   // 自动续写不占用工具步数，直到模型完整输出
        continue;
      }
      if (hooks.onNotice) hooks.onNotice(`\n⚠️ 输出被 max_tokens 截断，已连续自动续写 ${this.maxAutoContinue} 次，本轮到此为止。可输入「继续」接着输出。`);
      return { stopped: true, content: combinedText || '（模型本轮未返回任何内容，可能是空响应或被中断，已跳过写入历史）', usage: this.usage };
    }

    // 如果没有工具调用，返回结果；空响应 / 只返回思考内容则自动继续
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
        if (hooks.signal && hooks.signal.aborted) return { stopped: true, content: combinedText + '（请求已中断）', usage: this.usage };
        this.messages.push({ role: 'user', content: nudge(this, onlyThinking ? 'thinkingOnly' : 'empty') });
        continue;
      }
      if (!String(finalText || '').trim() && hooks.onNotice) {
        hooks.onNotice('\n⚠️ 模型连续未返回内容，本轮已停止。可输入「继续」重试，或切换模型。');
      }
      // 验收闸门：有客观验收条件未满足时不允许宣布完成，注入提醒让模型继续
      const gate = String(finalText || '').trim() ? gateCheck(this, gateAttempts, combinedText + finalText) : null;
      if (gate && gate.nudge) {
        gateAttempts++;
        hooks.onNotice?.('\n正在核对任务要求和验证结果…\n');
        this.messages.push({ role: 'user', content: gate.nudge });
        continue;
      }
      return {
        stopped: !String(finalText || '').trim(),
        content: ((combinedText + finalText) || '（模型本轮未返回任何内容，可能是空响应或被中断，已跳过写入历史）'),
        usage: this.usage
      };
    }

    // 一轮里的多个工具调用并行执行（确认框通过 serializeConfirm 排队，一次只弹一个）
    const toolMessages = [];
    const imageDataCache = new Map(); // 缓存图像数据，避免重复读取
    const toolOutcomes = await executeToolBatch(this, toolCalls, hooks, (call) => {
      const parsed = parseCallArgs(call.function.arguments);
      return { id: call.id || call.function.name, name: call.function.name, args: parsed.args, parseError: parsed.parseError };
    });

    for (const { call, result, reviewImages } of toolOutcomes) {
      for (const shot of reviewImages) imageDataCache.set(call.id + ':' + shot.label, shot);
      // 处理图像结果 - OpenAI 需要特殊格式
      if (call.function.name === 'read_image') {
        try {
          const imageData = JSON.parse(result);
          if (imageData.type === 'image') {
            imageDataCache.set(call.id, imageData);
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
        } catch (e) { /* 不是 JSON 或解析失败，保持原样 */ }
      }
      toolMessages.push({ role: 'tool', tool_call_id: call.id, content: this._capToolResult(result, call.function.name) });
    }

    this.messages.push(...toolMessages);

    // 如果有图像数据，通过 user 消息传递图像内容
    if (imageDataCache.size > 0) {
      const userContent = [];
      for (const [, imageData] of imageDataCache) {
        if (imageData.part) { userContent.push(imageData.part); continue; }
        userContent.push({ type: 'image_url', image_url: { url: `data:${imageData.source.media_type};base64,${imageData.source.data}` } });
      }
      if (userContent.length > 0) {
        userContent.unshift({ type: 'text', text: '这是你请求读取的图像：' });
        this.messages.push({ role: 'user', content: userContent });
      }
    }
  }
  if (hooks.onNotice) hooks.onNotice(`\n⚠️ 已达到最大步数上限（${this.maxSteps} 步），本轮自动停止。输入「继续」可接着执行剩余任务。`);
  return { stopped: true, content: `（已达到最大步数上限 ${this.maxSteps} 步，停止）`, usage: this.usage };
}

async function runAnthropic(userMessage, hooks) {
  this.messages.push({ role: 'user', content: userMessage });
  let combinedText = '';
  let autoContinues = 0;
  let emptyRetries = 0;
  let gateAttempts = 0;

  for (let step = 0; step < this.maxSteps; step++) {
    require('./task-progress').beforeRequest(this, hooks);
    if (this._recovery?.stopped) return { stopped:true, usage:this.usage,
      content:'连续操作没有进展，已暂停。请用 /progress 查看故障记录，再调整方案继续。' };
    const inboxMsg = this._drainSubagentInbox();
    if (inboxMsg) {
      this.messages.push({ role: 'user', content: inboxMsg });
      if (hooks.onNotice) hooks.onNotice('\n📬 已合并后台子 Agent 完成通知\n');
    }
    if (this.cost?.exceeded()) {
      if (hooks.onNotice) hooks.onNotice('已达到费用预算上限。');
      return { content: combinedText || '（已达到费用预算上限，停止）', usage: this.usage, budgetExceeded: true };
    }
    const req = await executeRequest(this, hooks, step, anthropicAdapter);
    if (req.kind === 'shrink') { step--; continue; }
    if (req.kind === 'aborted') return { stopped: true, content: combinedText + '（请求已中断）', usage: this.usage };
    if (require('./task-progress').steer(this, hooks)) {
      hooks.onNotice?.('\n已跳过上一条回复中尚未执行的操作。\n');
      combinedText = '';
      continue; // a pending instruction supersedes the unexecuted model response
    }
    const res = req.result;
    const toolUses = res.toolCalls || [];
    const textOut = res.text || '';
    const hadThinking = !!res.hadThinking;

    const truncated = res.stopReason === 'max_tokens';
    // 截断时 tool_use 参数可能不完整：丢弃这些块，只保留文本/思考块写入历史
    let contentToPush = Array.isArray(res.content) ? res.content : [];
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
    if (contentToPush.length > 0) this.messages.push({ role: 'assistant', content: contentToPush });
    if (textOut && hooks.onText) hooks.onText(textOut);

    // 安全策略拒绝（HTTP 200 但 stop_reason=refusal），明确告知用户原因
    if (res.stopReason === 'refusal') {
      const detail = res.stopDetails?.explanation
        || (res.stopDetails?.category ? `类别：${res.stopDetails.category}` : '');
      const suffix = detail ? `：${detail}` : '';
      if (hooks.onNotice) hooks.onNotice(`\n⛔ 模型拒绝了本次请求（stop_reason=refusal）${suffix}`);
      return { stopped: true, content: textOut || `（请求被安全策略拒绝${suffix}）`, usage: this.usage };
    }

    // 输出被 max_tokens 截断且无工具调用：自动续写
    if (truncated && toolUses.length === 0) {
      combinedText += textOut;
      if (autoContinues < this.maxAutoContinue) {
        autoContinues++;
        if (hooks.onNotice) hooks.onNotice(`\n↪ 输出达到 max_tokens 上限，正在自动继续（${this._autoContinueProgress(autoContinues)}）…\n`);
        this.messages.push({ role: 'user', content: droppedToolCalls
          ? nudge(this, 'truncatedTools')
          : '上一条回复因长度限制被截断。请从中断处直接继续输出剩余内容，不要重复已经输出的部分。' });
        step--;   // 自动续写不占用工具步数，直到模型完整输出
        continue;
      }
      if (hooks.onNotice) hooks.onNotice(`\n⚠️ 输出被 max_tokens 截断，已连续自动续写 ${this.maxAutoContinue} 次，本轮到此为止。可输入「继续」接着输出。`);
      return { stopped: true, content: combinedText, usage: this.usage };
    }

    if (toolUses.length === 0 || res.stopReason !== 'tool_use') {
      if (!String(textOut || '').trim() && emptyRetries < this.maxEmptyRetries) {
        emptyRetries++;
        if (hooks.onNotice) {
          const limit = Number.isFinite(this.maxEmptyRetries) ? `/${this.maxEmptyRetries}` : '';
          hooks.onNotice(hadThinking
            ? `\n↪ 模型只返回了思考内容，正在自动继续（${emptyRetries}${limit}）…\n`
            : `\n↪ 模型本轮未返回内容，正在自动重试（${emptyRetries}${limit}）…\n`);
        }
        await this._sleep(300, hooks && hooks.signal);
        if (hooks.signal && hooks.signal.aborted) return { stopped: true, content: combinedText + '（请求已中断）', usage: this.usage };
        this.messages.push({ role: 'user', content: nudge(this, hadThinking ? 'thinkingOnly' : 'empty') });
        continue;
      }
      if (!String(textOut || '').trim() && hooks.onNotice) {
        hooks.onNotice('\n⚠️ 模型连续未返回内容，本轮已停止。可输入「继续」重试，或切换模型。');
      }
      const gate = String(textOut || '').trim() ? gateCheck(this, gateAttempts, combinedText + textOut) : null;
      if (gate && gate.nudge) {
        gateAttempts++;
        hooks.onNotice?.('\n正在核对任务要求和验证结果…\n');
        this.messages.push({ role: 'user', content: gate.nudge });
        continue;
      }
      return { stopped: !String(textOut || '').trim(), content: combinedText + textOut, usage: this.usage };
    }

    // 一轮里的多个工具调用并行执行（确认框串行排队）
    const toolResults = [];
    const toolOutcomes = await executeToolBatch(this, toolUses, hooks, (tu) => ({
      id: tu.id || tu.name, name: tu.name, ...parseCallArgs(tu.input ?? {})
    }));

    for (const { call: tu, result, reviewImages } of toolOutcomes) {
      if (reviewImages.length) {
        toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: [
          { type: 'text', text: result }, ...reviewImages.map(s => ({ type: 'image', source: s.source }))
        ] });
        continue;
      }
      // 处理图像结果 - Anthropic 原生支持
      let toolContent = this._capToolResult(result, tu.name);
      if (tu.name === 'read_image') {
        try {
          const imageData = JSON.parse(result);
          if (imageData.type === 'image') {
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
            if (part) toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: [{ type: 'text', text: `已读取${imageData.kind}: ${imageData.path}` }, part] });
            else toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: media.unsupportedText(m, 'Anthropic') });
            continue;
          }
        } catch (e) { /* 不是 JSON 或解析失败，保持原样 */ }
      }
      toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: toolContent });
    }
    this.messages.push({ role: 'user', content: toolResults });
  }
  if (hooks.onNotice) hooks.onNotice(`\n⚠️ 已达到最大步数上限（${this.maxSteps} 步），本轮自动停止。输入「继续」可接着执行剩余任务。`);
  return { stopped: true, content: `（已达到最大步数上限 ${this.maxSteps} 步，停止）`, usage: this.usage };
}

/** OpenAI Responses API（/responses）主循环：config.protocol = 'responses' 时启用 */
async function runResponses(userMessage, hooks) {
  let autoContinues = 0;
  this.messages.push({ role: 'user', content: userMessage });
  let combinedText = '';
  let emptyRetries = 0;
  let gateAttempts = 0;
  for (let step = 0; step < this.maxSteps; step++) {
    require('./task-progress').beforeRequest(this, hooks);
    if (this._recovery?.stopped) return { stopped:true, usage:this.usage,
      content:'连续操作没有进展，已暂停。请用 /progress 查看故障记录，再调整方案继续。' };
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
    const req = await executeRequest(this, hooks, step, responsesAdapter);
    if (req.kind === 'aborted') return { stopped: true, content: combinedText + '（请求已中断）', usage: this.usage };
    if (require('./task-progress').steer(this, hooks)) {
      hooks.onNotice?.('\n已跳过上一条回复中尚未执行的操作。\n');
      combinedText = '';
      continue; // a pending instruction supersedes the unexecuted model response
    }
    const r = req.result;
    if (r.text) combinedText += r.text;
    if (r.finishReason && r.finishReason !== 'stop') {
      // 不执行不完整的工具参数。只有明确的输出长度截断可以续写。
      if (r.text) this.messages.push({role:'assistant', content:r.text});
      if (r.finishReason === 'max_output_tokens' && r.text?.trim() &&
          !hooks.signal?.aborted && autoContinues < this.maxAutoContinue) {
        autoContinues++;
        hooks.onNotice?.('\n↪ 输出达到上限，正在自动继续（' + this._autoContinueProgress(autoContinues) + '）…\n');
        this.messages.push({role:'user',content:'上一条回复被长度上限截断。请从断点继续，不要重复已输出的内容。'});
        step--;
        continue;
      }
      hooks.onNotice?.('\n模型未完整返回，已停止并丢弃不完整的工具调用。\n');
      return {stopped:true, content:combinedText || '模型未完整返回。', usage:this.usage};
    }
    const toolCalls = r.toolCalls || [];
    const msg = { role: 'assistant', content: r.text || null };
    if (toolCalls.length) msg.tool_calls = toolCalls;
    const hasText = typeof msg.content === 'string' && msg.content.trim() !== '';
    if (hasText || toolCalls.length) this.messages.push(msg);
    if (!toolCalls.length) {
      if (!hasText && emptyRetries++ < this.maxEmptyRetries) {
        this.messages.push({ role: 'user', content: nudge(this, r.reasoningText ? 'thinkingOnly' : 'empty') });
        continue;
      }
      if (!String(r.text || '').trim() && hooks.onNotice) hooks.onNotice('\n⚠️ 模型未返回内容。\n');
      const gate = String(r.text || '').trim() ? gateCheck(this, gateAttempts, combinedText) : null;
      if (gate && gate.nudge) {
        gateAttempts++;
        hooks.onNotice?.('\n正在核对任务要求和验证结果…\n');
        this.messages.push({ role: 'user', content: gate.nudge });
        combinedText = '';
        continue;
      }
      return { stopped: !hasText, content: (combinedText || '（模型本轮未返回任何内容）'), usage: this.usage };
    }
    const toolMessages = [];
    const imageParts = [];
    const outcomes = await executeToolBatch(this, toolCalls, hooks, (call) => {
      const parsed = parseCallArgs(call.function.arguments);
      return { id: call.id, name: call.function.name, args: parsed.args, parseError: parsed.parseError };
    });
    for (const { call, result, reviewImages } of outcomes) {
      for (const shot of reviewImages) imageParts.push({
        type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + shot.source.data }
      });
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
  return { stopped: true, content: `（已达到最大步数上限 ${this.maxSteps} 步，停止）`, usage: this.usage };
}

module.exports = { runOpenAI, runAnthropic, runResponses };

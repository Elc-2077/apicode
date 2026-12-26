// At most one change per rejection. Cache only changes proven by a successful request.
const optional = ['stream_options', 'reasoning_effort', 'thinking', 'tool_choice', 'prompt_cache_key'];

function apply(options, key) {
  if (key === 'reasoning.summary') {options.reasoning_summary = false;return;}
  if (key === 'max_tokens') options.max_completion_tokens = options.max_tokens;
  delete options[key];
}

// 只在服务商明确拒绝高级档位后调整。同一会话中选择普通档位不受该缓存影响。
function adaptEffort(opts, key, budget) {
  if (key === 'adaptive:max') {
    delete opts.output_config;
    opts.thinking = {type:'enabled', budget_tokens:budget};
    return '改用兼容思考预算 ' + budget;
  }
  opts.reasoning_effort = key === 'effort:max' ? 'xhigh' : 'high';
  return '改用 ' + opts.reasoning_effort;
}

async function compatibleRequest(send, original, remembered, notice, legacyBudget) {
  const opts = { ...original };
  const advanced = original.reasoning_effort === 'max';
  const adaptive = original.thinking?.type === 'adaptive' && original.output_config?.effort === 'max';
  if (adaptive && remembered.has('adaptive:max') && legacyBudget >= 1024) {
    adaptEffort(opts, 'adaptive:max', legacyBudget);
  }
  if (advanced) {
    for (const key of ['effort:max','effort:xhigh']) {
      if (remembered.has(key) && key === 'effort:' + opts.reasoning_effort) adaptEffort(opts, key);
    }
  }
  // 只移除曾经被拒绝的请求档位。max 不可用不代表 medium 也不可用，反之亦然。
  const cacheKey = key => {
    if (key === 'reasoning_effort') return 'omit:effort:' + original.reasoning_effort;
    if (key === 'thinking') return 'omit:thinking:' + original.thinking?.type + ':' + (original.thinking?.budget_tokens || legacyBudget);
    return key;
  };
  for (const key of [...optional,'max_tokens']) {
    if (key in opts && remembered.has(cacheKey(key))) apply(opts, key);
  }
  if (opts.onEvent && remembered.has('reasoning.summary')) apply(opts,'reasoning.summary');
  const changes = [];
  while (true) {
    try {
      const response = await send(opts);
      for (const key of changes) remembered.add(key);
      return response;
    } catch (err) {
      const status = err.status ?? err.statusCode ?? err.response?.status;
      if (![400, 422].includes(status) || opts.signal?.aborted || changes.length >= (advanced ? 6 : 3)) throw err;
      const msg = [err.param, err.error?.param, err.message].filter(Boolean).join(' ').toLowerCase();
      let field = optional.find(k => opts[k] && new RegExp('\\b' + k + '\\b').test(msg));
      if (!field && opts.thinking && /\bbudget_tokens\b/.test(msg)) field = 'thinking';
      if (!field && opts.reasoning_effort && /\breasoning[. ]/.test(msg)) field = 'reasoning_effort';
      if (opts.max_tokens && /\bmax_completion_tokens\b/.test(msg) && !opts.onEvent) field = 'max_tokens';
      // Responses 有些模型只拒绝生成摘要，保留其支持的推理强度。
      if (opts.onEvent && opts.reasoning_effort && /\breasoning[. ]summary\b/.test(msg)) {
        if (opts.reasoning_summary === false) throw err;
        field = 'reasoning.summary';
      } else if (adaptive && opts.output_config && /\b(adaptive|output_config|thinking|effort)\b/.test(msg)) {
        // 小窗口不能构造合法的预算时保留原错误，不偷偷关闭推理。
        if (!(legacyBudget >= 1024)) throw err;
        field = 'adaptive:max';
      } else if (advanced && field === 'reasoning_effort' && ['max','xhigh'].includes(opts.reasoning_effort)) {
        field = 'effort:' + opts.reasoning_effort;
      }
      if (!field) throw err;
      if (field === 'adaptive:max' || field.startsWith('effort:')) {
        const change = adaptEffort(opts, field, legacyBudget);
        changes.push(field);
        notice?.('\n模型接口不支持 ' + field + '，' + change + '，使用原模型重试。\n');
        continue;
      }
      apply(opts, field);
      changes.push(cacheKey(field));
      if (notice) notice('\n模型接口拒绝参数 ' + field +
        (field === 'max_tokens' ? '，改用 max_completion_tokens' : '，移除该可选参数') + '，使用原模型重试。\n');
    }
  }
}

module.exports = { compatibleRequest };

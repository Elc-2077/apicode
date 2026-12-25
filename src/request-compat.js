// At most one change per rejection. Cache only changes proven by a successful request.
const optional = ['stream_options', 'reasoning_effort', 'thinking', 'tool_choice', 'prompt_cache_key'];

function apply(options, key) {
  if (key === 'max_tokens') options.max_completion_tokens = options.max_tokens;
  delete options[key];
}

async function compatibleRequest(send, original, remembered, notice) {
  const opts = { ...original };
  for (const key of remembered) if (key in opts) apply(opts, key);
  const changes = [];
  while (true) {
    try {
      const response = await send(opts);
      for (const key of changes) remembered.add(key);
      return response;
    } catch (err) {
      const status = err.status ?? err.statusCode ?? err.response?.status;
      if (![400, 422].includes(status) || opts.signal?.aborted || changes.length >= 3) throw err;
      const msg = [err.param, err.error?.param, err.message].filter(Boolean).join(' ').toLowerCase();
      let field = optional.find(k => opts[k] && new RegExp('\\b' + k + '\\b').test(msg));
      if (!field && opts.thinking && /\bbudget_tokens\b/.test(msg)) field = 'thinking';
      if (!field && opts.reasoning_effort && /\breasoning[. ]/.test(msg)) field = 'reasoning_effort';
      if (opts.max_tokens && /\bmax_completion_tokens\b/.test(msg) && !opts.onEvent) field = 'max_tokens';
      if (!field) throw err;
      apply(opts, field);
      changes.push(field);
      if (notice) notice('\n模型接口拒绝参数 ' + field +
        (field === 'max_tokens' ? '，改用 max_completion_tokens' : '，移除该可选参数') + '，使用原模型重试。\n');
    }
  }
}

module.exports = { compatibleRequest };

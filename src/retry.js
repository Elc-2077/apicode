/**
 * API 限流 / 服务端错误重试：指数退避 + 抖动 + 尊重 Retry-After 头。
 *
 * 可重试：HTTP 408 / 409 / 429 / 5xx、网络错误（ECONNRESET/ETIMEDOUT/ENOTFOUND/fetch failed 等）。
 * 不可重试：其余 4xx（如 400/401/403/404）以及主动中断（AbortError）。
 */

function parseRetryAfter(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const t = Date.parse(s);
  if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
  return null;
}

function getStatus(err) {
  if (!err) return null;
  return err.status || err.statusCode || (err.response && err.response.status) || (err.error && (err.error.status || err.error.code)) || null;
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.code === 'ERR_CANCELED') return false;
  const status = getStatus(err);
  if (status) return status === 408 || status === 409 || status === 429 || status >= 500;
  const code = String(err.code || '');
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_|ECONNABORTED)/.test(code)) return true;
  if (/^(TypeError: )?fetch failed/i.test(String(err.message || ''))) return true;
  return false;
}

function retryDelayMs(attempt, err, opts = {}) {
  const base = Number(opts.baseDelayMs) > 0 ? Number(opts.baseDelayMs) : 500;
  const max = Number(opts.maxDelayMs) > 0 ? Number(opts.maxDelayMs) : 30000;
  const factor = Number(opts.factor) > 1 ? Number(opts.factor) : 2;
  let ra = null;
  if (err) {
    if (err.headers && typeof err.headers.get === 'function') ra = err.headers.get('retry-after');
    else if (err.headers && err.headers['retry-after']) ra = err.headers['retry-after'];
    else if (err.response && err.response.headers) ra = err.response.headers['retry-after'] || err.response.headers.get && err.response.headers.get('retry-after');
  }
  const fromHeader = parseRetryAfter(ra);
  if (fromHeader != null) return Math.min(max, fromHeader);
  const exp = Math.min(max, base * Math.pow(factor, attempt));
  const jitter = Number(opts.jitter) >= 0 ? Number(opts.jitter) : 0.2;
  return Math.round(exp * (1 - jitter + Math.random() * jitter * 2));
}

/**
 * 带重试地执行 fn(attempt)。
 * @param {Function} fn
 * @param {{retries?:number, baseDelayMs?:number, maxDelayMs?:number, onRetry?:Function, isRetryable?:Function, sleep?:Function, signal?:AbortSignal}} opts
 */
async function withRetry(fn, opts = {}) {
  const retries = Number.isFinite(Number(opts.retries)) ? Math.max(0, Number(opts.retries)) : 3;
  const check = opts.isRetryable || isRetryableError;
  const sleep = opts.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.signal && opts.signal.aborted) throw (lastErr || Object.assign(new Error('已中断'), { name: 'AbortError' }));
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || !check(err)) throw err;
      const delay = retryDelayMs(attempt, err, opts);
      if (opts.onRetry) { try { opts.onRetry({ attempt: attempt + 1, delay, error: err }); } catch (e) { /* ignore */ } }
      await sleep(delay);
    }
  }
  throw lastErr;
}

module.exports = { withRetry, isRetryableError, retryDelayMs, parseRetryAfter };

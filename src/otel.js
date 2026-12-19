/**
 * OpenTelemetry OTLP/HTTP (JSON) 导出：把 trace span 以 OTLP traces 格式发到
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT 或 OTEL_EXPORTER_OTLP_ENDPOINT + /v1/traces。
 * 未配置端点时为 no-op；网络错误静默忽略（不阻塞主流程，超时 3 秒）。
 */

function hexId(id, len) {
  const s = String(id || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  if (!s) return '0'.repeat(len);
  return (s + '0'.repeat(len)).slice(0, len);
}

function endpoint() {
  if (process.env.APICODE_OTEL === 'off' || process.env.APICODE_OTEL === '0') return '';
  if (process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!base) return '';
  return base.replace(/\/+$/, '') + '/v1/traces';
}

function serviceName() {
  return process.env.OTEL_SERVICE_NAME || 'apicode';
}

/** span（logger.startSpan 生成的对象）→ OTLP span JSON */
function spanToOtlp(span, traceId) {
  const startNs = String(BigInt(Math.round((span.startedAt || Date.now()) * 1e6)));
  const endMs = span.endedAt || (span.startedAt || Date.now()) + (span.durationMs || 0);
  const endNs = String(BigInt(Math.round(endMs * 1e6)));
  const attrs = Object.entries(span.attrs || {}).map(([k, v]) => ({
    key: k,
    value: typeof v === 'number' ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === 'boolean' ? { boolValue: v } : { stringValue: String(v) }
  }));
  if (span.status) attrs.push({ key: 'apicode.status', value: { stringValue: String(span.status) } });
  if (span.error) attrs.push({ key: 'error.message', value: { stringValue: String(span.error) } });
  const status = span.status === 'error' ? { code: 2, message: String(span.error || 'error') } : { code: 1 };
  return {
    traceId: hexId(span.traceId || traceId, 32),
    spanId: hexId(span.id, 16),
    name: String(span.name || 'span'),
    kind: 1,
    startTimeUnixNano: startNs,
    endTimeUnixNano: endNs,
    attributes: attrs,
    status
  };
}

/** 把一组 span 打包成 OTLP ExportTraceServiceRequest */
function buildOtlpPayload(spans, opts = {}) {
  const byTrace = new Map();
  for (const s of spans || []) {
    const tid = hexId(s.traceId, 32);
    if (!byTrace.has(tid)) byTrace.set(tid, []);
    byTrace.get(tid).push(spanToOtlp(s, tid));
  }
  const resourceAttributes = [
    { key: 'service.name', value: { stringValue: opts.serviceName || serviceName() } },
    { key: 'service.version', value: { stringValue: String(opts.version || '') } }
  ];
  return {
    resourceSpans: [{
      resource: { attributes: resourceAttributes },
      scopeSpans: [{
        scope: { name: 'apicode', version: String(opts.version || '') },
        spans: Array.from(byTrace.values()).flat()
      }]
    }]
  };
}

/** 导出单个 span（fire-and-forget）；返回 Promise<{sent:boolean, reason?:string}> */
async function exportSpan(span, opts = {}) {
  const url = opts.url || endpoint();
  if (!url || !span) return { sent: false, reason: '未配置 OTEL 端点' };
  const payload = buildOtlpPayload([span], opts);
  const fetchImpl = opts.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') return { sent: false, reason: 'fetch 不可用' };
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs || 3000) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (process.env.OTEL_EXPORTER_OTLP_HEADERS) {
      for (const pair of process.env.OTEL_EXPORTER_OTLP_HEADERS.split(',')) {
        const i = pair.indexOf('=');
        if (i > 0) headers[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
      }
    }
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl ? ctrl.signal : undefined });
    return { sent: !!(res && (res.ok || res.status < 400)), status: res && res.status };
  } catch (e) {
    return { sent: false, reason: String(e && e.message || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 导出整个 trace 的所有 span */
async function exportTrace(trace, opts = {}) {
  if (!trace || !Array.isArray(trace.spans)) return { sent: false, reason: '空 trace' };
  const url = opts.url || endpoint();
  if (!url) return { sent: false, reason: '未配置 OTEL 端点' };
  const spans = trace.spans.map(s => Object.assign({ traceId: trace.id, startedAt: trace.startedAt }, s));
  const fetchImpl = opts.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') return { sent: false, reason: 'fetch 不可用' };
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(buildOtlpPayload(spans, opts)) });
    return { sent: !!(res && (res.ok || res.status < 400)), status: res && res.status };
  } catch (e) {
    return { sent: false, reason: String(e && e.message || e) };
  }
}

module.exports = { endpoint, serviceName, spanToOtlp, buildOtlpPayload, exportSpan, exportTrace };

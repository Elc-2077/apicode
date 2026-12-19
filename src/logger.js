/**
 * 可观测性：日志分级 + 调用链 trace + 工具/模型耗时。
 *
 * - 日志级别：APICODE_LOG_LEVEL = silent | error | warn | info | debug（默认 warn；--debug 时为 debug）
 *   日志写到 ~/.api-usage-tracker/logs/apicode-YYYYMMDD.log（JSON Lines），同时按级别输出到 stderr（debug 时才输出 info）。
 * - trace：每次用户请求一个 traceId，模型请求 / 每次工具调用各记一个 span（开始/结束/耗时/状态）。
 *   内存里保留最近一次 trace，可用 /trace 查看，或设置 APICODE_TRACE_FILE 把每个 span 追加写入 JSONL 文件。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { maskSecrets, maskFields } = require('./secrets');

const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

function logDir() {
  return process.env.APICODE_LOG_DIR || path.join(os.homedir(), '.api-usage-tracker', 'logs');
}

function resolveLevel(explicit) {
  const raw = String(explicit || process.env.APICODE_LOG_LEVEL || 'warn').toLowerCase();
  return raw in LEVELS ? raw : 'warn';
}

class Logger {
  constructor(opts = {}) {
    this.level = resolveLevel(opts.level);
    this.file = opts.file || null; // 为 null 时惰性落到 logs 目录；false 表示不写文件
    this.stderr = opts.stderr !== false;
    this._traces = new Map();
    this._lastTraceId = null;
  }

  setLevel(level) {
    if (String(level).toLowerCase() in LEVELS) this.level = String(level).toLowerCase();
    return this.level;
  }

  _logFile() {
    if (this.file === false) return null;
    if (this.file) return this.file;
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return path.join(logDir(), `apicode-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.log`);
  }

  _emit(level, msg, fields) {
    if (LEVELS[level] > LEVELS[this.level]) return;
    // 日志脱敏：消息与字段中的 API Key / Bearer 令牌等一律替换为 ***
    const safeMsg = maskSecrets(String(msg == null ? '' : msg));
    const safeFields = fields ? maskFields(fields) : {};
    const entry = Object.assign({ ts: new Date().toISOString(), level, msg: safeMsg }, safeFields);
    if (this.stderr && LEVELS[level] >= LEVELS.warn) {
      try { process.stderr.write(`[apicode:${level}] ${entry.msg}\n`); } catch (e) { /* ignore */ }
    }
    const f = this._logFile();
    if (!f) return;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, JSON.stringify(entry) + '\n', 'utf8');
    } catch (e) { /* 日志写失败不影响主流程 */ }
  }

  error(msg, fields) { this._emit('error', msg, fields); }
  warn(msg, fields) { this._emit('warn', msg, fields); }
  info(msg, fields) { this._emit('info', msg, fields); }
  debug(msg, fields) { this._emit('debug', msg, fields); }

  // ─────────── trace ───────────

  newTraceId() {
    return crypto.randomBytes(6).toString('hex');
  }

  startTrace(name) {
    const id = this.newTraceId();
    const trace = { id, name: String(name || 'request'), startedAt: Date.now(), spans: [] };
    this._traces.set(id, trace);
    this._lastTraceId = id;
    // 只保留最近 20 条
    if (this._traces.size > 20) {
      const first = this._traces.keys().next().value;
      this._traces.delete(first);
    }
    return id;
  }

  /** 开始一个 span，返回 end(extra) 函数 */
  startSpan(traceId, name, attrs) {
    const trace = this._traces.get(traceId) || this._traces.get(this._lastTraceId);
    const span = {
      id: crypto.randomBytes(4).toString('hex'),
      traceId: trace ? trace.id : traceId || null,
      name: String(name || 'span'),
      startedAt: Date.now(),
      attrs: attrs || {}
    };
    if (trace) trace.spans.push(span);
    this.debug('span.start', { span: span.name, traceId: span.traceId, attrs: span.attrs });
    const end = (extra) => {
      span.endedAt = Date.now();
      span.durationMs = span.endedAt - span.startedAt;
      if (extra && typeof extra === 'object') Object.assign(span, extra);
      this.debug('span.end', { span: span.name, traceId: span.traceId, durationMs: span.durationMs, status: span.status || 'ok' });
      this._appendTraceFile(span);
      // OpenTelemetry 导出（仅在配置了 OTEL_EXPORTER_OTLP_ENDPOINT 时生效，失败静默忽略）
      try {
        const otel = require('./otel');
        if (otel.endpoint()) otel.exportSpan(span).catch(() => {});
      } catch (e) { /* ignore */ }
      return span;
    };
    return end;
  }

  _appendTraceFile(span) {
    const file = process.env.APICODE_TRACE_FILE;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(maskFields(span)) + '\n', 'utf8');
    } catch (e) { /* ignore */ }
  }

  getTrace(id) {
    const t = this._traces.get(id || this._lastTraceId);
    if (!t) return null;
    return {
      id: t.id, name: t.name, startedAt: t.startedAt,
      durationMs: Date.now() - t.startedAt,
      spans: t.spans.map(s => ({ name: s.name, durationMs: s.durationMs ?? (Date.now() - s.startedAt), status: s.status || 'ok', attrs: s.attrs || {}, error: s.error || undefined }))
    };
  }

  lastTrace() { return this.getTrace(this._lastTraceId); }
}

// 进程级单例（测试可自行 new Logger）
const defaultLogger = new Logger();

module.exports = { Logger, defaultLogger, LEVELS, resolveLevel, logDir };

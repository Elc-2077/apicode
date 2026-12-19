/**
 * 子 Agent 任务调度器：全局并发上限 + 优先级队列。
 *
 * 同一时刻最多 limit 个子 Agent 在运行，超出的按优先级（数值越大越优先，同优先级 FIFO）排队。
 * 子 Agent 内部再创建子任务（嵌套）时，通过 AsyncLocalStorage 识别「当前已在某个调度槽内」，
 * 直接内联执行而不重新排队，避免父任务占着槽位等子任务、子任务又排队等槽位的死锁。
 */

const { AsyncLocalStorage } = require('async_hooks');

const DEFAULT_CONCURRENCY = 4;

function normalizeLimit(v, fallback = DEFAULT_CONCURRENCY) {
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return Math.max(1, Math.floor(n));
  return fallback;
}

class TaskScheduler {
  constructor(opts = {}) {
    const envLimit = Number(process.env.APICODE_SUBAGENT_CONCURRENCY);
    this.limit = normalizeLimit(opts.limit != null ? opts.limit : (Number.isFinite(envLimit) && envLimit > 0 ? envLimit : DEFAULT_CONCURRENCY));
    this.running = 0;
    this.completed = 0;
    this.queue = [];
    this._seq = 0;
    this._als = new AsyncLocalStorage();
  }

  /** 动态调整并发上限；调大后立即放行排队中的任务 */
  setLimit(n) {
    const next = normalizeLimit(n, this.limit);
    this.limit = next;
    this._drain();
    return this.limit;
  }

  /**
   * 在并发上限内执行 fn。返回与 fn 结果一致的 Promise。
   * opts: { label, priority }
   */
  run(fn, opts = {}) {
    if (typeof fn !== 'function') return Promise.reject(new TypeError('TaskScheduler.run 需要函数'));
    // 已在调度槽内（嵌套子任务）：直接执行，不排队、不占新槽位
    if (this._als.getStore() === this) {
      return Promise.resolve().then(() => fn());
    }
    const priority = Number.isFinite(Number(opts.priority)) ? Number(opts.priority) : 0;
    const label = String(opts.label == null ? '' : opts.label);
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, label, priority, seq: ++this._seq, resolve, reject });
      this.queue.sort((a, b) => (b.priority - a.priority) || (a.seq - b.seq));
      this._drain();
    });
  }

  _drain() {
    while (this.running < this.limit && this.queue.length) {
      const item = this.queue.shift();
      this.running++;
      Promise.resolve()
        .then(() => this._als.run(this, () => item.fn()))
        .then(
          (v) => { this.running--; this.completed++; this._drain(); item.resolve(v); },
          (e) => { this.running--; this.completed++; this._drain(); item.reject(e); }
        );
    }
  }

  /** 调度器状态（不暴露任务内部 id） */
  stats() {
    return {
      limit: this.limit,
      running: this.running,
      queued: this.queue.length,
      completed: this.completed,
      queuedLabels: this.queue.map(q => q.label).filter(Boolean).slice(0, 10)
    };
  }
}

function createScheduler(opts) {
  return new TaskScheduler(opts);
}

module.exports = { TaskScheduler, createScheduler, normalizeLimit, DEFAULT_CONCURRENCY };

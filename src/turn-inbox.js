// A single consumer owns the model loop. Pending prompts never share a confirmation grant.
class TurnInbox {
  constructor() {
    this.queue = [];
    this.steering = [];
    this.pending = null;
    this.paused = false;
  }
  submit(raw, running) {
    const text = String(raw || '').trim();
    if (/^\/queue(?:\s|$)/.test(text)) {
      const arg = text.slice(6).trim();
      if (arg === 'clear') { this.queue.length = 0; this.paused = false; }
      if (arg === 'run' && !running && this.queue.length) { this.paused = false; return { next: this.queue.shift(), queued: true }; }
      if (arg && !['run','clear'].includes(arg)) this.queue.push(arg);
      return { notice: this.queue.length ? this.queue.map((q,i) => (i+1) + '. ' + q.slice(0,100)).join('\n') : '队列为空' };
    }
    if (/^\/steer(?:\s|$)/.test(text)) {
      const value = text.slice(6).trim();
      if (!running || !value) return { notice: '任务执行中使用 /steer 追加要求' };
      this.steering.push(value);
      return { notice: '已收到追加要求，将在下一轮模型请求前处理' };
    }
    if (this.pending && text.startsWith('/')) return { notice: '请先回答当前问题，或按 Esc 中断' };
    if (this.pending) {
      const { options, finish } = this.pending;
      const n = Number(text);
      if (options.length && /^\d+$/.test(text) && (!options[n-1] || n < 1)) return { notice: '请选择有效编号或输入文字' };
      finish(/^\d+$/.test(text) && options[n-1] || text);
      return { notice: '已提交回答' };
    }
    if (!running) return { next: text };
    if (text.startsWith('/')) return { notice: '请等任务完成后使用此命令。当前可用 /queue、/progress、/steer' };
    this.queue.push(text);
    return { notice: '消息已排队，第 ' + this.queue.length + ' 条 · /queue 查看队列' };
  }
  take() { return this.steering.splice(0); }
  ask({ question, options = [] }, signal, show) {
    if (this.pending) return Promise.resolve('另一个问题正在等待回答，请稍后重试。');
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      const abort = () => finish(null);
      const finish = answer => {
        this.pending = null;
        signal?.removeEventListener('abort', abort);
        resolve(answer);
      };
      this.pending = { options, finish };
      signal?.addEventListener('abort', abort, { once: true });
      show([question, ...options.map((t,i) => (i+1)+'. '+t), '输入编号或文字作答，Esc 中断'].join('\n'));
    });
  }
}
module.exports = { TurnInbox };

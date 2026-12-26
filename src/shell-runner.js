const { spawn } = require('node:child_process');

// 内置 Windows 包装器在命令执行前等待 go，并在转发命令输出前单独报告退出状态。
// 准备阶段失败时不发送 go，因此即使包装器稍后恢复，原命令也不会执行。
function runShellAsync(command, cwd, opts = {}) {
  const timeoutMs = opts.timeoutMs || 120000;
  const setupTimeoutMs = opts.setupTimeoutMs || 15000;
  const maxBuffer = opts.maxBuffer || 10 * 1024 * 1024;
  return new Promise(resolve => {
    let child, timer, handshake = false;
    let started = false, exited = false, done = false;
    let timedOut = false, aborted = false, truncated = false;
    let stdout = '', stderr = '', control = '';

    function finish(code, signal, error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener?.('abort', abort);
      const complete = started && !timedOut && !aborted && !truncated &&
        !error && code != null && (!handshake || exited);
      resolve({
        code, signal, error, timedOut, aborted, truncated, started, complete,
        timeoutMs: started ? timeoutMs : setupTimeoutMs,
        stdout: stdout + (truncated ? '\n... [输出过长，已截断]' : ''),
        stderr: stderr + control
      });
    }

    function stop() {
      if (!child || child.killed || child.exitCode !== null) return;
      if (handshake && !started) child.stdin.destroy();
      const kill = () => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } };
      if (process.platform !== 'win32' || !child.pid) return kill();
      try {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', kill);
        killer.once('exit', code => { if (code) kill(); });
      } catch { kill(); }
    }
    function abort() { aborted = true; stop(); }
    function arm(ms) {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; stop(); }, ms);
      timer.unref?.();
    }
    function append(which, text) {
      if (truncated || !text) return;
      const room = maxBuffer - (which === 'stdout' ? stdout : stderr).length;
      if (which === 'stdout') stdout += text.slice(0, room);
      else stderr += text.slice(0, room);
      if (text.length > room) { truncated = true; stop(); }
    }
    function readError(text) {
      if (!handshake || exited) return append('stderr', text);
      control += text;
      const newline = control.indexOf('\n');
      if (newline < 0 && control.length < 64) return;
      const header = control.slice(0, newline).trim();
      if (!started && header === 'APICODE_READY' && newline >= 0) {
        if (done || timedOut || aborted || truncated || opts.signal?.aborted) return;
        try {
          opts.onStart?.();
          started = true;
          // 工作负载由 Job Object 精确计时，外层另留少量进程回收时间。
          arm(timeoutMs + 3000);
          child.stdin.end('go\n');
        } catch (e) { stop(); finish(null, null, e.message); }
      } else if (started && newline >= 0 && (header === 'APICODE_EXIT' || header === 'APICODE_TIMEOUT')) {
        exited = true;
        if (header === 'APICODE_TIMEOUT') timedOut = true;
      } else {
        // 尚未就绪时出现启动错误，保留原诊断，但不接受随后输出的控制标记。
        append('stderr', control);
        control = '';
        child.stderr.removeListener('data', readError);
        child.stderr.on('data', c => append('stderr', c));
        if (!started) child.stdin.end();
        return;
      }
      const rest = control.slice(newline + 1);
      control = '';
      if (rest) readError(rest);
    }

    if (opts.signal?.aborted) { aborted = true; return finish(null); }
    try {
      const w = opts.sandbox?.wrap?.(command, cwd, { timeoutMs, handshake: true });
      if (w?.refused) return finish(null, null, w.reason || '沙箱拒绝执行');
      handshake = w?.handshake === true;
      if (!handshake) opts.onStart?.();
      child = spawn(w ? w.command : command, w?.args || [], {
        cwd, shell: w?.shell !== false, windowsHide: true,
        stdio: [handshake ? 'pipe' : 'ignore', 'pipe', 'pipe'], env: w?.env || opts.env || process.env
      });
      started = !handshake && !!child.pid;
    } catch (e) { return finish(null, null, e.message); }

    child.stdin?.on('error', () => { /* 包装器退出，使用 close 事件判定执行状态 */ });
    child.stdout.setEncoding('utf8').on('data', c => append('stdout', c));
    child.stderr.setEncoding('utf8').on('data', readError);
    child.once('error', e => finish(null, null, e.message));
    child.once('close', (code, signal) => finish(code, signal));
    arm(handshake ? setupTimeoutMs : timeoutMs);
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener?.('abort', abort, { once: true });
  });
}

module.exports = { runShellAsync };

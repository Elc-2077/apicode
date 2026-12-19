/**
 * Hooks 系统：在工具执行前后 / 用户提交提示词 / 回合结束时执行外部命令，
 * 可注入上下文或拦截（退出码 2 或输出 {"decision":"block"}）。
 *
 * 配置（config.json 的 hooks 字段，或 ~/.api-usage-tracker/hooks.json）：
 *   "hooks": {
 *     "PreToolUse":  [{ "matcher": "run_shell|write_file", "command": "node scripts/audit.js", "timeout": 10000 }],
 *     "PostToolUse": [{ "matcher": "*", "command": "node scripts/format-log.js" }],
 *     "UserPromptSubmit": [{ "command": "node scripts/prompt-guard.js" }],
 *     "Stop": [{ "command": "node scripts/notify.js" }],
 *     "SessionStart": [{ "command": "node scripts/load-context.js" }],
 *     "SessionEnd": [{ "command": "node scripts/save-context.js" }],
 *     "PreCompact": [{ "command": "node scripts/backup-before-compact.js" }],
 *     "SubagentStop": [{ "command": "node scripts/log-subagent.js" }],
 *     "Notification": [{ "command": "node scripts/notify.js" }]
 *   }
 *
 * 事件说明：
 *   PreToolUse / PostToolUse  工具执行前后（matcher 匹配工具名）
 *   UserPromptSubmit          用户提交提示词后、发给模型前（可拦截 / 附加上下文）
 *   Stop                      一轮回答结束
 *   SessionStart              会话首次运行前（附加上下文注入首条消息）
 *   SessionEnd                会话退出时（仅记录，不拦截）
 *   PreCompact                上下文压缩前（退出码 2 可取消本次压缩；additionalContext 追加进摘要提示）
 *   SubagentStop              子 Agent 完成时（payload: subagent / description / result）
 *   Notification              需要提醒用户时（后台任务完成等）
 *
 * 运行时给 hook 进程：stdin = JSON 事件数据；环境变量 APICODE_HOOK_EVENT、APICODE_HOOK_TOOL。
 * 约定与 Claude Code 一致：
 *   - 退出码 0：继续；stdout 若是 JSON，可带 { "decision": "allow"|"block", "reason": "...", "additionalContext": "..." }
 *   - 退出码 2：拦截本次操作（reason 取 stderr 或 JSON.reason）
 *   - 其他非 0：仅记录警告，不拦截
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const DEFAULT_TIMEOUT = 15000;
const MAX_OUTPUT = 16 * 1024;

function loadHookConfig(config, rootDir) {
  const fromCfg = config && config.hooks && typeof config.hooks === 'object' ? config.hooks : null;
  let fromFile = null;
  try {
    const f = path.join(os.homedir(), '.api-usage-tracker', 'hooks.json');
    if (fs.existsSync(f)) fromFile = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) { fromFile = null; }
  let proj = null;
  if (rootDir) {
    try {
      const f = path.join(rootDir, '.apicode', 'hooks.json');
      if (fs.existsSync(f)) proj = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) { proj = null; }
  }
  // 插件清单里声明的 hooks
  let fromPlugins = [];
  try {
    for (const p of require('./marketplace').loadPlugins(rootDir)) if (p.hooks) fromPlugins.push(p.hooks);
  } catch (e) { fromPlugins = []; }
  const merged = {};
  for (const src of [fromCfg, fromFile, proj, ...fromPlugins]) {
    if (!src || typeof src !== 'object') continue;
    const obj = src.hooks && typeof src.hooks === 'object' ? src.hooks : src;
    for (const [ev, list] of Object.entries(obj)) {
      if (!Array.isArray(list)) continue;
      merged[ev] = (merged[ev] || []).concat(list.filter(x => x && (x.command || x.cmd)).map(x => ({
        matcher: x.matcher ? String(x.matcher) : '*',
        command: String(x.command || x.cmd),
        timeout: Number(x.timeout) > 0 ? Number(x.timeout) : DEFAULT_TIMEOUT
      })));
    }
  }
  return merged;
}

function matcherMatches(matcher, value) {
  const m = String(matcher || '*').trim();
  if (!m || m === '*') return true;
  try { return new RegExp(m).test(String(value || '')); } catch (e) { return m === String(value || ''); }
}

function runOne(hook, event, payload, opts = {}) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    let child;
    try {
      child = spawn(hook.command, {
        cwd: opts.cwd || process.cwd(),
        shell: true,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { APICODE_HOOK_EVENT: event, APICODE_HOOK_TOOL: payload && payload.tool_name ? String(payload.tool_name) : '' }, opts.env || {})
      });
    } catch (e) {
      resolve({ ok: false, exitCode: null, stdout: '', stderr: '', error: e.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(Object.assign({ ok: true, exitCode: r.exitCode ?? null, timedOut, stdout: stdout.slice(0, MAX_OUTPUT), stderr: stderr.slice(0, MAX_OUTPUT) }, r.extra || {}));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (isWin && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      finish({ exitCode: null, extra: { error: 'hook 超时' } });
    }, hook.timeout || DEFAULT_TIMEOUT);
    if (timer && typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (c) => { if (stdout.length < MAX_OUTPUT) stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { if (stderr.length < MAX_OUTPUT) stderr += c.toString('utf8'); });
    child.on('error', (e) => finish({ exitCode: null, extra: { error: e.message } }));
    child.on('close', (code) => finish({ exitCode: code }));
    // 子进程可能不读 stdin 就退出（如 `exit 1`）：吞掉 EPIPE，避免未处理的 error 事件让测试/主进程崩溃
    if (child.stdin) child.stdin.on('error', () => { /* ignore EPIPE */ });
    try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(JSON.stringify(payload || {})); } catch (e) { /* ignore */ }
  });
}

/**
 * 运行某事件的全部匹配 hooks。
 * @returns {Promise<{blocked:boolean, reason:string, contexts:string[], results:Array}>}
 */
async function runHooks(hooksConfig, event, payload, opts = {}) {
  const out = { blocked: false, reason: '', contexts: [], results: [] };
  const list = (hooksConfig && Array.isArray(hooksConfig[event])) ? hooksConfig[event] : [];
  if (!list.length) return out;
  const toolName = (payload && (payload.tool_name || payload.tool)) || '';
  for (const hook of list) {
    if (event === 'PreToolUse' || event === 'PostToolUse') {
      if (!matcherMatches(hook.matcher, toolName)) continue;
    }
    const r = await runOne(hook, event, payload, opts);
    out.results.push({ event, command: hook.command, exitCode: r.exitCode, timedOut: r.timedOut, error: r.error });
    let parsed = null;
    try { if (r.stdout && r.stdout.trim().startsWith('{')) parsed = JSON.parse(r.stdout.trim()); } catch (e) { parsed = null; }
    if (parsed && typeof parsed.additionalContext === 'string' && parsed.additionalContext.trim()) {
      out.contexts.push(parsed.additionalContext.trim());
    }
    const blockDecision = parsed && (parsed.decision === 'block' || parsed.decision === 'deny' || parsed.decision === 'deny_all');
    if (r.exitCode === 2 || blockDecision) {
      out.blocked = true;
      out.reason = (parsed && parsed.reason) || (r.stderr && r.stderr.trim()) || (r.stdout && r.stdout.trim()) || `hook 拦截（${hook.command}）`;
      // PreToolUse / UserPromptSubmit 遇到拦截立即停止；PostToolUse 记录但不回滚
      if (event !== 'PostToolUse') break;
    }
  }
  return out;
}

/** 触发事件 hooks（不抛异常；供 SessionStart / SessionEnd / Notification 等旁路事件使用） */
async function fireHooks(hooksConfig, event, payload, opts = {}) {
  try { return await runHooks(hooksConfig, event, Object.assign({ event }, payload || {}), opts); }
  catch (e) { return { blocked: false, reason: '', contexts: [], results: [], error: String(e && e.message || e) }; }
}

module.exports = { loadHookConfig, runHooks, fireHooks, matcherMatches, runOne };

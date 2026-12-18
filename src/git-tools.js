/**
 * Git 工具：用 git 可执行文件（execFile，不经过 shell，避免命令注入）完成
 * status / diff / log / blame / commit。
 */

const { execFile } = require('child_process');

const GIT_TIMEOUT = 30000;

function gitExec(args, cwd, opts = {}) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd,
      timeout: opts.timeoutMs || GIT_TIMEOUT,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8'
    }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, code: err.code != null ? err.code : 1, stdout: String(stdout || ''), stderr: String(stderr || err.message || '') });
      } else {
        resolve({ ok: true, code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

async function gitStatus(cwd) {
  const r = await gitExec(['status', '--short', '--branch'], cwd);
  if (!r.ok) return { ok: false, error: r.stderr.trim() || 'git status 失败' };
  return { ok: true, text: r.stdout.trim() || '(工作区干净)' };
}

async function gitDiff(cwd, args = {}) {
  const a = ['diff', '--no-color'];
  if (args.staged) a.push('--cached');
  if (args.ref) a.push(String(args.ref));
  if (args.path) a.push('--', String(args.path));
  const r = await gitExec(a, cwd);
  if (!r.ok) return { ok: false, error: r.stderr.trim() || 'git diff 失败' };
  return { ok: true, text: r.stdout.trim() ? r.stdout : '(没有差异)' };
}

async function gitLog(cwd, args = {}) {
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 15));
  const a = ['log', `-n`, String(limit), '--date=short', '--pretty=format:%h %ad %an: %s'];
  if (args.ref) a.push(String(args.ref));
  if (args.path) a.push('--', String(args.path));
  const r = await gitExec(a, cwd);
  if (!r.ok) return { ok: false, error: r.stderr.trim() || 'git log 失败' };
  return { ok: true, text: r.stdout.trim() || '(没有提交记录)' };
}

async function gitBlame(cwd, args = {}) {
  const file = String(args.file || args.path || '').trim();
  if (!file) return { ok: false, error: '缺少 file' };
  const a = ['blame', '--date=short'];
  if (args.startLine) a.push('-L', `${Math.max(1, Number(args.startLine) || 1)},${Math.max(1, Number(args.endLine) || Number(args.startLine) || 1)}`);
  a.push('--', file);
  const r = await gitExec(a, cwd);
  if (!r.ok) return { ok: false, error: r.stderr.trim() || 'git blame 失败' };
  return { ok: true, text: r.stdout.trim() || '(无内容)' };
}

async function gitCommit(cwd, args = {}) {
  const message = String(args.message || '').trim();
  if (!message) return { ok: false, error: '缺少提交信息 message' };
  if (args.addAll !== false) {
    const stage = await gitExec(['add', '-A'], cwd);
    if (!stage.ok) return { ok: false, error: stage.stderr.trim() || 'git add 失败' };
  }
  const r = await gitExec(['commit', '-m', message], cwd);
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout).trim() || 'git commit 失败' };
  return { ok: true, text: (r.stdout + r.stderr).trim() };
}

module.exports = { gitExec, gitStatus, gitDiff, gitLog, gitBlame, gitCommit };

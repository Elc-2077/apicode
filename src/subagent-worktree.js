/**
 * 写操作子 Agent 的 git worktree 物理隔离：
 *   - 只读子 Agent（工具白名单里没有任何写工具）共享主工作区；
 *   - 写操作子 Agent 默认自动进入独立 worktree（分支 apicode/sub-xxx），互不干扰；
 *   - 子 Agent 结束后把改动提交到自己的分支（干净 diff），记录到待验收列表；
 *   - 主 Agent 用 worktree 工具验收：list / diff / accept（git apply --3way 合并进主工作区）/ discard。
 * 配置：config.subagentWorktree = true | false | 'auto'（默认 auto）；task.isolation = 'worktree' | 'none' | 'auto' 可单任务覆盖。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createWorktree, listWorktrees } = require('./checkpoints');

/** 会改动工作区的工具（出现在子 Agent 工具白名单里即视为写操作子 Agent） */
const WRITE_TOOLS = new Set([
  'write_file', 'edit_file', 'batch_edit', 'create_dir', 'ast_edit', 'apply_patch',
  'notebook_edit', 'notebook_execute', 'run_shell', 'run_build', 'run_tests',
  'git_commit', 'memory_write'
]);

function git(rootDir, args, opts = {}) {
  return execFileSync('git', args, Object.assign({ cwd: rootDir, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }, opts || {}));
}

function isGitRepo(dir) {
  try {
    const out = git(dir, ['rev-parse', '--is-inside-work-tree']);
    return String(out).trim() === 'true';
  } catch (e) { return false; }
}

/** 判断一组工具白名单是否只读（null / 空 = 拥有全部工具，不算只读） */
function isReadOnlyTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return false;
  return !tools.some(t => WRITE_TOOLS.has(String(t)));
}

/**
 * 是否需要 worktree 隔离。
 * @param {object} task task 工具参数
 * @param {object|null} def 类型化子 Agent 定义
 * @param {object} config 父 Agent 配置
 * @param {string[]|null} allowedTools 解析后的子 Agent 工具白名单
 */
function resolveIsolation(task, def, config, allowedTools) {
  const req = task && task.isolation;
  if (req === 'worktree') return true;
  if (req === 'none' || req === false) return false;
  const cfg = config && config.subagentWorktree;
  if (cfg === false || cfg === 'none') return false;
  if (cfg === true || cfg === 'worktree' || cfg === 'always') return true;
  // auto：只读调研共享工作区，涉及改文件的子 Agent 进独立 worktree
  return !isReadOnlyTools(allowedTools);
}

function makeId() {
  return 'wt-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

/**
 * 为一个子 Agent 创建独立 worktree。
 * @returns {{ id:string, rootDir:string, path:string, branch:string, base:string, createdAt:number, remove:Function }}
 */
function prepareSubagentWorktree(rootDir, opts = {}) {
  const repo = path.resolve(rootDir);
  const id = opts.id || makeId();
  let base = '';
  try { base = String(git(repo, ['rev-parse', 'HEAD'])).trim(); } catch (e) { base = ''; }
  const wt = createWorktree(repo, id, {
    branch: 'apicode/' + id,
    baseDir: opts.baseDir || path.join(path.dirname(repo), '.apicode-worktrees')
  });
  return {
    id,
    rootDir: repo,
    path: wt.path,
    branch: wt.branch,
    base,
    createdAt: Date.now(),
    remove(force = true) { wt.remove(force); }
  };
}

/**
 * 把 worktree 里的全部改动提交成干净 diff（无改动则不提交）。
 * @returns {{ committed:boolean, files:string[], stat:string, commit:string }}
 */
function commitSubagentWorktree(wt, message) {
  const dir = wt.path;
  try { git(dir, ['add', '-A']); } catch (e) { /* ignore */ }
  let files = [];
  try {
    files = String(git(dir, ['diff', '--cached', '--name-only'])).split('\n').map(s => s.trim()).filter(Boolean);
  } catch (e) { files = []; }
  if (!files.length) return { committed: false, files: [], stat: '', commit: wt.base || '' };
  const msg = String(message || 'apicode subagent changes');
  const commitArgs = ['commit', '-m', msg, '--no-verify'];
  try {
    git(dir, commitArgs);
  } catch (e) {
    // 仓库没配 user.name / user.email 时用兜底身份提交
    git(dir, ['-c', 'user.name=apicode', '-c', 'user.email=apicode@local'].concat(commitArgs));
  }
  const commit = String(git(dir, ['rev-parse', 'HEAD'])).trim();
  let stat = '';
  try { stat = String(git(dir, ['diff', '--stat', (wt.base || (commit + '^')), commit])).trim(); } catch (e) { stat = ''; }
  return { committed: true, files, stat, commit };
}

/** 读取 worktree 分支相对基线（或主工作区 HEAD）的完整补丁 */
function worktreeDiff(wt) {
  const from = wt.base || 'HEAD';
  try {
    return String(git(wt.path, ['diff', '--binary', from + '..HEAD']));
  } catch (e) {
    // 基线不在该 worktree 历史里时退回 HEAD^
    try { return String(git(wt.path, ['diff', '--binary', 'HEAD^..HEAD'])); } catch (e2) { return ''; }
  }
}

/**
 * 验收合并：把 worktree 的干净 diff 应用回主工作区（不自动 commit，由主 Agent 统一验收后决定）。
 * @returns {{ ok:boolean, applied:boolean, files:string[], error?:string }}
 */
function acceptSubagentWorktree(wt) {
  const patch = worktreeDiff(wt);
  if (!patch.trim()) return { ok: true, applied: false, files: [] };
  let files = [];
  try { files = String(git(wt.path, ['diff', '--name-only', (wt.base || 'HEAD^') + '..HEAD'])).split('\n').map(s => s.trim()).filter(Boolean); } catch (e) { files = []; }
  const repo = wt.rootDir || path.resolve(wt.path, '..');
  try {
    execFileSync('git', ['apply', '--3way', '--whitespace=nowarn', '-'], { cwd: repo, input: patch, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    return { ok: true, applied: true, files };
  } catch (e) {
    const err = String((e && e.stderr) || (e && e.message) || e).trim();
    return { ok: false, applied: false, files, error: err };
  }
}

function discardSubagentWorktree(wt) {
  try { if (wt && typeof wt.remove === 'function') wt.remove(true); } catch (e) { /* ignore */ }
}

/** 按登记记录删除 worktree 目录与分支（listPendingWorktrees 里的 rec） */
function removeWorktreeFiles(rec) {
  if (!rec) return;
  const repo = rec.rootDir || process.cwd();
  try { execFileSync('git', ['worktree', 'remove', '--force', rec.path], { cwd: repo, stdio: 'pipe', windowsHide: true }); } catch (e) { /* ignore */ }
  try { execFileSync('git', ['branch', '-D', rec.branch], { cwd: repo, stdio: 'pipe', windowsHide: true }); } catch (e) { /* ignore */ }
}

// ── 待验收 worktree 登记（状态库 kv；不可用时进程内 Map 兜底） ──
const SCOPE = 'worktrees';
const memPending = new Map();

function store() {
  try { return require('./state-store').open(); } catch (e) { return null; }
}

function registerPendingWorktree(rec) {
  const data = Object.assign({}, rec, { registeredAt: Date.now() });
  delete data.remove;
  const st = store();
  if (st) { try { st.setKv(SCOPE, data.id, data); return data; } catch (e) { /* 回退内存 */ } }
  memPending.set(data.id, data);
  return data;
}

function listPendingWorktrees() {
  const st = store();
  if (st) {
    try {
      const rows = st.listKv(SCOPE).map(r => r.value).filter(Boolean);
      return rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    } catch (e) { /* 回退内存 */ }
  }
  return Array.from(memPending.values());
}

function getPendingWorktree(id) {
  const key = String(id || '');
  const st = store();
  if (st) { try { const v = st.getKv(SCOPE, key); if (v) return v; } catch (e) { /* ignore */ } }
  return memPending.get(key) || null;
}

function removePendingWorktree(id) {
  const key = String(id || '');
  const st = store();
  if (st) { try { st.delKv(SCOPE, key); } catch (e) { /* ignore */ } }
  memPending.delete(key);
}

module.exports = {
  WRITE_TOOLS, isGitRepo, isReadOnlyTools, resolveIsolation,
  prepareSubagentWorktree, commitSubagentWorktree, worktreeDiff, acceptSubagentWorktree, discardSubagentWorktree, removeWorktreeFiles,
  registerPendingWorktree, listPendingWorktrees, getPendingWorktree, removePendingWorktree, listWorktrees
};

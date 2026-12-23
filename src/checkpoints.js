/**
 * 步骤级 checkpoint：记录每一步工具调用改动了哪些文件（改动前快照），支持回退到任意一步，
 * 以及用 git worktree 把任务隔离在独立工作目录里执行。
 *
 * 存储：~/.api-usage-tracker/checkpoints/<id>/steps.json + blobs/<n>
 *   step = { id, label, ts, files: [{ path, existed, blob }], commands: [{ cmd, cwd, code }] }
 * 回退语义：rollbackTo(stepId) 把 stepId 及其之后所有步骤涉及的文件恢复为「stepId 开始前」的内容。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const paths = require('./paths');

function checkpointsRoot() {
  return process.env.APICODE_CHECKPOINT_DIR || paths.dataPath('checkpoints');
}

function openStateStore() {
  try { return require('./state-store').open(); } catch (e) { return null; }
}

/** 检查点目录是否位于默认的 checkpoints 根目录下（只有这类检查点把元数据放进统一状态库） */
function isDefaultCheckpointDir(dir) {
  if (process.env.APICODE_CHECKPOINT_DIR) return false;
  const root = path.resolve(checkpointsRoot());
  const abs = path.resolve(dir || '');
  return abs === root || abs.startsWith(root + path.sep);
}

/** 检查点在状态库里的主键（规范化后的绝对路径） */
function cpKey(dir) {
  const abs = path.resolve(dir || '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function createCheckpointStore(opts = {}) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const dir = opts.dir || path.join(checkpointsRoot(), `cp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const blobsDir = path.join(dir, 'blobs');
  const store = {
    rootDir,
    dir,
    steps: [],
    seq: 0,
    _cur: null,
    _blobSeq: 0
  };
  return wrapStore(store);
}

function wrapStore(store) {
  const api = {
    get dir() { return store.dir; },
    get steps() { return store.steps; },
    get current() { return store._cur; },

    /** 开始新的一步；返回 step id */
    beginStep(label, meta) {
      store.seq++;
      const step = { id: `step-${store.seq}`, seq: store.seq, label: String(label || ''), ts: Date.now(), files: [], commands: [], meta: meta || {} };
      store.steps.push(step);
      store._cur = step;
      return step.id;
    },

    /** 修改 absPath 之前调用：在本步里记录该文件改动前的内容（同一步内同一文件只记一次） */
    snapshotFile(absPath, stepId) {
      const step = stepId ? store.steps.find(s => s.id === stepId) : store._cur;
      if (!step) return null;
      const abs = path.resolve(absPath);
      if (step.files.some(f => f.path === abs)) return null;
      let existed = false, blob = null;
      try {
        const st = fs.statSync(abs);
        if (st.isFile()) {
          existed = true;
          fs.mkdirSync(path.join(store.dir, 'blobs'), { recursive: true });
          blob = `blob-${++store._blobSeq}`;
          fs.writeFileSync(path.join(store.dir, 'blobs', blob), fs.readFileSync(abs));
        }
      } catch (e) { existed = false; }
      step.files.push({ path: abs, existed, blob });
      api._persist();
      return { path: abs, existed };
    },

    recordCommand(cmd, cwd, code, stepId) {
      const step = stepId ? store.steps.find(s => s.id === stepId) : store._cur;
      if (!step) return;
      step.commands.push({ cmd: String(cmd || ''), cwd: cwd || store.rootDir, code: code == null ? null : code });
      api._persist();
    },

    list() {
      return store.steps.map(s => ({ id: s.id, seq: s.seq, label: s.label, ts: s.ts, files: s.files.map(f => f.path), commands: s.commands.length }));
    },

    /** 回退到 stepId 开始前的状态；不传 stepId 则撤销全部步骤 */
    rollbackTo(stepId) {
      const idx = stepId ? store.steps.findIndex(s => s.id === stepId || String(s.seq) === String(stepId)) : 0;
      if (idx < 0) return { ok: false, error: `未找到 checkpoint: ${stepId}` };
      const restored = [];
      // 从最新一步倒序恢复，保证同一文件最终回到 stepId 之前的内容
      for (let i = store.steps.length - 1; i >= idx; i--) {
        const step = store.steps[i];
        for (const f of step.files) {
          try {
            if (f.existed && f.blob) {
              const data = fs.readFileSync(path.join(store.dir, 'blobs', f.blob));
              fs.mkdirSync(path.dirname(f.path), { recursive: true });
              fs.writeFileSync(f.path, data);
              restored.push({ path: f.path, action: 'restored' });
            } else {
              try { fs.unlinkSync(f.path); restored.push({ path: f.path, action: 'deleted' }); } catch (e) { /* already gone */ }
            }
          } catch (e) { /* 单个文件失败不影响其余 */ }
        }
      }
      store.steps.splice(idx);
      store._cur = store.steps[store.steps.length - 1] || null;
      api._persist();
      return { ok: true, restored, remaining: store.steps.length };
    },

    _persist() {
      try {
        fs.mkdirSync(store.dir, { recursive: true });
        const data = { rootDir: store.rootDir, dir: store.dir, steps: store.steps, seq: store.seq, blobSeq: store._blobSeq };
        // 默认检查点目录：步骤元数据写入统一状态库（SQLite WAL）；自定义目录（测试 / APICODE_CHECKPOINT_DIR）仍写 steps.json
        if (isDefaultCheckpointDir(store.dir)) {
          const st = openStateStore();
          if (st) { st.putCheckpoint(cpKey(store.dir), data); return; }
        }
        fs.writeFileSync(path.join(store.dir, 'steps.json'), JSON.stringify(data, null, 2), 'utf-8');
      } catch (e) { /* ignore */ }
    }
  };
  return api;
}

/** 从磁盘重新打开 checkpoint store（用于跨进程恢复） */
function openCheckpointStore(dir) {
  const absDir = path.resolve(dir);
  let data = null;
  if (isDefaultCheckpointDir(absDir)) {
    const st = openStateStore();
    if (st) { try { data = st.getCheckpoint(cpKey(absDir)); } catch (e) { data = null; } }
  }
  if (!data) data = JSON.parse(fs.readFileSync(path.join(absDir, 'steps.json'), 'utf-8'));
  const store = { rootDir: data.rootDir, dir: absDir, steps: data.steps || [], seq: data.seq || 0, _cur: null, _blobSeq: data.blobSeq || 0 };
  store._cur = store.steps[store.steps.length - 1] || null;
  return wrapStore(store);
}

/** 在独立的 git worktree 中执行任务；返回 { path, branch, remove() } */
function createWorktree(rootDir, name, opts = {}) {
  const repo = path.resolve(rootDir);
  const safe = String(name || `task-${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, '-');
  const base = opts.baseDir || path.join(path.dirname(repo), '.apicode-worktrees');
  const dir = path.join(base, safe);
  const branch = opts.branch || `apicode/${safe}`;
  fs.mkdirSync(base, { recursive: true });
  const args = ['worktree', 'add', '-b', branch, dir];
  if (opts.from) args.push(opts.from);
  execFileSync('git', args, { cwd: repo, stdio: 'pipe', windowsHide: true });
  return {
    path: dir,
    branch,
    remove(force = true) {
      try { execFileSync('git', ['worktree', 'remove', ...(force ? ['--force'] : []), dir], { cwd: repo, stdio: 'pipe', windowsHide: true }); } catch (e) { /* ignore */ }
      try { execFileSync('git', ['branch', '-D', branch], { cwd: repo, stdio: 'pipe', windowsHide: true }); } catch (e) { /* ignore */ }
    }
  };
}

function listWorktrees(rootDir) {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: path.resolve(rootDir), encoding: 'utf-8', windowsHide: true });
    const items = [];
    let cur = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) { cur = { path: line.slice(9).trim(), branch: '', head: '' }; items.push(cur); }
      else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace('refs/heads/', '').trim();
      else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
    }
    return items;
  } catch (e) { return []; }
}

module.exports = { createCheckpointStore, openCheckpointStore, checkpointsRoot, createWorktree, listWorktrees };

/**
 * 文件修改前的自动备份与回滚。
 *
 * 每个会话（引擎实例）一份 BackupSession：第一次修改某个文件之前，把「原始未改动版本」
 * 复制到 ~/.api-usage-tracker/backups/<会话 id>/files/ 下，并在 manifest.json 记录：
 *   - 原文件路径、备份文件名、当时是否存在（不存在 = 本次新建，回滚时删除）
 * 同一文件后续再次修改不会覆盖已有备份，保证回滚能回到会话开始前的原始版本。
 * 回滚：/rollback 命令调用 rollbackBackups(session)，把备份写回原路径（或删除新建文件）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

function backupsRoot() {
  if (process.env.APICODE_BACKUP_DIR) return process.env.APICODE_BACKUP_DIR;
  return path.join(os.homedir(), '.api-usage-tracker', 'backups');
}

function makeId() {
  const d = new Date();
  const pad = (n, w) => String(n).padStart(w || 2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `bk-${stamp}-${Math.random().toString(36).slice(2, 7)}`;
}

function createBackupSession(opts = {}) {
  const root = opts.root || backupsRoot();
  const id = opts.id || makeId();
  const dir = path.join(root, id);
  return {
    id,
    dir,
    filesDir: path.join(dir, 'files'),
    manifestPath: path.join(dir, 'manifest.json'),
    entries: [],       // [{ path, rel, existed, backupFile, backedAt }]
    seq: 0,
    createdAt: Date.now()
  };
}

function normKey(p) {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function findEntry(session, absPath) {
  const key = normKey(absPath);
  return session.entries.find(e => normKey(e.path) === key) || null;
}

function saveManifest(session) {
  try {
    fs.mkdirSync(session.dir, { recursive: true });
    fs.writeFileSync(session.manifestPath, JSON.stringify({
      id: session.id,
      createdAt: session.createdAt,
      entries: session.entries
    }, null, 2), 'utf-8');
  } catch (e) { /* 备份清单写失败不影响主流程 */ }
}

/**
 * 修改 absPath 之前调用：首次修改时备份原始内容（只备份一次）。
 * @returns {{existed:boolean, backupFile:string|null, path:string, already?:boolean}}
 */
function ensureBackup(session, absPath) {
  if (!session) return { existed: fs.existsSync(absPath), backupFile: null, path: absPath };
  const abs = path.resolve(absPath);
  const prev = findEntry(session, abs);
  if (prev) return { existed: prev.existed, backupFile: prev.backupFile, path: abs, already: true };
  let existed = false;
  let backupFile = null;
  try {
    const st = fs.statSync(abs);
    existed = st.isFile();
  } catch (e) { existed = false; }
  if (existed) {
    try {
      fs.mkdirSync(session.filesDir, { recursive: true });
      session.seq++;
      const safe = path.basename(abs).replace(/[^\w.\-\u4e00-\u9fff]+/g, '_').slice(0, 60) || 'file';
      const name = `${String(session.seq).padStart(3, '0')}_${safe}`;
      backupFile = path.join(session.filesDir, name);
      fs.copyFileSync(abs, backupFile);
    } catch (e) {
      backupFile = null;
      existed = false;
    }
  }
  const entry = { path: abs, existed, backupFile, backedAt: Date.now() };
  session.entries.push(entry);
  saveManifest(session);
  return { existed, backupFile, path: abs };
}

function listBackups(session) {
  if (!session) return [];
  return session.entries.map(e => ({
    path: e.path,
    existed: e.existed,
    backupFile: e.backupFile,
    backedAt: e.backedAt
  }));
}

/**
 * 回滚：把所有已备份文件恢复到会话开始前的状态。
 *  - existed=true：用备份覆盖回原路径
 *  - existed=false：删除会话中新建的文件
 * @param {object} [opts] { paths?: string[] } 只回滚指定文件
 * @returns {{restored: string[], removed: string[], failed: Array<{path:string,error:string}>}}
 */
function rollbackBackups(session, opts = {}) {
  const restored = [];
  const removed = [];
  const failed = [];
  if (!session) return { restored, removed, failed };
  const only = Array.isArray(opts.paths) && opts.paths.length
    ? new Set(opts.paths.map(p => normKey(p)))
    : null;
  for (const e of session.entries) {
    if (only && !only.has(normKey(e.path))) continue;
    try {
      if (e.existed) {
        if (!e.backupFile || !fs.existsSync(e.backupFile)) {
          failed.push({ path: e.path, error: '备份文件不存在' });
          continue;
        }
        fs.mkdirSync(path.dirname(e.path), { recursive: true });
        fs.copyFileSync(e.backupFile, e.path);
        restored.push(e.path);
      } else {
        if (fs.existsSync(e.path)) {
          const st = fs.statSync(e.path);
          if (st.isDirectory()) fs.rmSync(e.path, { recursive: true, force: true });
          else fs.unlinkSync(e.path);
        }
        removed.push(e.path);
      }
    } catch (err) {
      failed.push({ path: e.path, error: err && err.message ? err.message : String(err) });
    }
  }
  return { restored, removed, failed };
}

module.exports = {
  backupsRoot,
  createBackupSession,
  ensureBackup,
  listBackups,
  rollbackBackups,
  findEntry
};

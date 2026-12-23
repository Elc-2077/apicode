// @ts-check
/**
 * 统一状态存储（SQLite + WAL）：把过去散落的会话 JSON、后台任务 JSON、用量记录与检查点元数据
 * 收口到一个 SQLite 数据库（默认 <APICODE_HOME>/state.db），借助 WAL + busy_timeout 解决多窗口并发写冲突。
 *
 *   - 运行时优先使用 Node 内置 `node:sqlite`（Node 22.5+ / 24 自带）；不可用时（Node 20 等）所有调用返回 null，
 *     各模块自动回退到原来的 JSON 文件实现，行为不变；
 *   - 环境变量 `APICODE_STATE_STORE=json` 可强制回退 JSON；
 *   - 环境变量 `APICODE_STATE_DB` 可指定数据库文件路径（测试隔离时通常只用 APICODE_HOME 即可）；
 *   - 表结构：
 *       kv(scope, key, value, updated_at)            —— 键值对（任务状态、工作流运行记录等）
 *       sessions(id, updated_at, data)               —— 会话（data 为完整 JSON）
 *       usage_records(seq, id, ts, platform, model, input_tokens, output_tokens, cost, note, api_name, data)
 *       subagent_jobs(root_key, id, started_at, data) —— 后台子 Agent 任务
 *       checkpoints(id, root_dir, updated_at, data)  —— 检查点步骤元数据（blobs 仍在磁盘）
 *   - 每次读写现算数据库路径（经 src/paths.js），APICODE_HOME 变化时自动切换；同一路径复用连接。
 */

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, key)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_records (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  ts TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  api_name TEXT,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS subagent_jobs (
  root_key TEXT NOT NULL,
  id TEXT NOT NULL,
  started_at INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  PRIMARY KEY (root_key, id)
);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY,
  root_dir TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage_records(ts);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);
`;

let _sqliteLoaded = false;
let _sqlite = null;

/** 加载 node:sqlite（探测一次；不存在时返回 null，不抛错） */
function loadSqlite() {
  if (_sqliteLoaded) return _sqlite;
  _sqliteLoaded = true;
  if (String(process.env.APICODE_STATE_STORE || '').toLowerCase() === 'json') { _sqlite = null; return null; }
  try {
    // 动态 require：老版本 Node 没有 node:sqlite，避免静态解析报错
    const req = require;
    const mod = req('node:sqlite');
    _sqlite = mod && typeof mod.DatabaseSync === 'function' ? mod : null;
  } catch (e) {
    _sqlite = null;
  }
  return _sqlite;
}

/** 当前环境是否启用 SQLite 状态存储 */
function isAvailable() {
  return !!loadSqlite();
}

/** 数据库文件路径（每次现算） */
function dbFile(opts = {}) {
  return (opts && opts.file) || process.env.APICODE_STATE_DB || paths.dataPath('state.db');
}

/** 同步睡眠（SQLITE_BUSY 重试时用，避免忙等烧 CPU） */
function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch (e) { /* ignore */ }
}

function isBusyError(e) {
  const msg = String((e && e.message) || e || '');
  return /SQLITE_BUSY|database is locked|database table is locked|SQLITE_LOCKED/i.test(msg);
}

/** @type {Map<string, any>} */
const _dbs = new Map();

function wrapDb(db, file) {
  const RETRY_DELAYS = [10, 25, 50, 100, 200];
  function withRetry(fn) {
    let lastErr = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try { return fn(); } catch (e) {
        lastErr = e;
        if (!isBusyError(e) || attempt === RETRY_DELAYS.length) throw e;
        sleepSync(RETRY_DELAYS[attempt]);
      }
    }
    throw lastErr;
  }
  function runSql(sql, params = []) { return withRetry(() => db.prepare(sql).run(...params)); }
  function allSql(sql, params = []) { return withRetry(() => db.prepare(sql).all(...params)); }
  function getSql(sql, params = []) { return withRetry(() => db.prepare(sql).get(...params)); }
  function tx(fn) {
    return withRetry(() => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
        throw e;
      }
    });
  }

  const store = {
    file,
    db,
    raw: { run: runSql, all: allSql, get: getSql, tx },

    // ── 键值对 ──
    getKv(scope, key) {
      const row = getSql('SELECT value FROM kv WHERE scope = ? AND key = ?', [String(scope), String(key)]);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch (e) { return null; }
    },
    setKv(scope, key, value) {
      runSql('INSERT INTO kv (scope, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        [String(scope), String(key), JSON.stringify(value == null ? null : value), Date.now()]);
      return true;
    },
    delKv(scope, key) { runSql('DELETE FROM kv WHERE scope = ? AND key = ?', [String(scope), String(key)]); return true; },
    listKv(scope) {
      return allSql('SELECT key, value, updated_at FROM kv WHERE scope = ? ORDER BY key', [String(scope)]).map(r => {
        let v = null; try { v = JSON.parse(r.value); } catch (e) { /* ignore */ }
        return { key: r.key, value: v, updatedAt: r.updated_at };
      });
    },

    // ── 会话 ──
    putSession(payload) {
      runSql('INSERT INTO sessions (id, updated_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data',
        [String(payload.id), Number(payload.updatedAt) || Date.now(), JSON.stringify(payload)]);
      return true;
    },
    getSession(id) {
      const row = getSql('SELECT data FROM sessions WHERE id = ?', [String(id)]);
      if (!row) return null;
      try { return JSON.parse(row.data); } catch (e) { return null; }
    },
    listSessions() {
      const rows = allSql('SELECT data FROM sessions ORDER BY updated_at DESC', []);
      const out = [];
      for (const r of rows) { try { out.push(JSON.parse(r.data)); } catch (e) { /* 跳过损坏记录 */ } }
      return out;
    },
    deleteSession(id) { runSql('DELETE FROM sessions WHERE id = ?', [String(id)]); return true; },

    // ── 用量记录 ──
    addUsage(record) {
      runSql('INSERT INTO usage_records (id, ts, platform, model, input_tokens, output_tokens, cost, note, api_name, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [String(record.id), String(record.timestamp || ''), String(record.platform || ''), String(record.model || ''),
          Number(record.inputTokens) || 0, Number(record.outputTokens) || 0, Number(record.cost) || 0,
          String(record.note || ''), record.apiName == null ? null : String(record.apiName), JSON.stringify(record)]);
      return true;
    },
    allUsage() {
      const rows = allSql('SELECT data FROM usage_records ORDER BY seq ASC', []);
      const out = [];
      for (const r of rows) { try { out.push(JSON.parse(r.data)); } catch (e) { /* ignore */ } }
      return out;
    },
    replaceUsage(records) {
      return tx(() => {
        db.exec('DELETE FROM usage_records');
        for (const rec of Array.isArray(records) ? records : []) store.addUsage(rec);
        return true;
      });
    },
    clearUsage() { runSql('DELETE FROM usage_records'); return true; },

    // ── 后台子 Agent 任务 ──
    putJob(rootKey, rec, maxJobs = 50) {
      return tx(() => {
        runSql('INSERT INTO subagent_jobs (root_key, id, started_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(root_key, id) DO UPDATE SET started_at = excluded.started_at, data = excluded.data',
          [String(rootKey), String(rec.id), Number(rec.startedAt) || 0, JSON.stringify(rec)]);
        // 只保留最近 maxJobs 个（按 rowid 插入顺序，最新的保留）
        runSql('DELETE FROM subagent_jobs WHERE root_key = ? AND rowid NOT IN (SELECT rowid FROM subagent_jobs WHERE root_key = ? ORDER BY rowid DESC LIMIT ?)',
          [String(rootKey), String(rootKey), Math.max(1, Number(maxJobs) || 50)]);
        return true;
      });
    },
    listJobs(rootKey) {
      const rows = allSql('SELECT data FROM subagent_jobs WHERE root_key = ? ORDER BY rowid ASC', [String(rootKey)]);
      const out = [];
      for (const r of rows) { try { out.push(JSON.parse(r.data)); } catch (e) { /* ignore */ } }
      return out;
    },
    removeJob(rootKey, id) { runSql('DELETE FROM subagent_jobs WHERE root_key = ? AND id = ?', [String(rootKey), String(id)]); return true; },
    clearJobs(rootKey) { runSql('DELETE FROM subagent_jobs WHERE root_key = ?', [String(rootKey)]); return true; },

    // ── 检查点元数据 ──
    putCheckpoint(id, data) {
      runSql('INSERT INTO checkpoints (id, root_dir, updated_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET root_dir = excluded.root_dir, updated_at = excluded.updated_at, data = excluded.data',
        [String(id), String(data && data.rootDir || ''), Date.now(), JSON.stringify(data)]);
      return true;
    },
    getCheckpoint(id) {
      const row = getSql('SELECT data FROM checkpoints WHERE id = ?', [String(id)]);
      if (!row) return null;
      try { return JSON.parse(row.data); } catch (e) { return null; }
    },
    deleteCheckpoint(id) { runSql('DELETE FROM checkpoints WHERE id = ?', [String(id)]); return true; },
    listCheckpoints() {
      return allSql('SELECT id, root_dir, updated_at FROM checkpoints ORDER BY updated_at DESC', []);
    },

    close() {
      try { db.close(); } catch (e) { /* ignore */ }
      _dbs.delete(file);
    }
  };
  return store;
}

/**
 * 打开（并缓存）当前数据目录下的状态库；不可用或打开失败时返回 null。
 * @param {{ file?: string, disabled?: boolean, create?: boolean }} [opts]
 *   create=false 表示只读探测：库文件尚不存在时返回 null，不创建目录 / 文件（避免构造 Agent 时顺手建库影响目录探测）
 */
function open(opts = {}) {
  if (opts && opts.disabled) return null;
  const mod = loadSqlite();
  if (!mod) return null;
  const file = dbFile(opts);
  if (_dbs.has(file)) return _dbs.get(file);
  if (opts && opts.create === false) {
    try { if (!fs.existsSync(file)) return null; } catch (e) { return null; }
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new mod.DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(SCHEMA);
    const store = wrapDb(db, file);
    _dbs.set(file, store);
    return store;
  } catch (e) {
    return null;
  }
}

/** 关闭所有已打开的连接（测试隔离用） */
function closeAll() {
  for (const s of Array.from(_dbs.values())) { try { s.close(); } catch (e) { /* ignore */ } }
  _dbs.clear();
}

/** 重新探测 node:sqlite（测试里切换环境变量后用） */
function resetProbe() {
  closeAll();
  _sqliteLoaded = false;
  _sqlite = null;
}

module.exports = { SCHEMA, isAvailable, dbFile, open, closeAll, resetProbe, loadSqlite };

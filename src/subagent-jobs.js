/**
 * 后台子 Agent 任务持久化：
 *   - 默认写入统一状态库 <APICODE_HOME>/state.db 的 subagent_jobs 表（SQLite WAL，多窗口并发安全）；
 *   - 显式传入 opts.dir 时写入 <dir>/state.db（测试隔离 / 自定义目录）；
 *   - node:sqlite 不可用时回退到 <dir>/<root-hash>.json（旧格式，首次读取时自动导入状态库）。
 * 每个项目根一组记录，保存最近 50 个后台任务（id / description / status / result / 时间）。
 * 进程重启后 Agent 会加载这些记录：已完成的仍可 task_status 查看结果，上次未完成（running）的标记为 interrupted。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const stateStore = require('./state-store');

const MAX_JOBS = 50;

function jobsDir() {
  return require('./paths').dataPath('subagent-jobs');
}

function rootKey(rootDir) {
  const abs = path.resolve(rootDir || process.cwd());
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

function createJobStore(rootDir, opts = {}) {
  const dir = opts.dir || jobsDir();
  const file = path.join(dir, rootKey(rootDir) + '.json');
  const key = rootKey(rootDir);
  // 默认目录共用主状态库；显式 dir 时在 dir 下建独立库。create=false 只读探测，不新建库文件。
  function getStore(create) {
    const ro = create === false;
    try {
      if (opts.dir) return stateStore.open({ file: path.join(dir, 'state.db'), create: !ro });
      return stateStore.open(ro ? { create: false } : {});
    } catch (e) { return null; }
  }

  function readFile() {
    try {
      if (!fs.existsSync(file)) return [];
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data) ? data : (Array.isArray(data && data.jobs) ? data.jobs : []);
    } catch (e) { return []; }
  }

  function read() {
    const store = getStore(false);
    if (store) {
      try {
        const jobs = store.listJobs(key);
        if (jobs.length) return jobs;
      } catch (e) { /* 回退文件 */ }
    }
    const legacy = readFile();
    if (legacy.length) {
      // 旧 JSON 首次读取时导入状态库（此时才真正建库）
      const ws = store || getStore(true);
      if (ws) { try { for (const j of legacy) ws.putJob(key, j, MAX_JOBS); } catch (e) { /* ignore */ } }
      return legacy;
    }
    return [];
  }

  function writeFile(list) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ rootDir: path.resolve(rootDir || process.cwd()), jobs: list.slice(-MAX_JOBS) }, null, 2), 'utf8');
      return true;
    } catch (e) { return false; }
  }

  function write(list) {
    const trimmed = list.slice(-MAX_JOBS);
    const store = getStore();
    if (store) {
      try {
        store.clearJobs(key);
        for (const j of trimmed) store.putJob(key, j, MAX_JOBS);
        return true;
      } catch (e) { /* 回退文件 */ }
    }
    return writeFile(trimmed);
  }

  return {
    file,
    loadAll() { return read().map(j => Object.assign({}, j)); },
    get(id) { return read().find(j => j.id === String(id || '')) || null; },
    save(job) {
      if (!job || !job.id) return false;
      const rec = {
        id: job.id,
        description: job.description || '',
        subagent_type: job.subagent_type || null,
        status: job.status || 'running',
        startedAt: job.startedAt || Date.now(),
        finishedAt: job.finishedAt || null,
        result: String(job.result || '').slice(0, 200000),
        error: job.error || '',
        progress: job.progress ? { toolCalls: job.progress.toolCalls || 0, lastTool: job.progress.lastTool || '', step: job.progress.step || 0, updatedAt: job.progress.updatedAt || null } : null,
        tokens: job.tokens ? { input: job.tokens.input || 0, output: job.tokens.output || 0, total: job.tokens.total || 0 } : null,
        timeoutSec: job.timeoutSec || 0
      };
      const store = getStore();
      if (store) {
        try { store.putJob(key, rec, MAX_JOBS); return true; } catch (e) { /* 回退文件 */ }
      }
      const list = readFile();
      const idx = list.findIndex(j => j.id === rec.id);
      if (idx >= 0) list[idx] = rec; else list.push(rec);
      return writeFile(list);
    },
    remove(id) {
      const store = getStore();
      if (store) {
        try { store.removeJob(key, String(id || '')); return true; } catch (e) { /* 回退文件 */ }
      }
      return writeFile(readFile().filter(j => j.id !== String(id || '')));
    },
    clear() {
      const store = getStore();
      if (store) {
        try { store.clearJobs(key); return true; } catch (e) { /* 回退文件 */ }
      }
      return writeFile([]);
    }
  };
}

module.exports = { createJobStore, jobsDir, rootKey, MAX_JOBS };

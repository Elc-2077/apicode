/**
 * 后台子 Agent 任务持久化：
 *   ~/.api-usage-tracker/subagent-jobs/<root-hash>.json
 * 每个项目根一个文件，保存最近 50 个后台任务（id / description / status / result / 时间）。
 * 进程重启后 Agent 会加载这些记录：已完成的仍可 task_status 查看结果，上次未完成（running）的标记为 interrupted。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const MAX_JOBS = 50;

function jobsDir() {
  return path.join(os.homedir(), '.api-usage-tracker', 'subagent-jobs');
}

function rootKey(rootDir) {
  const abs = path.resolve(rootDir || process.cwd());
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

function createJobStore(rootDir, opts = {}) {
  const dir = opts.dir || jobsDir();
  const file = path.join(dir, rootKey(rootDir) + '.json');

  function read() {
    try {
      if (!fs.existsSync(file)) return [];
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data) ? data : (Array.isArray(data && data.jobs) ? data.jobs : []);
    } catch (e) { return []; }
  }

  function write(list) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ rootDir: path.resolve(rootDir || process.cwd()), jobs: list.slice(-MAX_JOBS) }, null, 2), 'utf8');
      return true;
    } catch (e) { return false; }
  }

  return {
    file,
    loadAll() { return read().map(j => Object.assign({}, j)); },
    get(id) { return read().find(j => j.id === String(id || '')) || null; },
    save(job) {
      if (!job || !job.id) return false;
      const list = read();
      const idx = list.findIndex(j => j.id === job.id);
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
      if (idx >= 0) list[idx] = rec; else list.push(rec);
      return write(list);
    },
    remove(id) {
      const list = read().filter(j => j.id !== String(id || ''));
      return write(list);
    },
    clear() { return write([]); }
  };
}

module.exports = { createJobStore, jobsDir, rootKey, MAX_JOBS };

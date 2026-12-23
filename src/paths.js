// @ts-check
/**
 * 统一数据目录（所有模块都经这里取路径，不要再硬编码 .api-usage-tracker / .apicode）。
 *
 * 解析优先级：
 *   1. 环境变量 APICODE_HOME（显式指定，测试隔离 / 多套配置都用它）；
 *   2. 新目录 ~/.apicode 已存在且有内容 → 用它（例如已执行 migrate-home --keep-legacy 或手动迁移）；
 *   3. 老用户兼容：~/.api-usage-tracker 目录已存在 → 继续用它（不丢历史配置 / 会话 / 统计）；
 *   4. 新用户默认：~/.apicode。
 *
 * 每次调用都现算（不缓存），这样测试里临时改 APICODE_HOME / HOME 立即生效，
 * `apicode migrate-home` 迁移完成后也无需重启进程即可切到新目录。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const LEGACY_DIR_NAME = '.api-usage-tracker';
const DEFAULT_DIR_NAME = '.apicode';

function homeDir() { return os.homedir(); }
/** 旧版数据目录：~/.api-usage-tracker */
function legacyDir() { return path.join(os.homedir(), LEGACY_DIR_NAME); }
/** 新版默认数据目录：~/.apicode */
function defaultDir() { return path.join(os.homedir(), DEFAULT_DIR_NAME); }

function envHome() {
  const v = process.env.APICODE_HOME;
  return v && String(v).trim() ? path.resolve(String(v).trim()) : '';
}

function isDir(d) {
  try { return fs.existsSync(d) && fs.statSync(d).isDirectory(); } catch (e) { return false; }
}

function hasEntries(d) {
  try { return isDir(d) && fs.readdirSync(d).length > 0; } catch (e) { return false; }
}

/**
 * 当前生效的数据目录。
 * @returns {string}
 */
function dataDir() {
  const env = envHome();
  if (env) return env;
  if (hasEntries(defaultDir())) return defaultDir();
  if (isDir(legacyDir())) return legacyDir();
  return defaultDir();
}

/** 数据目录来源：'env'（APICODE_HOME）| 'legacy'（旧目录兼容）| 'default'（~/.apicode） */
function source() {
  if (envHome()) return 'env';
  return dataDir() === legacyDir() ? 'legacy' : 'default';
}

/** 当前是否在使用旧目录 ~/.api-usage-tracker（可用于提示用户运行 apicode migrate-home） */
function isLegacy() { return source() === 'legacy'; }

/**
 * 数据目录下的路径拼接：dataPath('cache', 'repo-map') → <dataDir>/cache/repo-map
 * @param {...string} parts
 */
function dataPath(...parts) { return path.join(dataDir(), ...parts); }

/** 配置文件路径：<dataDir>/config.json（函数，不缓存） */
function configFile() { return dataPath('config.json'); }

/** 缓存目录：<dataDir>/cache[/...sub] */
function cacheDir(...sub) { return dataPath('cache', ...sub); }

/** 确保数据目录存在并返回其路径 */
function ensureDataDir() {
  const d = dataDir();
  if (!isDir(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}

/**
 * 展示用路径：位于主目录下时缩成 ~/xxx（统一正斜杠），否则原样返回。
 * @param {string} [dir]
 */
function displayDir(dir) {
  const d = dir || dataDir();
  const h = os.homedir();
  if (d === h) return '~';
  if (d.startsWith(h + path.sep)) return '~/' + d.slice(h.length + 1).split(path.sep).join('/');
  return d.split(path.sep).join('/');
}

function listFilesRecursive(root) {
  /** @type {{ rel: string, size: number }[]} */
  const out = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile()) out.push({ rel: r, size: fs.statSync(abs).size });
    }
  };
  walk(root, '');
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

/**
 * 把旧目录 ~/.api-usage-tracker 安全迁移到 ~/.apicode。
 * 步骤：复制 → 逐文件校验（存在且大小一致）→ 旧目录改名为 .api-usage-tracker.migrated-<时间戳> 备份。
 * 任何一步失败都不会删除/移动旧目录。
 *
 * @param {{ dryRun?: boolean, force?: boolean, keepLegacy?: boolean, now?: number }} [opts]
 */
function migrateHome(opts = {}) {
  const dryRun = !!opts.dryRun;
  const force = !!opts.force;
  const keepLegacy = !!opts.keepLegacy;
  const from = legacyDir();
  const to = defaultDir();

  if (envHome()) {
    return { ok: false, code: 2, status: 'env', error: `已设置 APICODE_HOME=${envHome()}，数据目录由环境变量指定，无需迁移（请先取消该变量）。` };
  }
  if (!isDir(from)) {
    if (isDir(to)) return { ok: true, code: 0, status: 'already', from, to, message: `当前已在用 ~/.apicode，无需迁移。` };
    return { ok: true, code: 0, status: 'nothing', from, to, message: '没有找到旧数据目录 ~/.api-usage-tracker，无需迁移。' };
  }

  const toExists = isDir(to);
  const toEntries = toExists ? fs.readdirSync(to) : [];
  if (toEntries.length && !force) {
    return { ok: false, code: 1, status: 'conflict', from, to, error: `${displayDir(to)} 已存在且非空（${toEntries.length} 项）。为避免覆盖已中止；确认合并请加 --force（只补充目标中不存在的文件）。` };
  }

  const files = listFilesRecursive(from);
  const bytes = files.reduce((s, f) => s + f.size, 0);
  if (dryRun) {
    return { ok: true, code: 0, status: 'dry-run', from, to, files: files.length, bytes, skipExisting: toEntries.length, entries: files.map(f => f.rel) };
  }

  // 1) 复制：--force 合并时只补目标中不存在的文件，绝不覆盖新目录里已有的数据
  let copied = 0, skipped = 0;
  /** @type {Set<string>} */
  const copiedRels = new Set();
  try {
    fs.mkdirSync(to, { recursive: true });
    for (const f of files) {
      const src = path.join(from, f.rel);
      const dst = path.join(to, f.rel);
      if (fs.existsSync(dst)) { skipped++; continue; }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      copied++;
      copiedRels.add(f.rel);
    }
  } catch (e) {
    return { ok: false, code: 1, status: 'copy-failed', from, to, error: `复制失败：${e && e.message || e}（旧目录未改动）` };
  }

  // 2) 校验：本次复制的文件必须存在且大小一致；合并时跳过的已存在文件只要求存在
  const missing = [];
  for (const f of files) {
    const dst = path.join(to, f.rel);
    let ok = false;
    try { ok = copiedRels.has(f.rel) ? fs.statSync(dst).size === f.size : fs.existsSync(dst); } catch (e) { ok = false; }
    if (!ok) missing.push(f.rel);
  }
  if (missing.length) {
    return { ok: false, code: 1, status: 'verify-failed', from, to, error: `校验失败：新目录缺少或不一致的文件 ${missing.length} 个（${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}）；旧目录未改动。`, missing };
  }

  // 3) 旧目录改名备份（放在同一主目录下，改名是原子操作；失败也不影响新目录可用）
  let backup = '';
  if (!keepLegacy) {
    try {
      const stamp = new Date(opts.now == null ? Date.now() : opts.now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
      backup = `${from}.migrated-${stamp}`;
      fs.renameSync(from, backup);
    } catch (e) {
      return { ok: true, code: 0, status: 'migrated', warn: `新目录已就绪（校验通过），但旧目录改名失败：${e && e.message || e}；可手动删除 ${displayDir(from)}`, from, to, backup: '', files: files.length, bytes, copied, skipped };
    }
  }
  return { ok: true, code: 0, status: 'migrated', from, to, backup, files: files.length, bytes, copied, skipped };
}

module.exports = {
  LEGACY_DIR_NAME,
  DEFAULT_DIR_NAME,
  homeDir,
  legacyDir,
  defaultDir,
  envHome,
  dataDir,
  dataPath,
  configFile,
  cacheDir,
  ensureDataDir,
  displayDir,
  source,
  isLegacy,
  migrateHome
};

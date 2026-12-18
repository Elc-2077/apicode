/**
 * 自动检查更新 + 后台自动下载安装
 *
 * 流程：
 *  1. 启动后异步读取 npm registry 上 api-code-cli 的最新版本（不阻塞界面）；
 *  2. 比较版本号，只有发现更高版本才提示并后台执行 `npm install -g api-code-cli@latest`；
 *  3. 检查结果和安装状态写入 ~/.api-usage-tracker/update-state.json，默认 24 小时内不重复检查；
 *  4. 可用环境变量 APICODE_NO_AUTO_UPDATE=1 或 config.json 的 autoUpdate=false 关闭；
 *     可用 APICODE_UPDATE_REGISTRY 指定 registry。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const axios = require('axios');

const PACKAGE_NAME = 'api-code-cli';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 180000;
const INSTALL_LOCK_MS = 10 * 60 * 1000;

function parseVersion(v) {
  return String(v == null ? '' : v)
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map(x => parseInt(x, 10) || 0);
}

/** 比较版本号：a>b 返回 1，a<b 返回 -1，相等返回 0 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function defaultRegistry() {
  return process.env.APICODE_UPDATE_REGISTRY || DEFAULT_REGISTRY;
}

function defaultStatePath() {
  return path.join(os.homedir(), '.api-usage-tracker', 'update-state.json');
}

function loadUpdateState(file) {
  try {
    const raw = fs.readFileSync(file || defaultStatePath(), 'utf-8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch (e) {
    return {};
  }
}

function saveUpdateState(state, file) {
  try {
    const f = file || defaultStatePath();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(state, null, 2), 'utf-8');
  } catch (e) { /* 状态文件写失败不影响主流程 */ }
}

/** 是否到了下一次检查时间 */
function shouldCheck(state, now, intervalMs) {
  const last = Number(state && state.lastCheckedAt) || 0;
  const interval = Number(intervalMs) > 0 ? Number(intervalMs) : CHECK_INTERVAL_MS;
  if (!last) return true;
  return (now - last) >= interval;
}

/** 从 npm registry 获取最新版本号 */
async function fetchLatestVersion(opts = {}) {
  const registry = String(opts.registry || defaultRegistry()).replace(/\/+$/, '');
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 5000;
  const axiosImpl = opts.axiosImpl || axios;
  const url = `${registry}/${PACKAGE_NAME}/latest`;
  const res = await axiosImpl.get(url, {
    timeout,
    headers: { 'Cache-Control': 'no-cache' }
  });
  const version = res && res.data && res.data.version;
  if (!version) throw new Error('npm registry 未返回版本号');
  return String(version);
}

/** 后台执行 npm install -g api-code-cli@latest */
function installLatest(opts = {}) {
  const npmCommand = opts.npmCommand || 'npm';
  const args = ['install', '-g', `${PACKAGE_NAME}@latest`];
  if (opts.registry) args.push('--registry', String(opts.registry));
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : INSTALL_TIMEOUT_MS;
  return new Promise((resolve) => {
    let done = false;
    let child = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { if (child) child.kill(); } catch (e) { /* ignore */ }
      finish({ ok: false, error: 'npm install 超时' });
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      child = spawn(npmCommand, args, {
        shell: process.platform === 'win32',
        windowsHide: true,
        stdio: 'ignore'
      });
    } catch (e) {
      finish({ ok: false, error: e.message });
      return;
    }
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('close', (code) => finish(code === 0 ? { ok: true, code } : { ok: false, code, error: `退出码 ${code}` }));
  });
}

/**
 * 检查更新；发现新版本时后台自动下载安装。
 * 所有外部依赖（fetchLatest/install/notify/now/stateFile）都可注入，方便测试。
 */
async function checkAndAutoUpdate(opts = {}) {
  const currentVersion = opts.currentVersion || require('../package.json').version;
  const stateFile = opts.stateFile || defaultStatePath();
  const notify = typeof opts.notify === 'function' ? opts.notify : () => {};
  const now = typeof opts.now === 'number' ? opts.now : Date.now();

  const disabled = opts.enabled === false || process.env.APICODE_NO_AUTO_UPDATE === '1';
  if (disabled && !opts.force) return { skipped: true, reason: 'disabled' };

  const state = loadUpdateState(stateFile);
  if (!opts.force && !shouldCheck(state, now, opts.intervalMs)) {
    return { skipped: true, reason: 'throttled', state };
  }
  if (!opts.force && state.installing && (now - Number(state.installingAt || 0)) < INSTALL_LOCK_MS) {
    return { skipped: true, reason: 'installing', state };
  }

  let latest;
  try {
    latest = opts.fetchLatest
      ? await opts.fetchLatest()
      : await fetchLatestVersion({ registry: opts.registry, timeout: opts.timeout });
  } catch (e) {
    state.lastCheckedAt = now;
    state.lastError = String((e && e.message) || e);
    saveUpdateState(state, stateFile);
    notify(`检查更新失败：${state.lastError}`);
    return { ok: false, error: state.lastError, state };
  }

  state.lastCheckedAt = now;
  state.latestVersion = latest;
  state.lastError = null;

  if (compareVersions(latest, currentVersion) <= 0) {
    saveUpdateState(state, stateFile);
    return { ok: true, latestVersion: latest, currentVersion, updateAvailable: false, updated: false, state };
  }

  notify(`发现新版本 v${latest}（当前 v${currentVersion}），正在后台自动下载更新…`);
  state.installing = true;
  state.installingAt = now;
  saveUpdateState(state, stateFile);

  let res;
  try {
    res = opts.install
      ? await opts.install(latest)
      : await installLatest({ registry: opts.registry });
  } catch (e) {
    res = { ok: false, error: String((e && e.message) || e) };
  }

  state.installing = false;
  if (res && res.ok) {
    state.downloadedAt = Date.now();
    state.installedVersion = latest;
    state.lastError = null;
    saveUpdateState(state, stateFile);
    notify(`✓ 已自动下载并更新到 v${latest}，重启 apicode 后生效`);
    return { ok: true, latestVersion: latest, currentVersion, updateAvailable: true, updated: true, state };
  }

  const err = (res && res.error) || 'npm install 失败';
  state.lastError = err;
  saveUpdateState(state, stateFile);
  notify(`自动更新到 v${latest} 失败：${err}；可手动运行 apicode update`);
  return { ok: false, latestVersion: latest, currentVersion, updateAvailable: true, updated: false, error: err, state };
}

/** 启动时后台触发，不阻塞主流程，也不会抛异常 */
function startAutoUpdate(opts = {}) {
  try {
    return checkAndAutoUpdate(opts).catch((e) => {
      try { if (typeof opts.notify === 'function') opts.notify(`自动更新出错：${(e && e.message) || e}`); } catch (_) { /* ignore */ }
      return { ok: false, error: String((e && e.message) || e) };
    });
  } catch (e) {
    return Promise.resolve({ ok: false, error: String((e && e.message) || e) });
  }
}

module.exports = {
  PACKAGE_NAME,
  DEFAULT_REGISTRY,
  CHECK_INTERVAL_MS,
  compareVersions,
  shouldCheck,
  defaultStatePath,
  loadUpdateState,
  saveUpdateState,
  fetchLatestVersion,
  installLatest,
  checkAndAutoUpdate,
  startAutoUpdate
};

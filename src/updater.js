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
const crypto = require('crypto');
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

/**
 * 校验 SRI 完整性字符串（如 "sha512-<base64>"，可空格分隔多个）。
 * @returns {{ok:boolean, algorithm:string, expected:string, actual:string}}
 */
function verifyIntegrity(buffer, integrity) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  const parts = String(integrity || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { ok: false, algorithm: '', expected: '', actual: '', error: '缺少 integrity 校验值' };
  let last = null;
  for (const p of parts) {
    const m = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/.exec(p);
    if (!m) continue;
    const alg = m[1];
    const expected = m[2];
    const actual = crypto.createHash(alg).update(buf).digest('base64');
    const a = Buffer.from(actual);
    const e = Buffer.from(expected);
    const ok = a.length === e.length && crypto.timingSafeEqual(a, e);
    last = { ok, algorithm: alg, expected, actual };
    if (ok) return last;
  }
  return last || { ok: false, algorithm: '', expected: String(integrity), actual: '', error: '无法识别的 integrity 格式' };
}

/** 把旧的 hex shasum 转成 SRI 格式（sha1-<base64>） */
function shasumToSri(hex) {
  const h = String(hex || '').trim();
  if (!/^[0-9a-f]{40}$/i.test(h)) return '';
  return 'sha1-' + Buffer.from(h, 'hex').toString('base64');
}

/** 获取指定版本的 registry 元数据（dist.tarball / dist.integrity） */
async function fetchVersionMeta(version, opts = {}) {
  const registry = String(opts.registry || defaultRegistry()).replace(/\/+$/, '');
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 15000;
  const axiosImpl = opts.axiosImpl || axios;
  const url = `${registry}/${PACKAGE_NAME}/${encodeURIComponent(String(version))}`;
  const res = await axiosImpl.get(url, { timeout, headers: { 'Cache-Control': 'no-cache' } });
  const data = res && res.data;
  if (!data || !data.dist) throw new Error('npm registry 未返回版本元数据');
  return { version: String(data.version || version), tarball: data.dist.tarball || '', integrity: data.dist.integrity || '', shasum: data.dist.shasum || '' };
}

/**
 * 下载更新包并做完整性校验（SRI：sha512/sha256/sha1；旧包只有 shasum 时退化为 sha1 校验）。
 * 校验失败直接抛错，绝不安装未通过校验的包。
 * @returns {Promise<{ok:true, file:string, version:string, integrity:string, algorithm:string}>}
 */
async function downloadVerifiedTarball(version, opts = {}) {
  const registry = String(opts.registry || defaultRegistry()).replace(/\/+$/, '');
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 60000;
  const axiosImpl = opts.axiosImpl || axios;
  const meta = opts.meta || await fetchVersionMeta(version, { registry, axiosImpl, timeout: Math.min(timeout, 15000) });
  const integrity = meta.integrity || shasumToSri(meta.shasum);
  if (!integrity) throw new Error('更新包缺少 integrity 校验值，已拒绝安装');
  const tarballUrl = meta.tarball || `${registry}/${PACKAGE_NAME}/-/${PACKAGE_NAME}-${version}.tgz`;
  let buf;
  if (typeof opts.downloadTarball === 'function') {
    buf = await opts.downloadTarball(tarballUrl);
  } else {
    const res = await axiosImpl.get(tarballUrl, { timeout, responseType: 'arraybuffer', headers: { 'Cache-Control': 'no-cache' } });
    buf = Buffer.from(res.data);
  }
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || '');
  if (!buf.length) throw new Error('更新包为空');
  const check = verifyIntegrity(buf, integrity);
  if (!check.ok) {
    throw new Error(`更新包完整性校验失败（${check.algorithm || 'unknown'}）：期望 ${check.expected.slice(0, 16)}… 实际 ${String(check.actual || '').slice(0, 16)}…`);
  }
  const dir = opts.tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${PACKAGE_NAME}-${version}.tgz`);
  fs.writeFileSync(file, buf);
  return { ok: true, file, version: String(version), integrity, algorithm: check.algorithm, bytes: buf.length };
}

/** 后台执行 npm install -g api-code-cli@latest（先下载并校验完整性，再从本地 tarball 安装） */
function installLatest(opts = {}) {
  const npmCommand = opts.npmCommand || 'npm';
  const args = opts.verifiedFile
    ? ['install', '-g', String(opts.verifiedFile)]
    : ['install', '-g', `${PACKAGE_NAME}@latest`];
  if (opts.registry && !opts.verifiedFile) args.push('--registry', String(opts.registry));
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
    if (opts.skipVerify) {
      res = opts.install ? await opts.install(latest) : await installLatest({ registry: opts.registry, npmCommand: opts.npmCommand });
    } else {
      // 先下载 tarball 并校验 SRI 完整性，通过后再安装（安装函数可注入，但校验不可跳过）
      const dl = await downloadVerifiedTarball(latest, { registry: opts.registry, axiosImpl: opts.axiosImpl, downloadTarball: opts.downloadTarball, tmpDir: opts.tmpDir, timeout: opts.downloadTimeout });
      res = opts.install ? await opts.install(latest) : await installLatest({ verifiedFile: dl.file, npmCommand: opts.npmCommand });
    }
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
  fetchVersionMeta,
  verifyIntegrity,
  shasumToSri,
  downloadVerifiedTarball,
  installLatest,
  checkAndAutoUpdate,
  startAutoUpdate
};

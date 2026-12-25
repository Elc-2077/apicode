/**
 * 默认只提示。交互会话复用本地缓存并定期检查 npm latest。
 * 手动执行 apicode update 或显式开启自动安装时才下载、校验和安装。
 * APICODE_NO_AUTO_UPDATE=1 或 autoUpdate=false 关闭后台检查。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');
const axios = require('axios');

const PACKAGE_NAME = 'api-code-cli';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';
const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const UPDATE_POLL_MS = 60 * 1000;
const RELEASE_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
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
  return require('./paths').dataPath('update-state.json');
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
  if (!last || last > now) return true;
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
    signal: opts.signal,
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

/**
 * 校验 npm provenance（构建来源证明）：
 *   查询 registry 的 attestations 接口，若存在 SLSA provenance 证明则检查其 subject 中记录的
 *   产物摘要是否与 tarball 的 SRI 一致。返回 { verified, hasAttestation, reason }。
 *   证明缺失（旧包/私有源）不算失败，只标记为未验证。
 */
async function verifyProvenance(version, integrity, opts = {}) {
  const registry = String(opts.registry || defaultRegistry()).replace(/\/+$/, '');
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 10000;
  const url = `${registry}/-/npm/v1/attestations/${PACKAGE_NAME}@${encodeURIComponent(String(version))}`;
  let data;
  try {
    if (typeof opts.fetchImpl === 'function') {
      const res = await opts.fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout ? AbortSignal.timeout(timeout) : undefined });
      if (!res.ok) return { verified: false, hasAttestation: false, reason: `HTTP ${res.status}` };
      data = await res.json();
    } else {
      const axiosImpl = opts.axiosImpl || axios;
      const res = await axiosImpl.get(url, { timeout, headers: { Accept: 'application/json' } });
      data = res && res.data;
    }
  } catch (e) {
    return { verified: false, hasAttestation: false, reason: String((e && e.message) || e) };
  }
  const list = data && Array.isArray(data.attestations) ? data.attestations : [];
  if (!list.length) return { verified: false, hasAttestation: false, reason: '该版本没有 provenance 证明' };
  const prov = list.find(a => a && /provenance|slsa/i.test(String(a.predicateType || ''))) || list[0];
  const wantHex = String(integrity || '').replace(/^sha(512|256|1)-/, '');
  let wantDigest = '';
  try { wantDigest = Buffer.from(wantHex, 'base64').toString('hex'); } catch (e) { wantDigest = ''; }
  // 从 DSSE 信封 payload 中找 subject.digest.sha512 是否匹配
  let matched = false;
  try {
    const bundle = prov && prov.bundle;
    const payloadB64 = bundle && bundle.dsseEnvelope && bundle.dsseEnvelope.payload;
    if (payloadB64 && wantDigest) {
      const stmt = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));
      const subjects = Array.isArray(stmt.subject) ? stmt.subject : [];
      matched = subjects.some(sub => sub && sub.digest && Object.values(sub.digest).some(v => String(v).toLowerCase() === wantDigest.toLowerCase()));
    }
  } catch (e) { matched = false; }
  return { verified: matched, hasAttestation: true, predicateType: prov && prov.predicateType || '', reason: matched ? 'ok' : '证明摘要与 tarball 不一致或无法解析' };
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

function activeInstall(state, now) {
  const age = now - Number(state.installingAt || 0);
  return !!state.installing && age >= 0 && age < INSTALL_LOCK_MS;
}

// 手动更新和会话检查共用下载、校验和安装流程。
async function checkAndAutoUpdate(opts = {}) {
  const currentVersion = opts.currentVersion || require('../package.json').version;
  const stateFile = opts.stateFile || defaultStatePath();
  const notify = typeof opts.notify === 'function' ? opts.notify : () => {};
  const now = typeof opts.now === 'number' ? opts.now : Date.now();

  const disabled = opts.enabled === false || process.env.APICODE_NO_AUTO_UPDATE === '1';
  if (disabled && !opts.force) return { skipped: true, reason: 'disabled' };

  const state = loadUpdateState(stateFile);
  // 从手动提示切换为自动安装，或上次等待空闲时，重新核对最新版本再安装。
  const retryDeferred = opts.autoInstall === true && state.latestVersion &&
    compareVersions(state.latestVersion, currentVersion) > 0 && state.installedVersion !== state.latestVersion &&
    (state.deferredVersion === state.latestVersion || state.notifiedVersion === state.latestVersion) &&
    !state.lastError && !opts.isBusy?.();
  if (!opts.force && !retryDeferred && !shouldCheck(state, now, opts.intervalMs)) {
    return { skipped: true, reason: 'throttled', state };
  }
  if (activeInstall(state, now)) {
    return { skipped: true, reason: 'installing', state };
  }

  let latest;
  try {
    latest = opts.fetchLatest
      ? await opts.fetchLatest()
      : await fetchLatestVersion({ registry: opts.registry, timeout: opts.timeout, signal: opts.signal });
    if (typeof latest !== 'string' || !RELEASE_VERSION.test(latest)) throw new Error('npm 版本号无效');
  } catch (e) {
    if (opts.signal?.aborted) return { skipped: true, reason: 'closed' };
    const recent = loadUpdateState(stateFile);
    if (activeInstall(recent, typeof opts.now === 'number' ? now : Date.now()) || recent.lastCheckedAt !== state.lastCheckedAt)
      return { skipped: true, reason: 'concurrent', state: recent };
    delete state.deferredVersion;
    state.lastCheckedAt = now;
    state.lastError = String((e && e.message) || e);
    saveUpdateState(state, stateFile);
    notify(`检查更新失败：${state.lastError}`);
    return { ok: false, error: state.lastError, state };
  }

  if (opts.signal?.aborted) return { skipped: true, reason: 'closed' };
  // 网络请求期间另一个窗口可能已经开始或完成了安装。
  {
    const recent = loadUpdateState(stateFile);
    if (activeInstall(recent, typeof opts.now === 'number' ? now : Date.now()) ||
        recent.lastCheckedAt !== state.lastCheckedAt)
      return { skipped: true, reason: 'concurrent', state: recent };
    Object.assign(state, recent);
  }
  delete state.deferredVersion;
  delete state.failedInstallVersion;
  state.lastCheckedAt = now;
  state.latestVersion = latest;
  state.lastError = null;

  if (compareVersions(latest, currentVersion) <= 0) {
    saveUpdateState(state, stateFile);
    return { ok: true, latestVersion: latest, currentVersion, updateAvailable: false, updated: false, state };
  }

  if ((!opts.force || opts.session) && state.installedVersion === latest) {
    saveUpdateState(state, stateFile);
    return { ok: true, latestVersion: latest, currentVersion, updateAvailable: true, updated: true, state };
  }
  const deferInstall = () => {
    state.installing = false;
    state.deferredVersion = latest;
    saveUpdateState(state, stateFile);
    return { ok: true, latestVersion: latest, currentVersion, updateAvailable: true, deferred: true, state };
  };
  if (opts.autoInstall === true && opts.isBusy?.()) return deferInstall();

  // 默认：只提示，不静默下载/安装（用户可运行 apicode update 手动更新）
  if (opts.autoInstall !== true) {
    if (opts.session) delete state.notifiedVersion;
    else state.notifiedVersion = latest;
    state.notifiedAt = now;
    saveUpdateState(state, stateFile);
    notify(`发现新版本 v${latest}（当前 v${currentVersion}），请运行 apicode update 手动更新`);
    return { ok: true, latestVersion: latest, currentVersion, updateAvailable: true, updated: false, notified: true, state };
  }

  notify(`发现新版本 v${latest}（当前 v${currentVersion}），正在后台下载并校验更新…`);
  delete state.notifiedVersion;
  state.installing = true;
  state.installingAt = now;
  saveUpdateState(state, stateFile);
  opts.onInstalling?.(state);

  let res;
  try {
    if (opts.skipVerify) {
      res = opts.install ? await opts.install(latest) : await installLatest({ registry: opts.registry, npmCommand: opts.npmCommand });
    } else {
      // 先下载 tarball 并校验 SRI 完整性，通过后再安装（安装函数可注入，但校验不可跳过）
      const dl = await downloadVerifiedTarball(latest, { registry: opts.registry, axiosImpl: opts.axiosImpl, downloadTarball: opts.downloadTarball, tmpDir: opts.tmpDir, timeout: opts.downloadTimeout });
      // provenance 校验（尽力而为：缺失不阻断安装，但记录在 state 中；显式要求时可用 opts.requireProvenance 强制）
      let prov = { verified: false, hasAttestation: false, reason: '未检查' };
      if (opts.verifyProvenance !== false) {
        try { prov = await verifyProvenance(latest, dl.integrity, { registry: opts.registry, fetchImpl: opts.provenanceFetch, axiosImpl: opts.axiosImpl, timeout: opts.provenanceTimeout }); } catch (e) { prov = { verified: false, hasAttestation: false, reason: String(e && e.message || e) }; }
        state.provenanceVerified = !!prov.verified;
        state.provenanceReason = prov.reason || '';
        if (opts.requireProvenance && !prov.verified) throw new Error(`provenance 校验失败：${prov.reason}`);
      }
      if (opts.signal?.aborted || opts.isBusy?.()) return deferInstall();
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
  state.failedInstallVersion = latest;
  saveUpdateState(state, stateFile);
  notify(`自动更新到 v${latest} 失败：${err}；可手动运行 apicode update`);
  return { ok: false, latestVersion: latest, currentVersion, updateAvailable: true, updated: false, error: err, state };
}

/** 启动时后台触发，不阻塞主流程，也不会抛异常 */
function startAutoUpdate(opts = {}) {
  try {
    return checkAndAutoUpdate(opts).catch((e) => {
      try { if (typeof opts.notify === 'function') opts.notify(`检查更新出错：${(e && e.message) || e}`); } catch (_) { /* ignore */ }
      return { ok: false, error: String((e && e.message) || e) };
    });
  } catch (e) {
    return Promise.resolve({ ok: false, error: String((e && e.message) || e) });
  }
}

// 会话统计条直接读缓存。网络暂不可用时保留已知的新版本。
function sessionUpdate(state, currentVersion, now = Date.now()) {
  const version = state?.latestVersion;
  if (typeof version !== 'string' || !RELEASE_VERSION.test(version) || compareVersions(version, currentVersion) <= 0) return null;
  const status = state.installedVersion === version ? 'installed'
    : activeInstall(state, now) ? 'installing'
    : state.failedInstallVersion === version ? 'failed'
    : state.deferredVersion === version ? 'deferred' : 'available';
  return { version, status };
}

// 每分钟读取共享缓存，只有检查到期时才请求 npm。检查串行，关闭后不再刷新界面。
function watchUpdates(opts = {}) {
  if (opts.enabled === false || process.env.APICODE_NO_AUTO_UPDATE === '1') return () => {};
  const currentVersion = opts.currentVersion || require('../package.json').version;
  const controller = new AbortController();
  let timer;
  let previous = '';
  const show = state => {
    if (controller.signal.aborted) return;
    const update = sessionUpdate(state, currentVersion);
    if (opts.autoInstall !== true && ['deferred', 'failed'].includes(update?.status)) update.status = 'available';
    const key = update ? update.version + ':' + update.status : '';
    if (key === previous) return;
    previous = key;
    try { opts.onChange?.(update); } catch (_) { /* 界面关闭不影响安装状态 */ }
  };
  async function check() {
    if (controller.signal.aborted) return;
    const result = await startAutoUpdate({ ...opts, currentVersion, signal: controller.signal, onInstalling: show });
    if (controller.signal.aborted) return;
    if (result.state) show(result.state);
    timer = setTimeout(check, UPDATE_POLL_MS);
    timer.unref?.();
  }
  show(loadUpdateState(opts.stateFile));
  void check();
  return () => { controller.abort(); clearTimeout(timer); };
}

module.exports = {
  sessionUpdate,
  watchUpdates,
  verifyProvenance,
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

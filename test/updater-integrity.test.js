const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const updater = require('../src/updater');

const sri = (alg, buf) => `${alg}-${crypto.createHash(alg).update(buf).digest('base64')}`;

test('updater: verifyIntegrity 校验 SRI（多算法、timingSafe）', () => {
  const buf = Buffer.from('hello tarball');
  for (const alg of ['sha1', 'sha256', 'sha384', 'sha512']) {
    const r = updater.verifyIntegrity(buf, sri(alg, buf));
    assert.strictEqual(r.ok, true, alg);
    assert.strictEqual(r.algorithm, alg);
    assert.strictEqual(r.expected, r.actual);
  }
  const bad = updater.verifyIntegrity(buf, sri('sha512', Buffer.from('other')));
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.algorithm, 'sha512');
  // 多个 integrity 值：任一通过即可
  const multi = updater.verifyIntegrity(buf, `${sri('sha256', Buffer.from('x'))} ${sri('sha512', buf)}`);
  assert.strictEqual(multi.ok, true);
  assert.strictEqual(multi.algorithm, 'sha512');
  // 空 / 非法 / 不支持的算法
  assert.strictEqual(updater.verifyIntegrity(buf, '').ok, false);
  assert.strictEqual(updater.verifyIntegrity(buf, 'garbage').ok, false);
  assert.strictEqual(updater.verifyIntegrity(buf, 'md5-AAAA').ok, false);
  assert.strictEqual(updater.verifyIntegrity(null, sri('sha256', Buffer.alloc(0))).ok, true);
});

test('updater: shasumToSri 转换 hex sha1', () => {
  const buf = Buffer.from('abc');
  const hex = crypto.createHash('sha1').update(buf).digest('hex');
  const s = updater.shasumToSri(hex);
  assert.ok(s.startsWith('sha1-'));
  assert.strictEqual(updater.verifyIntegrity(buf, s).ok, true);
  assert.strictEqual(updater.shasumToSri('not-hex'), '');
  assert.strictEqual(updater.shasumToSri(''), '');
});

test('updater: downloadVerifiedTarball 校验通过才落盘，失败抛错', async () => {
  const buf = Buffer.from('fake tgz content');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-upd-'));
  const got = await updater.downloadVerifiedTarball('1.2.3', {
    meta: { tarball: 'https://example.invalid/a.tgz', integrity: sri('sha512', buf) },
    downloadTarball: async () => buf,
    tmpDir
  });
  assert.strictEqual(got.ok, true);
  assert.strictEqual(got.algorithm, 'sha512');
  assert.strictEqual(got.version, '1.2.3');
  assert.strictEqual(got.bytes, buf.length);
  assert.deepStrictEqual(fs.readFileSync(got.file), buf);

  // 篡改后的 tarball → 拒绝
  await assert.rejects(() => updater.downloadVerifiedTarball('1.2.3', {
    meta: { tarball: 'https://example.invalid/a.tgz', integrity: sri('sha512', buf) },
    downloadTarball: async () => Buffer.from('tampered'),
    tmpDir
  }), /完整性校验失败/);

  // 只有 shasum 时退化为 sha1
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  const got2 = await updater.downloadVerifiedTarball('1.2.3', {
    meta: { tarball: 'https://example.invalid/a.tgz', shasum: sha1 },
    downloadTarball: async () => buf,
    tmpDir
  });
  assert.strictEqual(got2.algorithm, 'sha1');

  // 没有任何校验值 → 拒绝
  await assert.rejects(() => updater.downloadVerifiedTarball('1.2.3', {
    meta: { tarball: 'https://example.invalid/a.tgz' },
    downloadTarball: async () => buf,
    tmpDir
  }), /缺少 integrity/);

  // 空包
  await assert.rejects(() => updater.downloadVerifiedTarball('1.2.3', {
    meta: { integrity: sri('sha256', Buffer.alloc(0)) },
    downloadTarball: async () => Buffer.alloc(0),
    tmpDir
  }), /为空/);
});

test('updater: checkAndAutoUpdate 默认只提示不安装；autoInstall=true 时校验通过才安装', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-upd-state-'));
  const stateFile = path.join(dir, 'state.json');
  const buf = Buffer.from('release tarball 1.2.0');
  const tmpDir = path.join(dir, 'dl');
  const notes = [];
  const base = {
    currentVersion: '1.1.0',
    stateFile, tmpDir, notify: (m) => notes.push(m),
    fetchLatest: async () => '1.2.0',
    downloadTarball: async () => buf,
    axiosImpl: { get: async () => ({ data: { version: '1.2.0', dist: { tarball: 'https://example.invalid/t.tgz', integrity: sri('sha256', buf) } } }) }
  };

  // 正常：先校验再安装（注入 install 捕获参数）
  // 默认（不传 autoInstall）：只提示用户手动更新，不下载、不安装
  let dlCalled = 0;
  const rNotify = await updater.checkAndAutoUpdate(Object.assign({}, base, {
    stateFile: path.join(dir, 'state-notify.json'), now: 1000000, force: true,
    downloadTarball: async () => { dlCalled++; return buf; },
    install: async () => { dlCalled++; return { ok: true }; }
  }));
  assert.strictEqual(rNotify.ok, true);
  assert.strictEqual(rNotify.updateAvailable, true);
  assert.strictEqual(rNotify.updated, false);
  assert.strictEqual(rNotify.notified, true);
  assert.strictEqual(dlCalled, 0, '默认不应下载或安装');
  assert.ok(notes.some(m => /v1\.2\.0/.test(m) && /apicode update/.test(m)), notes.join('|'));
  const stNotify = JSON.parse(fs.readFileSync(path.join(dir, 'state-notify.json'), 'utf8'));
  assert.strictEqual(stNotify.notifiedVersion, '1.2.0');
  assert.ok(!stNotify.installedVersion);

  // 显式 autoInstall=true：先校验再安装（注入 install 捕获参数）
  let installedWith = null;
  const r = await updater.checkAndAutoUpdate(Object.assign({}, base, {
    now: 1000000, force: true, autoInstall: true,
    install: async (v) => { installedWith = v; return { ok: true }; }
  }));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.updated, true);
  assert.strictEqual(installedWith, '1.2.0');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.strictEqual(st.installedVersion, '1.2.0');

  // 校验失败：install 不应被调用
  const stateFile2 = path.join(dir, 'state2.json');
  let called = 0;
  const r2 = await updater.checkAndAutoUpdate(Object.assign({}, base, {
    stateFile: stateFile2, now: 1000000, force: true, autoInstall: true,
    downloadTarball: async () => Buffer.from('tampered'),
    install: async () => { called++; return { ok: true }; }
  }));
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.updated, false);
  assert.ok(/完整性校验失败/.test(r2.error), r2.error);
  assert.strictEqual(called, 0);

  // 已是最新：不下载不安装
  let called2 = 0;
  const r3 = await updater.checkAndAutoUpdate(Object.assign({}, base, {
    stateFile: path.join(dir, 'state3.json'), now: 2000000, force: true, autoInstall: true,
    fetchLatest: async () => '1.1.0',
    install: async () => { called2++; return { ok: true }; }
  }));
  assert.strictEqual(r3.updateAvailable, false);
  assert.strictEqual(called2, 0);

  // 禁用
  const r4 = await updater.checkAndAutoUpdate({ enabled: false });
  assert.strictEqual(r4.skipped, true);
  assert.strictEqual(r4.reason, 'disabled');
});

test('updater: compareVersions / shouldCheck', () => {
  assert.ok(updater.compareVersions('1.2.0', '1.1.9') > 0);
  assert.ok(updater.compareVersions('1.1.0', '1.1.0') === 0);
  assert.ok(updater.compareVersions('1.0.0', '1.0.1') < 0);
  assert.ok(updater.compareVersions('1.10.0', '1.9.9') > 0);
  const now = 10 * 60 * 1000;
  assert.strictEqual(updater.shouldCheck({ lastCheckedAt: now - updater.CHECK_INTERVAL_MS - 1 }, now), true);
  assert.strictEqual(updater.shouldCheck({ lastCheckedAt: now - 1000 }, now), false);
  assert.strictEqual(updater.shouldCheck({}, now), true);
});

test('updater: CLI `apicode update` 检查后退出，不进入 REPL', async () => {
  const http = require('http');
  const { spawn } = require('child_process');
  const ROOT = path.resolve(__dirname, '..');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: '0.0.1' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-upd-cli-'));
  try {
    const env = Object.assign({}, process.env, {
      APICODE_UPDATE_REGISTRY: `http://127.0.0.1:${port}`,
      USERPROFILE: home, HOME: home
    });
    const r = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), 'update'], {
        env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      });
      let stdout = '', stderr = '', timedOut = false;
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch (e) { /* ignore */ } }, 15000);
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr, timedOut }); });
    });
    assert.strictEqual(r.timedOut, false, 'apicode update 应退出，而不是进入 REPL 等待输入');
    assert.strictEqual(r.status, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stdout, /已是最新版本/);
    assert.doesNotMatch(r.stderr, /startREPL|ReferenceError/);
  } finally {
    server.close();
  }
});

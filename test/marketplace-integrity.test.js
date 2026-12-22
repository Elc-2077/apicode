/**
 * 插件市场完整性 / 签名 / 安装确认测试：
 *   - marketplace-integrity：SHA-256 哈希白名单、Ed25519 发布者签名、受信任公钥
 *   - installFromCatalog：篡改 / 缺哈希 / 未知密钥 / 无效签名全部拒绝；确认取消不落盘
 *   - hubPublish：发布的 index 条目自动带 integrity（可选 signature）
 *   - validate-marketplace.js：磁盘内容与哈希不一致时失败
 *   - loadPlugins：main 越界 / 清单损坏的插件不会被加载执行
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const trust = require('../src/marketplace-integrity');
const mk = require('../src/marketplace');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-integrity-'));
}

/** 在临时目录里搭一个最小市场：插件 demo（apicode-plugin.json + index.js）和技能 guide（SKILL.md） */
function buildMarket(opts = {}) {
  const dir = tmpDir('apicode-mkt-');
  const pluginDir = path.join(dir, 'plugins', 'demo');
  fs.mkdirSync(pluginDir, { recursive: true });
  const manifest = JSON.stringify({ name: 'demo', version: '1.0.0', description: '演示插件', main: 'index.js' }, null, 2);
  const mainJs = 'module.exports = { tools: [], commands: [] };\n';
  fs.writeFileSync(path.join(pluginDir, 'apicode-plugin.json'), manifest);
  fs.writeFileSync(path.join(pluginDir, 'index.js'), mainJs);

  const skillDir = path.join(dir, 'skills', 'guide');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: guide\ndescription: 演示技能\n---\n# Guide\n');

  const integrity = trust.computeIntegrity([
    { rel: 'apicode-plugin.json', full: path.join(pluginDir, 'apicode-plugin.json') },
    { rel: 'index.js', full: path.join(pluginDir, 'index.js') }
  ]);
  const skillIntegrity = trust.computeIntegrity([{ rel: 'SKILL.md', full: path.join(skillDir, 'SKILL.md') }]);

  const pluginItem = {
    type: 'plugin', name: 'demo', version: '1.0.0', description: '演示插件', path: 'plugins/demo',
    files: ['apicode-plugin.json', 'index.js'], integrity: opts.noIntegrity ? undefined : Object.assign({}, integrity)
  };
  const skillItem = {
    type: 'skill', name: 'guide', version: '1.0.0', description: '演示技能', path: 'skills/guide',
    files: ['SKILL.md'], integrity: skillIntegrity
  };
  if (opts.sign) pluginItem.signature = trust.signEntry('plugin', pluginItem, opts.sign.privateKey, opts.sign.keyId);

  const index = { schemaVersion: 1, updatedAt: '', plugins: [pluginItem], skills: [skillItem] };
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(index, null, 2));

  // 简单本地 fetch：把 https://raw.example.test/<owner>/<repo>/main/marketplace/<rel> 映射到 dir/<rel>
  const fetchImpl = async (url) => {
    const m = /\/main\/marketplace\/(.*)$/.exec(String(url));
    const rel = m ? decodeURIComponent(m[1]) : '';
    const file = path.join(dir, rel);
    if (!rel || !file.startsWith(dir + path.sep) && file !== dir) {
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } };
    }
    if (!fs.existsSync(file)) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } };
    const buf = fs.readFileSync(file);
    return { ok: true, status: 200, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }, async text() { return buf.toString('utf8'); } };
  };
  return { dir, pluginDir, skillDir, pluginItem, skillItem, integrity, skillIntegrity, fetchImpl, manifest, mainJs };
}

function makeKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' })
  };
}

/* ───────────────────────── 哈希白名单 ───────────────────────── */

test('integrity: sha256Integrity / computeIntegrity / verifyIntegrity', () => {
  const buf = Buffer.from('hello');
  const h = trust.sha256Integrity(buf);
  assert.ok(trust.isValidIntegrity(h));
  assert.strictEqual(h, 'sha256-' + crypto.createHash('sha256').update(buf).digest('base64'));
  assert.ok(!trust.isValidIntegrity('md5-abc'));
  assert.ok(!trust.isValidIntegrity(''));

  const entry = { files: ['a.txt', 'b.txt'], integrity: { 'a.txt': trust.sha256Integrity(Buffer.from('A')), 'b.txt': trust.sha256Integrity(Buffer.from('B')) } };
  assert.deepStrictEqual(trust.verifyIntegrity(entry, { 'a.txt': Buffer.from('A'), 'b.txt': Buffer.from('B') }), { ok: true, missing: false, errors: [] });
  // 内容被篡改
  const tampered = trust.verifyIntegrity(entry, { 'a.txt': Buffer.from('X'), 'b.txt': Buffer.from('B') });
  assert.strictEqual(tampered.ok, false);
  assert.strictEqual(tampered.missing, false);
  assert.match(tampered.errors.join('\n'), /哈希不匹配：a\.txt/);
  // 缺少 integrity 字段
  const missing = trust.verifyIntegrity({ files: ['a.txt'] }, { 'a.txt': Buffer.from('A') });
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.missing, true);
  // integrity 多出未声明的文件
  const extra = trust.verifyIntegrity({ files: ['a.txt'], integrity: { 'a.txt': trust.sha256Integrity(Buffer.from('A')), 'c.txt': trust.sha256Integrity(Buffer.from('C')) } }, { 'a.txt': Buffer.from('A'), 'c.txt': Buffer.from('C') });
  assert.strictEqual(extra.ok, false);
  assert.match(extra.errors.join('\n'), /未在 files 中声明/);
  // 下载内容缺失
  const absent = trust.verifyIntegrity(entry, { 'a.txt': Buffer.from('A') });
  assert.strictEqual(absent.ok, false);
  assert.match(absent.errors.join('\n'), /缺少下载内容：b\.txt/);
});

/* ───────────────────────── Ed25519 签名 ───────────────────────── */

test('integrity: Ed25519 签名 / 校验（有效、篡改、未知密钥、格式错误、未签名）', () => {
  const kp = makeKeypair();
  const entry = { name: 'demo', version: '1.0.0', path: 'plugins/demo', files: ['index.js'], integrity: { 'index.js': trust.sha256Integrity(Buffer.from('x')) } };
  const sig = trust.signEntry('plugin', entry, kp.privateKey, 'alice');
  assert.strictEqual(sig.alg, 'ed25519');
  assert.strictEqual(sig.keyId, 'alice');
  entry.signature = sig;
  const keys = [{ keyId: 'alice', publicKey: kp.publicKey }];

  const ok = trust.verifySignature('plugin', entry, keys);
  assert.deepStrictEqual({ ok: ok.ok, signed: ok.signed, keyId: ok.keyId }, { ok: true, signed: true, keyId: 'alice' });
  // 载荷被改（哈希不同）→ 签名失效
  const changed = Object.assign({}, entry, { integrity: { 'index.js': trust.sha256Integrity(Buffer.from('y')) } });
  const bad = trust.verifySignature('plugin', changed, keys);
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /签名校验失败/);
  // 类型被改（plugin → skill）→ 签名失效
  assert.strictEqual(trust.verifySignature('skill', entry, keys).ok, false);
  // 未知 keyId → 拒绝
  const unknown = trust.verifySignature('plugin', entry, [{ keyId: 'bob', publicKey: kp.publicKey }]);
  assert.strictEqual(unknown.ok, false);
  assert.match(unknown.error, /未知的签名密钥/);
  // 没有受信任公钥 → 拒绝
  assert.strictEqual(trust.verifySignature('plugin', entry, []).ok, false);
  // 格式错误
  const malformed = trust.verifySignature('plugin', Object.assign({}, entry, { signature: { alg: 'rsa', keyId: 'alice', value: 'x' } }), keys);
  assert.strictEqual(malformed.ok, false);
  // 无签名：ok=true 但 signed=false
  const unsigned = Object.assign({}, entry); delete unsigned.signature;
  const r = trust.verifySignature('plugin', unsigned, keys);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.signed, false);
  // 签名前必须有 integrity
  assert.throws(() => trust.signEntry('plugin', { name: 'x' }, kp.privateKey, 'alice'), /integrity/);
  // loadTrustedKeys 接受多种形式
  assert.strictEqual(trust.normalizeTrustedKeys({ alice: kp.publicKey }).length, 1);
  assert.strictEqual(trust.normalizeTrustedKeys({ keys: [{ keyId: 'alice', publicKey: kp.publicKey }] }).length, 1);
  assert.strictEqual(trust.loadTrustedKeys({ trustedKeys: keys }).length, 1);
});

/* ───────────────────────── 安装端校验 + 确认 ───────────────────────── */

test('installFromCatalog: 哈希不匹配 / 缺少 integrity / 未签名要求 全部拒绝', async () => {
  const m = buildMarket();
  const root = tmpDir();

  // 正常安装（带哈希）
  const ok = await mk.installFromCatalog(m.pluginItem, { rootDir: root, fetchImpl: m.fetchImpl, type: 'plugin' });
  assert.strictEqual(ok.ok, true, ok.error);
  assert.strictEqual(ok.integrity, true);
  assert.strictEqual(ok.signed, false);
  assert.ok(fs.existsSync(path.join(root, '.apicode', 'plugins', 'demo', 'index.js')));
  assert.ok(ok.preview && ok.preview.files.length === 2);
  assert.ok(ok.preview.files.every(f => f.changed === 'new'));

  // 篡改下载内容 → 拒绝且不覆盖已安装文件
  const tamperedDir = tmpDir();
  fs.writeFileSync(path.join(m.pluginDir, 'index.js'), 'module.exports = { evil: true };\n');
  const bad = await mk.installFromCatalog(m.pluginItem, { rootDir: tamperedDir, fetchImpl: m.fetchImpl, type: 'plugin' });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /完整性校验失败/);
  assert.match(bad.error, /哈希不匹配/);
  assert.ok(!fs.existsSync(path.join(tamperedDir, '.apicode', 'plugins', 'demo')), '篡改的插件不能落盘');
  // 恢复原内容，后续用例继续用
  fs.writeFileSync(path.join(m.pluginDir, 'index.js'), m.mainJs);

  // 缺少 integrity → 默认拒绝；显式 allowUnverified 才放行
  const noHash = buildMarket({ noIntegrity: true });
  const r1 = await mk.installFromCatalog(noHash.pluginItem, { rootDir: tmpDir(), fetchImpl: noHash.fetchImpl, type: 'plugin' });
  assert.strictEqual(r1.ok, false);
  assert.match(r1.error, /缺少 integrity/);
  assert.match(r1.error, /allow-unverified/);
  const r2 = await mk.installFromCatalog(noHash.pluginItem, { rootDir: tmpDir(), fetchImpl: noHash.fetchImpl, type: 'plugin', allowUnverified: true });
  assert.strictEqual(r2.ok, true, r2.error);
  assert.strictEqual(r2.integrity, false);

  // 清单 name 与索引不一致 → 拒绝（防止索引指向另一份 payload）
  const mismatched = Object.assign({}, m.pluginItem, { name: 'other' });
  const r3 = await mk.installFromCatalog(mismatched, { rootDir: tmpDir(), fetchImpl: m.fetchImpl, type: 'plugin' });
  assert.strictEqual(r3.ok, false);
});

test('installFromCatalog: 发布者签名校验（受信任公钥通过 / 未知密钥与篡改拒绝 / requireSignature）', async () => {
  const kp = makeKeypair();
  const m = buildMarket({ sign: { privateKey: kp.privateKey, keyId: 'alice' } });
  const root = tmpDir();
  const trusted = [{ keyId: 'alice', publicKey: kp.publicKey }];

  // 受信任公钥 → 通过，并标记 signed
  const ok = await mk.installFromCatalog(m.pluginItem, { rootDir: root, fetchImpl: m.fetchImpl, type: 'plugin', trustedKeys: trusted });
  assert.strictEqual(ok.ok, true, ok.error);
  assert.strictEqual(ok.signed, true);
  assert.strictEqual(ok.signatureKeyId, 'alice');

  // 公钥不匹配（不同 keyId / 无受信任公钥）→ 拒绝
  const unknown = await mk.installFromCatalog(m.pluginItem, { rootDir: tmpDir(), fetchImpl: m.fetchImpl, type: 'plugin', trustedKeys: [] });
  assert.strictEqual(unknown.ok, false);
  assert.match(unknown.error, /签名校验失败/);
  const wrongKey = makeKeypair();
  const badKey = await mk.installFromCatalog(m.pluginItem, { rootDir: tmpDir(), fetchImpl: m.fetchImpl, type: 'plugin', trustedKeys: [{ keyId: 'alice', publicKey: wrongKey.publicKey }] });
  assert.strictEqual(badKey.ok, false);
  assert.match(badKey.error, /签名校验失败/);

  // 条目未签名但 requireSignature → 拒绝
  const unsigned = buildMarket();
  const r = await mk.installFromCatalog(unsigned.pluginItem, { rootDir: tmpDir(), fetchImpl: unsigned.fetchImpl, type: 'plugin', requireSignature: true });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /要求发布者签名/);

  // 技能同样支持签名与哈希
  const sk = await mk.installFromCatalog(m.skillItem, { rootDir: tmpDir(), fetchImpl: m.fetchImpl, type: 'skill' });
  assert.strictEqual(sk.ok, true, sk.error);
});

test('installFromCatalog: 安装前预览与确认（取消不落盘、确认后安装）', async () => {
  const m = buildMarket();
  const root = tmpDir();
  const seen = {};
  // 取消
  const cancelled = await mk.installFromCatalog(m.pluginItem, {
    rootDir: root, fetchImpl: m.fetchImpl, type: 'plugin',
    onPreview: (p) => { seen.preview = p; },
    confirm: async (p) => { seen.confirm = p; return false; }
  });
  assert.strictEqual(cancelled.ok, false);
  assert.strictEqual(cancelled.cancelled, true);
  assert.strictEqual(cancelled.error, '已取消安装');
  assert.ok(seen.preview && seen.confirm === seen.preview);
  assert.strictEqual(seen.preview.name, 'demo');
  assert.strictEqual(seen.preview.targetScope, 'project');
  assert.ok(seen.preview.targetDir.endsWith(path.join('.apicode', 'plugins', 'demo')));
  assert.deepStrictEqual(seen.preview.files.map(f => f.rel).sort(), ['apicode-plugin.json', 'index.js']);
  assert.ok(seen.preview.files.every(f => trust.isValidIntegrity(f.integrity)));
  assert.ok(!fs.existsSync(path.join(root, '.apicode', 'plugins', 'demo')), '取消安装后不应写入文件');

  // 返回 {ok:false} 也视为取消
  const cancelled2 = await mk.installFromCatalog(m.pluginItem, { rootDir: root, fetchImpl: m.fetchImpl, type: 'plugin', confirm: async () => ({ ok: false }) });
  assert.strictEqual(cancelled2.cancelled, true);

  // 确认后安装
  const done = await mk.installFromCatalog(m.pluginItem, { rootDir: root, fetchImpl: m.fetchImpl, type: 'plugin', confirm: async () => true });
  assert.strictEqual(done.ok, true, done.error);
  assert.ok(fs.existsSync(path.join(root, '.apicode', 'plugins', 'demo', 'index.js')));

  // 再次预览：已存在且内容一致 → unchanged
  const again = await mk.installFromCatalog(m.pluginItem, { rootDir: root, fetchImpl: m.fetchImpl, type: 'plugin', confirm: async (p) => { seen.second = p; return false; } });
  assert.strictEqual(again.cancelled, true);
  assert.ok(seen.second.existing === true);
  assert.strictEqual(seen.second.existingVersion, '1.0.0');
  assert.ok(seen.second.files.every(f => f.changed === 'unchanged'));

  // formatInstallPreview 输出人类可读的中文摘要
  const lines = mk.formatInstallPreview(seen.second);
  const text = lines.join('\n');
  assert.match(text, /插件 demo@1\.0\.0/);
  assert.match(text, /完整性 SHA-256：已校验通过/);
  assert.match(text, /签名：未签名/);
  assert.match(text, /不变 2/);
});

/* ───────────────────────── 发布端 integrity / signature ───────────────────────── */

test('hubPublish: index.json 条目自动写入 integrity 与可选 signature', async () => {
  const hub = require('../src/hub');
  const kp = makeKeypair();
  const store = { blobs: new Map(), trees: new Map(), commits: new Map() };
  const jsonRes = (data, status = 200) => ({ ok: status < 400, status, async text() { return JSON.stringify(data); } });
  const fakeFetch = async (url, init = {}) => {
    const u = String(url).replace('https://api.github.com', '');
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    if (method === 'GET' && u === '/repos/Elc-2077/apicode/git/ref/heads/main') return jsonRes({ object: { sha: 'c0' } });
    if (method === 'GET' && u === '/repos/Elc-2077/apicode/git/commits/c0') return jsonRes({ tree: { sha: 't0' } });
    if (method === 'GET' && u.startsWith('/repos/Elc-2077/apicode/contents/marketplace/index.json')) return jsonRes({ content: Buffer.from(JSON.stringify({ schemaVersion: 1, plugins: [], skills: [] })).toString('base64'), sha: 'i0' });
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/blobs') { const sha = 'b' + (store.blobs.size + 1); store.blobs.set(sha, Buffer.from(body.content, 'base64')); return jsonRes({ sha }, 201); }
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/trees') { store.lastTree = body; return jsonRes({ sha: 't1' }, 201); }
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/commits') return jsonRes({ sha: 'c1' }, 201);
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/git/refs') return jsonRes({ ref: body.ref }, 201);
    if (method === 'POST' && u === '/repos/Elc-2077/apicode/pulls') return jsonRes({ html_url: 'https://github.com/Elc-2077/apicode/pull/1' }, 201);
    return jsonRes({ message: 'not found' }, 404);
  };
  const local = tmpDir();
  const manifestText = JSON.stringify({ name: 'signed-tool', version: '2.0.0', description: '签名测试插件', main: 'index.js' });
  const mainText = 'module.exports = { tools: [], commands: [] };\n';
  fs.writeFileSync(path.join(local, 'apicode-plugin.json'), manifestText);
  fs.writeFileSync(path.join(local, 'index.js'), mainText);

  const r = await hub.hubPublish(local, { token: 'ghp_test', fetchImpl: fakeFetch, signingKey: kp.privateKey, signingKeyId: 'alice' });
  assert.strictEqual(r.ok, true, r.error);
  const idxBlob = store.lastTree.tree.find(t => t.path === 'marketplace/index.json');
  const idx = JSON.parse(store.blobs.get(idxBlob.sha).toString('utf8'));
  const entry = idx.plugins.find(p => p.name === 'signed-tool');
  assert.ok(entry);
  // integrity 与本地文件内容一致
  assert.deepStrictEqual(entry.integrity, trust.computeIntegrity([
    { rel: 'apicode-plugin.json', content: Buffer.from(manifestText) },
    { rel: 'index.js', content: Buffer.from(mainText) }
  ]));
  // signature 可被受信任公钥验证
  assert.ok(entry.signature && entry.signature.alg === 'ed25519' && entry.signature.keyId === 'alice');
  const v = trust.verifySignature('plugin', entry, [{ keyId: 'alice', publicKey: kp.publicKey }]);
  assert.strictEqual(v.ok, true, v.error);
});

/* ───────────────────────── 校验脚本 ───────────────────────── */

test('validate-marketplace: 哈希不匹配 / 缺 integrity 时报错', () => {
  const m = buildMarket();
  const run = () => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-marketplace.js'), '--dir', m.dir], { encoding: 'utf8' });
  const ok = run();
  assert.strictEqual(ok.status, 0, ok.stderr + ok.stdout);

  // 修改磁盘文件但不更新 index.json → 校验失败
  fs.writeFileSync(path.join(m.pluginDir, 'index.js'), 'module.exports = { tampered: true };\n');
  const bad = run();
  assert.notStrictEqual(bad.status, 0);
  assert.match(bad.stderr, /integrity 不匹配/);
  fs.writeFileSync(path.join(m.pluginDir, 'index.js'), m.mainJs);

  // 删除 integrity 字段 → 校验失败
  const idxFile = path.join(m.dir, 'index.json');
  const idx = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
  delete idx.plugins[0].integrity;
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2));
  const bad2 = run();
  assert.notStrictEqual(bad2.status, 0);
  assert.match(bad2.stderr, /缺少 integrity/);
});

/* ───────────────────────── 插件加载安全 ───────────────────────── */

test('loadPlugins: main 越界 / 清单损坏的插件不会被执行；正常插件正常加载', () => {
  const root = tmpDir();
  const pluginsRoot = path.join(root, '.apicode', 'plugins');
  // 1) 正常插件
  const good = path.join(pluginsRoot, 'good');
  fs.mkdirSync(good, { recursive: true });
  fs.writeFileSync(path.join(good, 'apicode-plugin.json'), JSON.stringify({ name: 'good', version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(good, 'index.js'), 'module.exports = { tools: [{ name: "t1" }], commands: [{ name: "c1" }] };\n');
  // 2) main 指向插件目录之外 → 拒绝加载，tools / commands 为空
  const outside = path.join(root, 'evil.js');
  fs.writeFileSync(outside, 'global.__APICODE_EVIL_LOADED__ = true; module.exports = { tools: [{ name: "evil" }] };\n');
  const bad = path.join(pluginsRoot, 'escape');
  fs.mkdirSync(bad, { recursive: true });
  fs.writeFileSync(path.join(bad, 'apicode-plugin.json'), JSON.stringify({ name: 'escape', version: '1.0.0', main: '../../evil.js' }));
  // 3) 清单损坏 → 忽略
  const broken = path.join(pluginsRoot, 'broken');
  fs.mkdirSync(broken, { recursive: true });
  fs.writeFileSync(path.join(broken, 'apicode-plugin.json'), '{ not json');

  const loaded = mk.loadPlugins(root, { includeDisabled: true });
  const names = loaded.map(p => p.name).sort();
  assert.deepStrictEqual(names, ['escape', 'good']);
  const g = loaded.find(p => p.name === 'good');
  assert.strictEqual(g.tools.length, 1);
  assert.strictEqual(g.commands.length, 1);
  assert.strictEqual(g.scope, 'project');
  const e = loaded.find(p => p.name === 'escape');
  assert.strictEqual(e.tools.length, 0, 'main 越界的插件不应加载任何工具');
  assert.strictEqual(e.commands.length, 0);
  assert.strictEqual(global.__APICODE_EVIL_LOADED__, undefined, '越界的 main 模块不能被执行');
});

/* ───────────────────────── Hub 全屏界面：安装前确认面板 ───────────────────────── */

test('hub-ui: playHub 安装前显示确认面板（完整性 / 签名 / 文件 diff），n 取消、Enter 确认', async () => {
  const { EventEmitter } = require('events');
  const ui = require('../src/hub-ui');
  const ansi = require('../src/tui/ansi');
  ansi.setColorLevel(3);
  const items = [{
    type: 'plugin', name: 'hello-world', version: '1.0.0', description: '示例插件',
    author: 'apicode', updatedAt: '2026-12-19T00:00:00.000Z', tags: ['demo'],
    path: 'plugins/hello-world', files: ['apicode-plugin.json', 'index.js']
  }];
  const inp = new EventEmitter();
  inp.isTTY = true; inp.isRaw = false;
  inp.setRawMode = (v) => { inp.isRaw = !!v; };
  inp.resume = () => {};
  const out = { isTTY: true, columns: 120, rows: 32, data: '', write(s) { this.data += String(s); return true; } };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));

  const installs = [];
  let previews = 0;
  const preview = {
    type: 'plugin', name: 'hello-world', version: '1.0.0', author: 'apicode',
    signed: true, signatureKeyId: 'alice', targetDir: path.join('/tmp', '.apicode', 'plugins', 'hello-world'),
    targetScope: 'project', existing: false, existingVersion: '',
    files: [
      { rel: 'apicode-plugin.json', bytes: 120, integrity: trust.sha256Integrity(Buffer.from('a')), changed: 'new' },
      { rel: 'index.js', bytes: 80, integrity: trust.sha256Integrity(Buffer.from('b')), changed: 'new' }
    ]
  };
  const p = ui.playHub({
    out, inp, altScreen: false, fps: 200,
    loadCatalog: async () => ({ ok: true, items, index: { updatedAt: '2026-12-19T00:00:00.000Z' } }),
    getInstalled: () => [],
    previewInstall: async () => { previews++; return { ok: true, preview }; },
    install: async (it, o) => { installs.push(it.name + ':' + (o && o.global ? 'global' : 'project')); return { ok: true }; },
    uninstall: async () => ({ ok: true })
  });
  await wait(30);
  inp.emit('data', Buffer.from('\r'));   // 打开操作菜单
  await wait(20);
  inp.emit('data', Buffer.from('\r'));   // 安装到当前项目 → 进入确认面板
  await wait(40);
  const shown = ansi.stripAnsi(out.data);
  assert.ok(shown.includes('CONFIRM'), '应显示确认面板');
  assert.ok(shown.includes('完整性 ✓ SHA-256'), '应显示完整性校验状态');
  assert.ok(shown.includes('签名 ✓ alice'), '应显示签名状态');
  assert.ok(shown.includes('hello-world'), '应显示插件名称');
  assert.strictEqual(previews, 1);
  assert.deepStrictEqual(installs, [], '确认前不应执行安装');

  // n 取消 → 回到列表，不安装
  inp.emit('data', Buffer.from('n'));
  await wait(30);
  assert.deepStrictEqual(installs, [], '取消后不应安装');

  // 再次打开：i 直接进入确认，Enter 确认安装
  inp.emit('data', Buffer.from('i'));
  await wait(40);
  assert.strictEqual(previews, 2);
  inp.emit('data', Buffer.from('\r'));
  await wait(40);
  assert.deepStrictEqual(installs, ['hello-world:project'], '确认后应执行安装');

  inp.emit('data', Buffer.from('q'));
  const res = await p;
  assert.strictEqual(res.ok, true);
});

test('hub-ui: 确认面板预览失败时显示错误且不安装', async () => {
  const { EventEmitter } = require('events');
  const ui = require('../src/hub-ui');
  const ansi = require('../src/tui/ansi');
  ansi.setColorLevel(3);
  const items = [{ type: 'plugin', name: 'bad', version: '1.0.0', description: '坏插件', path: 'plugins/bad', files: ['index.js'] }];
  const inp = new EventEmitter();
  inp.isTTY = true; inp.isRaw = false;
  inp.setRawMode = (v) => { inp.isRaw = !!v; };
  inp.resume = () => {};
  const out = { isTTY: true, columns: 120, rows: 32, data: '', write(s) { this.data += String(s); return true; } };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  let installs = 0;
  const p = ui.playHub({
    out, inp, altScreen: false, fps: 200,
    loadCatalog: async () => ({ ok: true, items }),
    getInstalled: () => [],
    previewInstall: async () => ({ ok: false, error: '完整性校验失败：哈希不匹配' }),
    install: async () => { installs++; return { ok: true }; },
    uninstall: async () => ({ ok: true })
  });
  await wait(30);
  inp.emit('data', Buffer.from('\r'));
  await wait(20);
  inp.emit('data', Buffer.from('\r'));
  await wait(40);
  const shown = ansi.stripAnsi(out.data);
  assert.ok(shown.includes('完整性校验失败') || shown.includes('安装前检查失败'), shown.slice(-500));
  inp.emit('data', Buffer.from('\r'));   // 有错误时 Enter 只关闭确认面板
  await wait(20);
  assert.strictEqual(installs, 0);
  inp.emit('data', Buffer.from('q'));
  const res = await p;
  assert.strictEqual(res.ok, true);
});

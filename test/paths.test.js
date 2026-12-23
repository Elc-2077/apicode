const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 隔离 HOME（paths.js 每次调用都现读 os.homedir() / APICODE_HOME）
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-paths-'));
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;
delete process.env.APICODE_HOME;

const paths = require('../src/paths');
const config = require('../src/config');

function reset() {
  delete process.env.APICODE_HOME;
  for (const ent of fs.readdirSync(FAKE_HOME)) fs.rmSync(path.join(FAKE_HOME, ent), { recursive: true, force: true });
}

const LEGACY = path.join(FAKE_HOME, '.api-usage-tracker');
const DEFAULT = path.join(FAKE_HOME, '.apicode');

test('paths: 新用户默认 ~/.apicode；APICODE_HOME 优先级最高', () => {
  reset();
  assert.equal(paths.dataDir(), DEFAULT);
  assert.equal(paths.source(), 'default');
  assert.equal(paths.isLegacy(), false);
  assert.equal(paths.configFile(), path.join(DEFAULT, 'config.json'));
  assert.equal(paths.dataPath('sessions'), path.join(DEFAULT, 'sessions'));
  assert.equal(paths.cacheDir('repo-map'), path.join(DEFAULT, 'cache', 'repo-map'));
  assert.equal(paths.displayDir(), '~/.apicode');
  assert.equal(paths.displayDir(path.join(DEFAULT, 'sessions', 'a.json')), '~/.apicode/sessions/a.json');

  const other = path.join(FAKE_HOME, 'custom-home');
  process.env.APICODE_HOME = other;
  assert.equal(paths.dataDir(), other);
  assert.equal(paths.source(), 'env');
  assert.equal(paths.isLegacy(), false);
  assert.equal(paths.configFile(), path.join(other, 'config.json'));
  assert.equal(paths.displayDir(), '~/custom-home');
  process.env.APICODE_HOME = '  ';
  assert.equal(paths.source(), 'default');
  delete process.env.APICODE_HOME;
});

test('paths: 老用户已有 ~/.api-usage-tracker 时继续兼容读取（不丢配置）', () => {
  reset();
  fs.mkdirSync(LEGACY, { recursive: true });
  fs.writeFileSync(path.join(LEGACY, 'config.json'), JSON.stringify({ apis: [{ name: 'old', apiKey: 'k' }], lastApi: 'old' }));
  assert.equal(paths.dataDir(), LEGACY);
  assert.equal(paths.source(), 'legacy');
  assert.equal(paths.isLegacy(), true);
  assert.equal(paths.displayDir(), '~/.api-usage-tracker');
  assert.equal(config.loadConfig().lastApi, 'old');

  // APICODE_HOME 依然优先于旧目录兼容
  const custom = path.join(FAKE_HOME, 'x');
  process.env.APICODE_HOME = custom;
  assert.equal(paths.dataDir(), custom);
  assert.equal(paths.source(), 'env');
  delete process.env.APICODE_HOME;

  // ~/.apicode 已有内容（迁移完成 / --keep-legacy）后优先使用新目录，无需重启即可生效
  fs.mkdirSync(DEFAULT, { recursive: true });
  assert.equal(paths.dataDir(), LEGACY, '空的新目录不抢占旧目录');
  fs.writeFileSync(path.join(DEFAULT, 'config.json'), JSON.stringify({ apis: [{ name: 'new', apiKey: 'k' }], lastApi: 'new' }));
  assert.equal(paths.dataDir(), DEFAULT);
  assert.equal(paths.source(), 'default');
  assert.equal(config.loadConfig().lastApi, 'new');
});

test('paths: config.js 走动态路径（APICODE_HOME / 旧目录 / 默认随环境即时切换）', () => {
  reset();
  assert.equal(config.configDir(), DEFAULT);
  config.saveConfig({ apis: [{ name: 'a', apiKey: 'sk-test-12345678' }], lastApi: 'a' });
  assert.ok(fs.existsSync(path.join(DEFAULT, 'config.json')));
  assert.equal(config.loadConfig().lastApi, 'a');

  const custom = path.join(FAKE_HOME, 'env-home');
  process.env.APICODE_HOME = custom;
  assert.equal(config.configDir(), custom);
  assert.equal(config.configPath(), path.join(custom, 'config.json'));
  config.saveConfig({ apis: [{ name: 'b', apiKey: 'sk-test-12345678' }], lastApi: 'b' });
  assert.ok(fs.existsSync(path.join(custom, 'config.json')));
  assert.equal(config.loadConfig().lastApi, 'b');
  // 默认目录里的旧配置不受影响
  delete process.env.APICODE_HOME;
  assert.equal(config.loadConfig().lastApi, 'a');
});

test('paths: ensureDataDir 递归创建目录', () => {
  reset();
  const d = paths.ensureDataDir();
  assert.equal(d, DEFAULT);
  assert.ok(fs.statSync(DEFAULT).isDirectory());
});

test('migrateHome: 无旧目录 / 已是新目录 / APICODE_HOME 已设置', () => {
  reset();
  assert.equal(paths.migrateHome().status, 'nothing');
  fs.mkdirSync(DEFAULT, { recursive: true });
  assert.equal(paths.migrateHome().status, 'already');
  fs.mkdirSync(LEGACY, { recursive: true });
  process.env.APICODE_HOME = path.join(FAKE_HOME, 'env');
  const r = paths.migrateHome();
  assert.equal(r.ok, false);
  assert.equal(r.status, 'env');
  assert.equal(r.code, 2);
  delete process.env.APICODE_HOME;
});

test('migrateHome: --dry-run 只统计不改动；正式迁移复制 + 校验 + 旧目录改名备份', () => {
  reset();
  fs.mkdirSync(path.join(LEGACY, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(LEGACY, 'backups', 'b1'), { recursive: true });
  fs.writeFileSync(path.join(LEGACY, 'config.json'), '{"apis":[]}');
  fs.writeFileSync(path.join(LEGACY, 'sessions', 's1.json'), '{"id":"s1"}');
  fs.writeFileSync(path.join(LEGACY, 'backups', 'b1', 'file.txt'), 'hello');

  const dry = paths.migrateHome({ dryRun: true, now: Date.UTC(2026, 0, 2, 3, 4, 5) });
  assert.equal(dry.ok, true);
  assert.equal(dry.status, 'dry-run');
  assert.equal(dry.files, 3);
  assert.equal(dry.bytes, Buffer.byteLength('{"apis":[]}') + Buffer.byteLength('{"id":"s1"}') + 5);
  assert.deepEqual(dry.entries, ['backups/b1/file.txt', 'config.json', 'sessions/s1.json']);
  assert.ok(fs.existsSync(LEGACY), 'dry-run 不动旧目录');
  assert.ok(!fs.existsSync(DEFAULT), 'dry-run 不创建新目录');

  const r = paths.migrateHome({ now: Date.UTC(2026, 0, 2, 3, 4, 5) });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'migrated');
  assert.equal(r.copied, 3);
  assert.equal(r.skipped, 0);
  assert.equal(r.files, 3);
  assert.ok(r.backup.endsWith('.api-usage-tracker.migrated-20260102030405'), r.backup);
  assert.ok(!fs.existsSync(LEGACY), '旧目录已改名');
  assert.ok(fs.existsSync(path.join(r.backup, 'config.json')), '备份里有原文件');
  assert.equal(fs.readFileSync(path.join(DEFAULT, 'sessions', 's1.json'), 'utf-8'), '{"id":"s1"}');
  assert.equal(fs.readFileSync(path.join(DEFAULT, 'backups', 'b1', 'file.txt'), 'utf-8'), 'hello');
  // 迁移后立即使用新目录
  assert.equal(paths.dataDir(), DEFAULT);
  assert.equal(paths.source(), 'default');
  // 再跑一次：旧目录已改名、新目录已存在 → already
  assert.equal(paths.migrateHome().status, 'already');
});

test('migrateHome: 目标非空且未加 --force 时中止；--force 只补缺不覆盖；--keep-legacy 保留旧目录', () => {
  reset();
  fs.mkdirSync(LEGACY, { recursive: true });
  fs.writeFileSync(path.join(LEGACY, 'config.json'), '{"from":"legacy"}');
  fs.writeFileSync(path.join(LEGACY, 'records.json'), '{"from":"legacy"}');
  fs.mkdirSync(DEFAULT, { recursive: true });
  fs.writeFileSync(path.join(DEFAULT, 'config.json'), '{"from":"new"}');

  const conflict = paths.migrateHome();
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.code, 1);
  assert.ok(fs.existsSync(LEGACY));
  const dryForce = paths.migrateHome({ dryRun: true, force: true });
  assert.equal(dryForce.skipExisting, 1);
  assert.equal(dryForce.status, 'dry-run');

  const merged = paths.migrateHome({ force: true, keepLegacy: true });
  assert.equal(merged.ok, true);
  assert.equal(merged.status, 'migrated');
  assert.equal(merged.copied, 1);
  assert.equal(merged.skipped, 1);
  assert.equal(merged.backup, '');
  assert.ok(fs.existsSync(LEGACY), '--keep-legacy 保留旧目录');
  // 已有文件保留不被覆盖，缺的补上
  assert.equal(fs.readFileSync(path.join(DEFAULT, 'config.json'), 'utf-8'), '{"from":"new"}');
  assert.equal(fs.readFileSync(path.join(DEFAULT, 'records.json'), 'utf-8'), '{"from":"legacy"}');
  // 新目录已有内容 → 立即切到新目录
  assert.equal(paths.dataDir(), DEFAULT);
});

test('paths: 各模块的路径都经 paths.js 动态解析（无硬编码 .api-usage-tracker）', () => {
  reset();
  const custom = path.join(FAKE_HOME, 'dyn');
  process.env.APICODE_HOME = custom;
  try {
    const sessions = require('../src/sessions');
    assert.equal(sessions.sessionDir(), path.join(custom, 'sessions'));
    const tracker = require('../src/tracker');
    assert.equal(tracker.dataFilePath(), path.join(custom, 'records.json'));
    const backups = require('../src/backups');
    assert.equal(backups.backupsRoot(), path.join(custom, 'backups'));
    // 写入记录落到 APICODE_HOME 而非旧目录 / 默认目录
    tracker.addRecord({ platform: 'openai', model: 'gpt-4o', inputTokens: 1, outputTokens: 2, cost: 0 });
    assert.ok(fs.existsSync(path.join(custom, 'records.json')));
    assert.ok(!fs.existsSync(DEFAULT) || !fs.existsSync(path.join(DEFAULT, 'records.json')));
    assert.ok(fs.readFileSync(path.join(__dirname, '..', 'src', 'paths.js'), 'utf-8').includes('APICODE_HOME'));
  } finally {
    delete process.env.APICODE_HOME;
  }
});

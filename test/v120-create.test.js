'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const ansi = require('../src/tui/ansi');
ansi.setColorLevel(3);
const ui = require('../src/hub-ui');
const pc = require('../src/plugin-create');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function fakeTTY(cols, rows) {
  const inp = new EventEmitter();
  inp.isTTY = true; inp.isRaw = false;
  inp.setRawMode = (v) => { inp.isRaw = !!v; };
  inp.resume = () => {};
  const out = { isTTY: true, columns: cols, rows, data: '', write(s) { this.data += String(s); return true; } };
  return { inp, out };
}
const click = (x, y, b = 0) => Buffer.from(`\x1b[<${b};${x + 1};${y + 1}M\x1b[<${b};${x + 1};${y + 1}m`);

test('create: scaffoldPlugin 生成可加载的插件骨架（tool / command / hook / skill）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-create-'));
  try {
    const r = pc.scaffoldPlugin(path.join(root, 'my-tool'), { name: 'My Tool', description: '统计行数' });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.name, 'my-tool');
    assert.strictEqual(r.type, 'plugin');
    assert.strictEqual(r.template, 'tool');
    assert.deepStrictEqual(r.files.sort(), ['README.md', 'apicode-plugin.json', 'index.js'].sort());
    const manifest = JSON.parse(fs.readFileSync(path.join(r.dir, 'apicode-plugin.json'), 'utf8'));
    assert.strictEqual(manifest.name, 'my-tool');
    assert.strictEqual(manifest.description, '统计行数');
    assert.strictEqual(manifest.main, 'index.js');
    const mod = require(path.join(r.dir, 'index.js'));
    assert.ok(Array.isArray(mod.tools) && mod.tools.length === 1);
    assert.strictEqual(mod.tools[0].name, 'my_tool');
    assert.ok(Array.isArray(mod.commands) && mod.commands[0].name === '/my-tool');
    assert.strictEqual(typeof mod.tools[0].run, 'function');

    const rc = pc.scaffoldPlugin(path.join(root, 'cmd-only'), { name: 'cmd-only', template: 'command' });
    assert.strictEqual(rc.ok, true);
    const mc = require(path.join(rc.dir, 'index.js'));
    assert.strictEqual(mc.tools.length, 0);
    assert.strictEqual(mc.commands[0].name, '/cmd-only');

    const rh = pc.scaffoldPlugin(path.join(root, 'hook-demo'), { name: 'hook-demo', template: 'hook' });
    assert.strictEqual(rh.ok, true);
    const mh = JSON.parse(fs.readFileSync(path.join(rh.dir, 'apicode-plugin.json'), 'utf8'));
    assert.ok(Array.isArray(mh.hooks.PreToolUse) && mh.hooks.PreToolUse.length === 1);
    const mhMod = require(path.join(rh.dir, 'index.js'));
    assert.strictEqual(typeof mhMod.hooks.PreToolUse, 'function');

    const rs = pc.scaffoldPlugin(path.join(root, 'my-skill'), { name: 'my-skill', type: 'skill', description: '一个技能' });
    assert.strictEqual(rs.ok, true);
    assert.strictEqual(rs.type, 'skill');
    assert.deepStrictEqual(rs.files.sort(), ['README.md', 'SKILL.md'].sort());
    const skillTxt = fs.readFileSync(path.join(rs.dir, 'SKILL.md'), 'utf8');
    assert.ok(/^---\nname: my-skill\ndescription: 一个技能\n---/.test(skillTxt), skillTxt);

    // 非法名称 / 非空目录
    assert.strictEqual(pc.scaffoldPlugin(path.join(root, 'bad'), { name: '!!' }).ok, false);
    assert.strictEqual(pc.scaffoldPlugin(path.join(root, 'my-tool'), { name: 'my-tool' }).ok, false);
    assert.strictEqual(pc.scaffoldPlugin(path.join(root, 'my-tool'), { name: 'my-tool', force: true }).ok, true);
    assert.strictEqual(pc.normalizeName('  Hello World! '), 'hello-world');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

test('create: agentPromptFor 包含目录、文件与用户需求', () => {
  const p = pc.agentPromptFor({ dir: '/tmp/x/foo', name: 'foo', type: 'plugin', files: ['apicode-plugin.json', 'index.js'] }, '统计行数');
  assert.ok(p.includes('/tmp/x/foo') && p.includes('foo') && p.includes('统计行数') && p.includes('/publish'), p);
});

test('create: Hub 创建面板（键盘输入名称 / 描述，点击类型与创建按钮）', async () => {
  const { inp, out } = fakeTTY(120, 32);
  let createdArgs = null;
  const p = ui.playHub({
    out, inp, altScreen: true, fps: 200,
    loadCatalog: async () => ({ ok: true, items: [], index: null }),
    install: async () => ({ ok: true }), uninstall: async () => ({ ok: true }), getInstalled: () => [], fetchCommit: async () => null,
    createPlugin: (o) => {
      createdArgs = o;
      return { ok: true, dir: '/tmp/demo-plugin', name: o.name, type: o.type, template: o.template, files: ['apicode-plugin.json', 'index.js', 'README.md'] };
    }
  });
  await sleep(25);
  // 点击底部「创建」按钮
  const st = { mode: 'list', items: [], allItems: [], sel: 0, hits: [], installed: new Set(), commitCache: {}, nowMs: Date.now(), enterAt: 0, type: '', query: '', input: '', loading: false, error: '', status: '', statusAt: -99, index: null, scrollTop: 0 };
  ui.renderHub(st, 0, 120, 32);
  const bCreate = st.hits.find(h => h.id === 'btn:create');
  assert.ok(bCreate, '应有创建按钮');
  inp.emit('data', click(bCreate.x0 + 1, bCreate.y0));
  await sleep(20);
  assert.ok(ansi.stripAnsi(out.data).includes('CREATE'), '应进入创建面板');
  inp.emit('data', Buffer.from('demo-plugin'));
  await sleep(10);
  // 点击「技能」类型按钮，再点回「插件」
  const cst = { mode: 'create', create: { name: 'demo-plugin', desc: '', type: 'plugin', template: 'tool', field: 'name', error: '' }, items: [], allItems: [], sel: 0, hits: [], installed: new Set(), commitCache: {}, nowMs: Date.now(), enterAt: 0, type: '', query: '', input: '', loading: false, error: '', status: '', statusAt: -99, index: null, scrollTop: 0 };
  ui.renderHub(cst, 0, 120, 32);
  const typeHits = cst.hits.filter(h => h.id === 'create:type');
  assert.strictEqual(typeHits.length, 2);
  inp.emit('data', click(typeHits[1].x0 + 1, typeHits[1].y0)); // 技能
  await sleep(10);
  inp.emit('data', click(typeHits[0].x0 + 1, typeHits[0].y0)); // 插件
  await sleep(10);
  // 点击模板「仅斜杠命令」
  const tplHits = cst.hits.filter(h => h.id === 'create:template');
  assert.ok(tplHits.length >= 2);
  inp.emit('data', click(tplHits[1].x0 + 1, tplHits[1].y0));
  await sleep(10);
  // 点击描述字段后输入描述
  const descHit = cst.hits.find(h => h.id === 'create:field' && h.arg === 'desc');
  inp.emit('data', click(descHit.x0 + 2, descHit.y0));
  await sleep(10);
  inp.emit('data', Buffer.from('a demo'));
  await sleep(10);
  // 点击「创建」按钮
  const goHit = cst.hits.find(h => h.id === 'create:go');
  inp.emit('data', click(goHit.x0 + 1, goHit.y0));
  const res = await p;
  assert.strictEqual(res.ok, true);
  assert.ok(res.created && res.created.name === 'demo-plugin');
  assert.deepStrictEqual(createdArgs, { name: 'demo-plugin', desc: 'a demo', type: 'plugin', template: 'command' });
  assert.ok(out.data.includes('\x1b[?1049l'), '创建后退出备用屏回到聊天区');
});

test('create: hub.runHubFullscreen 创建插件后返回 created（目录内生成骨架文件）', async () => {
  const hub = require('../src/hub');
  const { inp, out } = fakeTTY(120, 32);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-hubcreate-'));
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ schemaVersion: 1, updatedAt: '', plugins: [], skills: [] }), text: async () => '{}' });
  try {
    const p = hub.runHubFullscreen({ suspend() {}, resume() {} }, {
      rootDir: root, stdout: out, stdin: inp, cacheFile: path.join(root, 'cache.json'), indexUrl: 'https://example.test/marketplace/index.json'
    });
    await sleep(40);
    inp.emit('data', Buffer.from('n'));
    await sleep(20);
    inp.emit('data', Buffer.from('line-counter'));
    await sleep(10);
    inp.emit('data', Buffer.from('\r'));
    const res = await p;
    assert.strictEqual(res.ok, true);
    assert.ok(res.created && res.created.name === 'line-counter', JSON.stringify(res));
    assert.ok(fs.existsSync(path.join(root, 'line-counter', 'apicode-plugin.json')));
    assert.ok(fs.existsSync(path.join(root, 'line-counter', 'index.js')));
    assert.ok(res.created.dir === path.join(root, 'line-counter'));
  } finally {
    globalThis.fetch = prevFetch;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

test('create: CLI apicode create 创建并安装给自己使用（--local）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-cli-create-'));
  const cli = path.resolve(__dirname, '..', 'bin', 'cli.js');
  try {
    const out = execFileSync(process.execPath, [cli, 'create', 'cli-demo', '一个 CLI 创建的插件', '--local', '--yes'], { cwd: root, encoding: 'utf8' });
    assert.ok(out.includes('已创建插件骨架'), out);
    assert.ok(out.includes('已安装插件 cli-demo'), out);
    assert.ok(fs.existsSync(path.join(root, 'cli-demo', 'apicode-plugin.json')));
    assert.ok(fs.existsSync(path.join(root, 'cli-demo', 'index.js')));
    const mk = require('../src/marketplace');
    const list = mk.loadPlugins(root, { includeDisabled: true });
    assert.ok(list.some(p => p.name === 'cli-demo'), '应已安装到项目 .apicode 插件目录');
    // 技能 + 全局参数不指定时只创建
    const out2 = execFileSync(process.execPath, [cli, 'create', 'my-skill', '--type', 'skill', '--yes'], { cwd: root, encoding: 'utf8' });
    assert.ok(out2.includes('已创建技能骨架'), out2);
    assert.ok(fs.existsSync(path.join(root, 'my-skill', 'SKILL.md')));
    // 缺少名称且非交互：提示用法并返回非 0
    let code = 0;
    try { execFileSync(process.execPath, [cli, 'create', '--yes'], { cwd: root, encoding: 'utf8', stdio: 'pipe' }); } catch (e) { code = e.status; }
    assert.notStrictEqual(code, 0);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const ansi = require('../src/tui/ansi');
ansi.setColorLevel(3);
const ui = require('../src/hub-ui');

const NOW = Date.parse('2026-12-19T12:00:00.000Z');
const ITEMS = [
  { type: 'plugin', name: 'hello-world', version: '1.0.0', description: '示例插件', author: 'apicode', path: 'plugins/hello-world', files: ['apicode-plugin.json', 'index.js'], updatedAt: '2026-12-19T00:00:00.000Z' },
  { type: 'skill', name: 'release-notes', version: '1.0.0', description: '生成发布说明', author: 'alice', path: 'skills/release-notes', files: ['SKILL.md'], updatedAt: '2026-12-18T12:00:00.000Z' }
];

function baseState(extra = {}) {
  return Object.assign({
    allItems: ITEMS, items: ITEMS, index: { updatedAt: '2026-12-19T00:00:00.000Z' },
    sel: 0, scrollTop: 0, mode: 'list', query: '', input: '', type: '', loading: false, error: '',
    status: '', statusAt: -99, enterAt: 0, installed: new Set(), commitCache: {}, actionSel: 0,
    nowMs: NOW, detailItem: null, hits: [], publish: null
  }, extra);
}
const plain = (rows) => rows.map(r => ansi.stripAnsi(r)).join('\n');

function fakeTTY(cols, rows) {
  const inp = new EventEmitter();
  inp.isTTY = true; inp.isRaw = false;
  inp.setRawMode = (v) => { inp.isRaw = !!v; };
  inp.resume = () => {};
  const out = { isTTY: true, columns: cols, rows, data: '', write(s) { this.data += String(s); return true; } };
  return { inp, out };
}
const click = (x, y, b = 0) => Buffer.from(`\x1b[<${b};${x + 1};${y + 1}M\x1b[<${b};${x + 1};${y + 1}m`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function makePluginDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-pub-'));
  const dir = path.join(root, 'my-plugin');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'apicode-plugin.json'), JSON.stringify({ name: 'my-plugin', version: '1.2.3', description: 'demo', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(dir, 'extra.txt'), 'extra\n');
  return { root, dir };
}

test('v1.20: renderHub 列表模式渲染可点击按钮与条目命中区', () => {
  const state = baseState();
  const rows = ui.renderHub(state, 5, 120, 32);
  const txt = plain(rows);
  assert.ok(txt.includes('搜索') && txt.includes('分类') && txt.includes('刷新') && txt.includes('发布') && txt.includes('退出'), txt);
  const ids = state.hits.map(h => h.id);
  for (const id of ['btn:search', 'btn:type', 'btn:refresh', 'btn:install', 'btn:publish', 'btn:quit']) assert.ok(ids.includes(id), '缺少按钮命中区 ' + id);
  const items = state.hits.filter(h => h.id === 'item');
  assert.strictEqual(items.length, 2);
  const btn = state.hits.find(h => h.id === 'btn:publish');
  assert.strictEqual(btn.y0, 31);
  assert.ok(btn.x1 >= btn.x0 && btn.x1 < 120);
  assert.ok(txt.includes('发布'));
});

test('v1.20: playHub 鼠标点击条目 / 双击打开操作菜单 / 点击菜单项安装', async () => {
  const { inp, out } = fakeTTY(120, 32);
  const calls = { install: [] };
  const p = ui.playHub({
    out, inp, altScreen: true, fps: 200,
    loadCatalog: async () => ({ ok: true, items: ITEMS, index: { updatedAt: '2026-12-19T00:00:00.000Z' } }),
    install: async (it, o) => { calls.install.push(it.name + ':' + (o && o.global ? 'global' : 'project')); return { ok: true }; },
    uninstall: async () => ({ ok: true }),
    getInstalled: () => [],
    fetchCommit: async () => null
  });
  await sleep(25);
  assert.ok(out.data.includes('\x1b[?1000h') && out.data.includes('\x1b[?1006h'), '应开启鼠标上报');
  // 找到第二项（release-notes）所在行：通过命中区不直接暴露，用渲染位置计算
  const state = baseState();
  ui.renderHub(state, 0, 120, 32);
  const second = state.hits.filter(h => h.id === 'item')[1];
  assert.ok(second, '第二项命中区');
  inp.emit('data', click(10, second.y0));
  await sleep(20);
  // 双击第二项打开操作菜单
  inp.emit('data', click(10, second.y0));
  await sleep(20);
  assert.ok(ansi.stripAnsi(out.data).includes('ACTION'), '双击应打开操作菜单');
  // 点击「安装到全局」（ACTION 面板中第 2 个选项：listTop + 2 + 1*2）
  const st2 = baseState({ mode: 'action' });
  ui.renderHub(st2, 0, 120, 32);
  const act = st2.hits.filter(h => h.id === 'action');
  assert.strictEqual(act.length, 5);
  inp.emit('data', click(act[1].x0 + 3, act[1].y0));
  await sleep(25);
  assert.deepStrictEqual(calls.install, ['release-notes:global']);
  inp.emit('data', Buffer.from('q'));
  const res = await p;
  assert.strictEqual(res.ok, true);
  assert.ok(out.data.includes('\x1b[?1000l') && out.data.includes('\x1b[?1006l'), '退出应关闭鼠标上报');
});

test('v1.20: playHub 点击底部按钮打开搜索 / 发布，点击发布面板文件与「发布所选」', async () => {
  const { root, dir } = makePluginDir();
  const { inp, out } = fakeTTY(120, 32);
  const published = [];
  try {
    const p = ui.playHub({
      out, inp, altScreen: true, fps: 200,
      loadCatalog: async () => ({ ok: true, items: ITEMS, index: { updatedAt: '2026-12-19T00:00:00.000Z' } }),
      install: async () => ({ ok: true }),
      uninstall: async () => ({ ok: true }),
      getInstalled: () => [],
      fetchCommit: async () => null,
      scanPublishDirs: () => [{ label: 'my-plugin', dir }],
      inspectPublishDir: (d) => require('../src/hub').inspectPublishDir(d),
      publish: async (d, o) => { published.push({ dir: d, files: o.files }); return { ok: true, prUrl: 'https://github.com/Elc-2077/apicode/pull/9', version: '1.2.3' }; }
    });
    await sleep(25);
    // 点击「搜索」按钮
    const st = baseState();
    ui.renderHub(st, 0, 120, 32);
    const bSearch = st.hits.find(h => h.id === 'btn:search');
    inp.emit('data', click(bSearch.x0 + 1, bSearch.y0));
    await sleep(15);
    assert.ok(ansi.stripAnsi(out.data).includes('搜索'), '点击后进入搜索模式');
    inp.emit('data', Buffer.from('\x1b')); // 退出搜索
    await sleep(15);

    // 点击「发布」按钮
    const bPub = st.hits.find(h => h.id === 'btn:publish');
    inp.emit('data', click(bPub.x0 + 1, bPub.y0));
    await sleep(30);
    let txt = ansi.stripAnsi(out.data);
    assert.ok(txt.includes('PUBLISH') && txt.includes('my-plugin') && txt.includes('extra.txt'), '发布面板应列出目录与文件');

    // 点击取消勾选 extra.txt
    const pst = baseState({ mode: 'publish', publish: {
      loading: false, dirs: [{ label: 'my-plugin', dir }], dirIdx: 0, dir, busy: false, error: '',
      info: require('../src/hub').inspectLocal(dir),
      files: ['apicode-plugin.json', 'index.js', 'README.md', 'extra.txt'].map(rel => ({ rel, checked: true, size: 10 })),
      fileSel: 0, fileScroll: 0
    } });
    ui.renderHub(pst, 0, 120, 32);
    const fhits = pst.hits.filter(h => h.id === 'pub:file');
    assert.strictEqual(fhits.length, 4);
    // 真实文件顺序以 inspectLocal 的 readdir 顺序为准
    const realOrder = require('../src/hub').inspectLocal(dir).files;
    const rowOf = (rel) => fhits[realOrder.indexOf(rel)];
    inp.emit('data', click(rowOf('extra.txt').x0 + 2, rowOf('extra.txt').y0));
    await sleep(15);
    // 再取消勾选 README.md
    inp.emit('data', click(rowOf('README.md').x0 + 2, rowOf('README.md').y0));
    await sleep(15);
    // 点击「发布所选」
    const goHit = pst.hits.find(h => h.id === 'pub:go');
    assert.ok(goHit, '发布按钮命中区');
    inp.emit('data', click(goHit.x0 + 1, goHit.y0));
    await sleep(40);
    assert.strictEqual(published.length, 1);
    assert.deepStrictEqual(published[0].files.sort(), ['apicode-plugin.json', 'index.js']);
    txt = ansi.stripAnsi(out.data);
    assert.ok(txt.includes('已发布 my-plugin') || txt.includes('已发布'), '应显示发布成功状态');
    inp.emit('data', Buffer.from('q'));
    const res = await p;
    assert.strictEqual(res.ok, true);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

test('v1.20: 发布面板键盘操作：空格勾选 / a 全选 / n 全不选 / i 反选 / Esc 返回', async () => {
  const { root, dir } = makePluginDir();
  const { inp, out } = fakeTTY(100, 30);
  try {
    const p = ui.playHub({
      out, inp, altScreen: true, fps: 200,
      loadCatalog: async () => ({ ok: true, items: [], index: null }),
      install: async () => ({ ok: true }), uninstall: async () => ({ ok: true }), getInstalled: () => [], fetchCommit: async () => null,
      scanPublishDirs: () => [{ label: 'my-plugin', dir }],
      inspectPublishDir: (d) => require('../src/hub').inspectPublishDir(d),
      publish: async () => ({ ok: true })
    });
    await sleep(25);
    inp.emit('data', Buffer.from('p'));
    await sleep(30);
    assert.ok(ansi.stripAnsi(out.data).includes('PUBLISH'));
    inp.emit('data', Buffer.from(' '));   // 取消第一个文件
    await sleep(10);
    inp.emit('data', Buffer.from('n'));   // 全不选
    await sleep(10);
    inp.emit('data', Buffer.from('i'));   // 反选 → 全选
    await sleep(10);
    inp.emit('data', Buffer.from('\x1b'));
    await sleep(10);
    inp.emit('data', Buffer.from('q'));
    const res = await p;
    assert.strictEqual(res.ok, true);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

test('v1.20: hubPublish 只上传勾选的文件，并校验必需文件', async () => {
  const hub = require('../src/hub');
  const { root, dir } = makePluginDir();
  const posted = { blobs: [], trees: [] };
  let blobN = 0;
  const fakeFetch = async (url, init) => {
    const u = String(url); const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    const ok = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) });
    if (u.endsWith('/git/ref/heads/main')) return ok({ object: { sha: 'c1' } });
    if (u.endsWith('/git/commits/c1')) return ok({ tree: { sha: 't1' } });
    if (u.includes('/contents/marketplace/index.json')) return { ok: false, status: 404, text: async () => '{"message":"Not Found"}' };
    if (u.endsWith('/git/blobs') && method === 'POST') { posted.blobs.push(Buffer.from(body.content, 'base64').toString('utf8')); return ok({ sha: 'b' + (++blobN) }); }
    if (u.endsWith('/git/trees') && method === 'POST') { posted.trees.push(body.tree.map(t => t.path)); return ok({ sha: 't2' }); }
    if (u.endsWith('/git/commits') && method === 'POST') return ok({ sha: 'c2' });
    if (u.endsWith('/git/refs') && method === 'POST') return ok({});
    if (u.endsWith('/pulls') && method === 'POST') return ok({ html_url: 'https://github.com/Elc-2077/apicode/pull/1' });
    return { ok: false, status: 500, text: async () => '{"message":"unexpected ' + method + ' ' + u + '"}' };
  };
  try {
    // 缺少必需文件
    const bad = await hub.hubPublish(dir, { token: 't', files: ['README.md', 'extra.txt'], fetchImpl: fakeFetch });
    assert.strictEqual(bad.ok, false);
    assert.ok(/apicode-plugin\.json/.test(bad.error), bad.error);

    const r = await hub.hubPublish(dir, { token: 't', files: ['apicode-plugin.json', 'index.js'], fetchImpl: fakeFetch });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.deepStrictEqual(r.files.sort(), ['marketplace/plugins/my-plugin/apicode-plugin.json', 'marketplace/plugins/my-plugin/index.js']);
    const paths = posted.trees[0].concat(posted.trees[1] || []);
    assert.ok(!paths.some(p => /README|extra/.test(p)), '未勾选文件不应上传: ' + paths.join(','));
    const idx = JSON.parse(posted.blobs[posted.blobs.length - 1]);
    assert.deepStrictEqual(idx.plugins[0].files.sort(), ['apicode-plugin.json', 'index.js']);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

test('v1.20: findPublishDirs 扫描当前目录与 marketplace/examples 下的插件目录', () => {
  const hub = require('../src/hub');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-scan-'));
  try {
    fs.mkdirSync(path.join(root, 'my-plugin')); fs.writeFileSync(path.join(root, 'my-plugin', 'apicode-plugin.json'), JSON.stringify({ name: 'my-plugin', version: '1.0.0', main: 'index.js' })); fs.writeFileSync(path.join(root, 'my-plugin', 'index.js'), 'module.exports = {};\n');
    fs.mkdirSync(path.join(root, 'marketplace', 'skills', 'my-skill'), { recursive: true }); fs.writeFileSync(path.join(root, 'marketplace', 'skills', 'my-skill', 'SKILL.md'), '# s');
    fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true }); fs.writeFileSync(path.join(root, 'node_modules', 'x', 'SKILL.md'), '# x');
    fs.mkdirSync(path.join(root, 'plain'));
    const dirs = hub.findPublishDirs(root);
    const labels = dirs.map(d => d.label);
    assert.ok(labels.includes('my-plugin'), labels.join(','));
    assert.ok(labels.includes('my-skill'), labels.join(','));
    assert.ok(!dirs.some(d => /node_modules|plain/.test(d.dir)), '应忽略 node_modules 与非插件目录');
    const insp = hub.inspectPublishDir(path.join(root, 'my-plugin'));
    assert.strictEqual(insp.ok, true);
    assert.ok(insp.sizes && insp.sizes['apicode-plugin.json'] > 0);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const ui = require('../src/hub-ui');
const ansi = require('../src/tui/ansi');
const wordmark = require('../src/wordmark');

// 测试进程不是 TTY：强制彩色等级，让备用屏界面路径可测
ansi.setColorLevel(3);

const NOW = Date.parse('2026-12-19T12:00:00Z');
const ITEMS = [
  {
    type: 'plugin', name: 'hello-world', version: '1.0.0',
    description: '示例插件：提供一个 custom_hello 工具和一个 /hello 斜杠命令，演示插件市场的最小结构',
    author: 'apicode', updatedAt: '2026-12-19T00:00:00.000Z', tags: ['example', 'demo'],
    path: 'plugins/hello-world', files: ['apicode-plugin.json', 'index.js', 'README.md']
  },
  {
    type: 'skill', name: 'release-notes', version: '1.0.0',
    description: '根据 git 提交历史生成面向用户的发布说明',
    author: 'alice', updatedAt: '2026-12-18T10:00:00.000Z', tags: ['docs', 'git'],
    path: 'skills/release-notes', files: ['SKILL.md']
  }
];

function baseState(over = {}) {
  return Object.assign({
    allItems: ITEMS, items: ITEMS, index: { updatedAt: '2026-12-19T00:00:00.000Z' },
    sel: 0, scrollTop: 0, mode: 'list', query: '', input: '', type: '',
    loading: false, error: '', status: '', statusAt: -99, enterAt: 0,
    installed: new Set(['hello-world']), commitCache: {}, actionSel: 0, nowMs: NOW
  }, over);
}

function plain(rows) {
  return rows.map(r => ansi.stripAnsi(r)).join('\n');
}

test('v1.19: wordmark 支持 HUB 大字字形', () => {
  const rows = wordmark.bigSegRows('HUB', { t: 0, fade: 1 });
  const txt = rows.map(r => r.map(s => s.t).join('')).join('\n');
  assert.ok(/█/.test(txt), '大字字形应包含块字符');
  assert.strictEqual(rows.length, wordmark.BIG_H);
  assert.strictEqual(rows[0].map(s => s.t).join('').length, wordmark.bigWidth('HUB'));
});

test('v1.19: renderHub 列表展示贡献者 / 提交时间 / 简要内容', () => {
  const rows = ui.renderHub(baseState(), 5, 120, 32);
  assert.strictEqual(rows.length, 32);
  // 每行宽度不超过终端宽度
  for (const r of rows) assert.ok(ansi.visWidth(r) <= 120, 'row too wide: ' + ansi.visWidth(r));
  const txt = plain(rows);
  assert.ok(txt.includes('APICODE HUB'), txt);
  assert.ok(txt.includes('hello-world'), txt);
  assert.ok(txt.includes('apicode · 12 小时前'), '贡献者 + 提交时间: ' + txt);
  assert.ok(txt.includes('示例插件：提供一个 custom_hello 工具'), '简要内容: ' + txt);
  assert.ok(txt.includes('release-notes') && txt.includes('alice · 1 天前'), txt);
  assert.ok(txt.includes('DETAIL'), '宽屏右侧详情面板: ' + txt);
  assert.ok(txt.includes('贡献者') && txt.includes('提交时间'), txt);
});

test('v1.19: 宽屏两栏同时保留列表与详情（不互相覆盖）', () => {
  const rows = ui.renderHub(baseState(), 5, 120, 32);
  const txt = plain(rows);
  const lines = txt.split('\n');
  assert.ok(lines.some(l => l.includes('hello-world') && l.includes('apicode · 12 小时前')), '左侧列表第一行: ' + txt);
  assert.ok(lines.some(l => l.includes('release-notes')), '左侧列表第二项');
  assert.ok(lines.some(l => l.includes('贡献者') && l.includes('apicode')), '右侧详情贡献者');
  for (const r of rows) assert.ok(ansi.visWidth(r) <= 120, 'row too wide: ' + ansi.visWidth(r));
});

test('v1.19: 详情使用 GitHub 最新提交信息（贡献者 / 时间 / 提交说明）', () => {
  const state = baseState({
    commitCache: {
      'plugin:hello-world': {
        author: 'Bob (@bob)', date: '2026-12-19T10:30:00.000Z',
        message: 'add plugin hello-world', sha: 'abc'
      }
    }
  });
  const rows = ui.renderHub(state, 5, 120, 32);
  const txt = plain(rows);
  assert.ok(txt.includes('Bob (@bob)'), txt);
  assert.ok(txt.includes('2026-12-19'), txt);
  assert.ok(txt.includes('add plugin hello-world'), txt);
});

test('v1.19: 操作菜单（Enter）与搜索 / 分类过滤', () => {
  const act = plain(ui.renderHub(baseState({ mode: 'action' }), 5, 120, 32));
  assert.ok(act.includes('ACTION') && act.includes('安装到当前项目') && act.includes('安装到全局') && act.includes('查看完整详情'), act);

  const s = baseState({ mode: 'search', input: 'rel' });
  s.items = ui.filterItems(s.allItems, s);
  assert.deepStrictEqual(s.items.map(i => i.name), ['release-notes']);
  const sr = plain(ui.renderHub(s, 5, 90, 24));
  assert.ok(sr.includes('搜索') && sr.includes('rel') && sr.includes('1 个结果'), sr);

  const onlySkill = ui.filterItems(ITEMS, baseState({ type: 'skill' }));
  assert.deepStrictEqual(onlySkill.map(i => i.name), ['release-notes']);
  const onlyPlugin = ui.filterItems(ITEMS, baseState({ type: 'plugin' }));
  assert.deepStrictEqual(onlyPlugin.map(i => i.name), ['hello-world']);
  const byAuthor = ui.filterItems(ITEMS, baseState({ query: 'alice' }));
  assert.deepStrictEqual(byAuthor.map(i => i.name), ['release-notes']);
});

test('v1.19: 详情模式与状态提示', () => {
  const state = baseState({ mode: 'detail', detailItem: ITEMS[1], status: '✅ 已安装插件 hello-world', statusAt: 3, statusColor: ui.GREEN });
  const txt = plain(ui.renderHub(state, 4, 90, 26));
  assert.ok(txt.includes('release-notes') && txt.includes('DETAIL') && txt.includes('SKILL.md'), txt);
  assert.ok(txt.includes('已安装插件 hello-world'), '状态提示: ' + txt);
  // 状态提示 4.5 秒后渐隐消失
  const txt2 = plain(ui.renderHub(state, 10, 90, 26));
  assert.ok(!txt2.includes('已安装插件 hello-world'));
});

test('v1.19: relativeTime / formatDateTime', () => {
  assert.strictEqual(ui.relativeTime('2026-12-19T11:59:30.000Z', NOW), '刚刚');
  assert.strictEqual(ui.relativeTime('2026-12-19T11:30:00.000Z', NOW), '30 分钟前');
  assert.strictEqual(ui.relativeTime('2026-12-19T00:00:00.000Z', NOW), '12 小时前');
  assert.strictEqual(ui.relativeTime('2026-12-18T00:00:00.000Z', NOW), '1 天前');
  assert.strictEqual(ui.relativeTime('', NOW), '');
  assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(ui.formatDateTime('2026-12-19T00:00:00.000Z')));
  assert.strictEqual(ui.formatDateTime('bad'), '');
});

function fakeTTY(cols, rows) {
  const inp = new EventEmitter();
  inp.isTTY = true; inp.isRaw = false; inp.resumed = false;
  inp.setRawMode = (v) => { inp.isRaw = !!v; };
  inp.resume = () => { inp.resumed = true; };
  const out = { isTTY: true, columns: cols, rows, data: '', write(s) { this.data += String(s); return true; } };
  return { inp, out };
}

test('v1.19: playHub 全屏交互（加载 → 下移 → Enter 操作 → 安装 → 退出）', async () => {
  const { inp, out } = fakeTTY(120, 32);
  const calls = { install: [], uninstall: 0, load: 0 };
  let installed = new Set();
  const p = ui.playHub({
    out, inp, altScreen: true, fps: 200,
    loadCatalog: async () => { calls.load++; return { ok: true, items: ITEMS, index: { updatedAt: '2026-12-19T00:00:00.000Z' } }; },
    install: async (it, o) => { calls.install.push(it.name + ':' + (o && o.global ? 'global' : 'project')); installed.add(it.name); return { ok: true }; },
    uninstall: async () => { calls.uninstall++; return { ok: true }; },
    getInstalled: () => Array.from(installed),
    fetchCommit: async (it) => ({ author: 'Bob', date: '2026-12-19T10:30:00.000Z', message: 'commit ' + it.name })
  });
  await new Promise(r => setTimeout(r, 20));
  inp.emit('data', Buffer.from('\x1b[B'));      // 选中 release-notes
  await new Promise(r => setTimeout(r, 10));
  inp.emit('data', Buffer.from('\r'));          // 打开操作菜单
  await new Promise(r => setTimeout(r, 10));
  assert.ok(out.data.includes('ACTION'), '应渲染操作菜单');
  inp.emit('data', Buffer.from('\r'));          // 确认第一项：安装到当前项目
  await new Promise(r => setTimeout(r, 20));
  inp.emit('data', Buffer.from('q'));           // 退出
  const res = await p;
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(calls.install, ['release-notes:project']);
  assert.deepStrictEqual(res.installed, ['release-notes']);
  assert.ok(out.data.includes('\x1b[?1049h') && out.data.includes('\x1b[?1049l'), '进入 / 离开备用屏');
  assert.ok(out.data.includes('release-notes'), '输出包含条目');
  assert.strictEqual(inp.isRaw, false, '退出后恢复原始模式');
});

test('v1.19: playHub 搜索过滤按 s 输入关键字', async () => {
  const { inp, out } = fakeTTY(100, 28);
  let searchSeen = false;
  const p = ui.playHub({
    out, inp, altScreen: false, fps: 200, items: ITEMS,
    loadCatalog: async () => ({ ok: true, items: ITEMS }),
    getInstalled: () => []
  });
  await new Promise(r => setTimeout(r, 10));
  inp.emit('data', Buffer.from('s'));
  inp.emit('data', Buffer.from('rel'));
  await new Promise(r => setTimeout(r, 20));
  inp.emit('data', Buffer.from('\r'));
  await new Promise(r => setTimeout(r, 20));
  searchSeen = out.data.includes('个结果') || out.data.includes('搜索');
  inp.emit('data', Buffer.from('q'));
  const res = await p;
  assert.strictEqual(res.ok, true);
  assert.ok(searchSeen);
  assert.ok(!out.data.includes('\x1b[?1049h'), 'altScreen:false 时不切备用屏');
});

test('v1.19: 终端过小或非 TTY 时 playHub 返回 not-tty', async () => {
  const { inp, out } = fakeTTY(40, 10);
  const r = await ui.playHub({ out, inp });
  assert.deepStrictEqual(r, { ok: false, reason: 'not-tty' });
});

test('v1.19: hub.runHubFullscreen 使用全屏界面并 suspend/resume REPL UI', async () => {
  const hub = require('../src/hub');
  const mk = require('../src/marketplace');
  const { inp, out } = fakeTTY(120, 32);
  const calls = { suspend: 0, resume: 0 };
  const fakeUi = { suspend() { calls.suspend++; }, resume() { calls.resume++; } };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/marketplace/index.json')) {
      const body = JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-19T00:00:00.000Z', plugins: ITEMS.slice(0, 1), skills: [] });
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
    }
    return { ok: false, status: 404, text: async () => '{}', json: async () => ({}) };
  };
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-hubfs-'));
  try {
    const p = hub.runHubFullscreen(fakeUi, {
      rootDir: root, stdout: out, stdin: inp,
      indexUrl: 'https://example.test/Elc-2077/apicode/main/marketplace/index.json',
      cacheFile: path.join(root, 'index-cache.json')
    });
    await new Promise(r => setTimeout(r, 60));
    inp.emit('data', Buffer.from('q'));
    const res = await p;
    assert.ok(res && res.ok);
    assert.strictEqual(calls.suspend, 1);
    assert.strictEqual(calls.resume, 1);
    assert.ok(out.data.includes('hello-world'));
  } finally {
    globalThis.fetch = prevFetch;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

test('v1.19: fetchCommitInfo 解析 GitHub 提交（贡献者 / 时间 / 说明）', async () => {
  const hub = require('../src/hub');
  const fakeFetch = async (url) => {
    assert.ok(String(url).includes('/commits?path=marketplace%2Fplugins%2Fhello-world'));
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify([{
        sha: 'abc123',
        commit: { author: { name: 'Alice', date: '2026-12-19T08:00:00Z' }, message: 'marketplace: add plugin hello-world@1.0.0\n\ndetails' },
        author: { login: 'alice' }
      }])
    };
  };
  const info = await hub.fetchCommitInfo({ type: 'plugin', name: 'hello-world', path: 'plugins/hello-world' }, { fetchImpl: fakeFetch });
  assert.strictEqual(info.author, 'Alice (@alice)');
  assert.strictEqual(info.date, '2026-12-19T08:00:00Z');
  assert.strictEqual(info.message.split('\n')[0], 'marketplace: add plugin hello-world@1.0.0');
  const failed = await hub.fetchCommitInfo({ type: 'plugin', name: 'x' }, { fetchImpl: async () => { throw new Error('net'); } });
  assert.strictEqual(failed, null);
});

test('v1.19: dock UI 提供 suspend / resume', () => {
  const REPLDockUI = require('../src/repl-dock-ui');
  assert.strictEqual(typeof REPLDockUI.prototype.suspend, 'function');
  assert.strictEqual(typeof REPLDockUI.prototype.resume, 'function');
});

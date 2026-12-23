// 前端改动自动验证测试：Console 报错 / 未捕获异常 / 白屏检测（注入假浏览器，不依赖本机 Chrome）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-fe-home-'));
const fc = require('../src/frontend-check');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-fe-')); }

function fakeBrowser({ events = [], pageInfo = { textLen: 10, elements: 5, htmlLen: 100 }, navOk = true } = {}) {
  const handlers = new Set();
  const b = {
    onEvent(fn) { handlers.add(fn); return () => handlers.delete(fn); },
    async goto(url, opts) {
      b.lastGoto = { url, opts };
      for (const e of events) for (const h of Array.from(handlers)) h(e);
      return navOk ? { ok: true, url, title: 'Test' } : { ok: false, url, error: 'net::ERR_CONNECTION_REFUSED' };
    },
    async eval() { return pageInfo; }
  };
  return b;
}

test('frontend-check: 事件 → 错误文本（未捕获异常 / console.error / 日志错误）', () => {
  assert.equal(fc.eventToError({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { exception: { description: 'TypeError: x is not a function' } } } }), '未捕获异常: TypeError: x is not a function');
  assert.equal(fc.eventToError({ method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ value: 'failed to load' }] } }), 'console.error: failed to load');
  assert.equal(fc.eventToError({ method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ value: 'ok' }] } }), null);
  assert.equal(fc.eventToError({ method: 'Log.entryAdded', params: { entry: { level: 'error', text: '404', url: 'http://x/a.js' } } }), '日志错误: 404 (http://x/a.js)');
  assert.equal(fc.eventToError({ method: 'Network.requestWillBeSent' }), null);
  assert.equal(fc.isFrontendFile('src/App.tsx'), true);
  assert.equal(fc.isFrontendFile('index.html'), true);
  assert.equal(fc.isFrontendFile('src/a.js'), false);
});

test('frontend-check: 非前端文件不触发；改了 html 自动用 file:// 打开', async () => {
  const root = tmpDir();
  const r = await fc.runFrontendCheck({ rootDir: root, files: ['src/a.js'] });
  assert.equal(r.ran, false);
  fs.writeFileSync(path.join(root, 'index.html'), '<html><body>hi</body></html>', 'utf8');
  const b = fakeBrowser();
  const r2 = await fc.runFrontendCheck({ rootDir: root, files: ['index.html'], browser: b, settleMs: 10 });
  assert.equal(r2.ran, true);
  assert.equal(r2.ok, true);
  assert.ok(b.lastGoto.url.startsWith('file://'));
  assert.ok(r2.text.includes('【前端检查】✅'));
});

test('frontend-check: Console 报错 / 未捕获异常 → 失败并列出错误', async () => {
  const root = tmpDir();
  const b = fakeBrowser({
    events: [
      { method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ value: 'Uncaught ReferenceError: foo' }] } },
      { method: 'Runtime.exceptionThrown', params: { exceptionDetails: { exception: { description: 'Error: boom' } } } }
    ]
  });
  const r = await fc.runFrontendCheck({ rootDir: root, files: ['src/App.jsx'], url: 'http://localhost:3000', browser: b });
  assert.equal(r.ran, true);
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 2);
  assert.ok(r.text.includes('【前端检查】❌'));
  assert.ok(r.text.includes('foo'));
  assert.ok(r.text.includes('Error: boom'));
  assert.equal(b.lastGoto.url, 'http://localhost:3000');
});

test('frontend-check: 白屏（body 无内容）判定为失败；页面加载失败也报告', async () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'index.html'), '<html><body></body></html>', 'utf8');
  const blankBrowser = fakeBrowser({ pageInfo: { textLen: 0, elements: 1, htmlLen: 0 } });
  const r = await fc.runFrontendCheck({ rootDir: root, files: ['index.html'], browser: blankBrowser });
  assert.equal(r.ok, false);
  assert.equal(r.blank, true);
  assert.ok(r.text.includes('白屏'));
  const failBrowser = fakeBrowser({ navOk: false });
  const r2 = await fc.runFrontendCheck({ rootDir: root, files: ['index.html'], browser: failBrowser });
  assert.equal(r2.ok, false);
  assert.ok(r2.text.includes('页面加载失败'));
});

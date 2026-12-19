/**
 * 浏览器自动化（Chrome DevTools Protocol，零额外依赖）：
 * 启动本机 Chrome / Edge / Chromium 无头实例，通过 WebSocket 直接与 CDP 通信。
 * 提供 navigate / snapshot（页面结构与可交互元素编号）/ click / type / screenshot / eval，
 * 以及多标签页管理（newTab / listTabs / switchTab / closeTab）、网络日志与请求拦截（enableNetwork /
 * requests / setRoutes）、按文本定位点击（clickByText）与滚动（scroll）。
 *
 * 由 tools-extra 中的 browser_* 工具调用；也可单独 require 使用。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

function findBrowser() {
  const envPath = process.env.APICODE_BROWSER_PATH || process.env.CHROME_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Chromium', 'Application', 'chrome.exe'),
      local && path.join(local, 'Chromium', 'Application', 'chrome.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
    );
  } else {
    for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']) {
      try {
        const r = spawnSync('which', [bin], { encoding: 'utf-8', timeout: 3000 });
        if (r.status === 0 && String(r.stdout || '').trim()) candidates.push(String(r.stdout).trim().split(/\r?\n/)[0]);
      } catch (e) { /* ignore */ }
    }
  }
  for (const c of candidates) { if (c && fs.existsSync(c)) return c; }
  return null;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

class BrowserSession {
  constructor(opts = {}) {
    this.opts = opts;
    this.proc = null;
    this.port = 0;
    this.pageWsUrl = null;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.userDataDir = null;
    this.lastSnapshot = null;
    this.headless = opts.headless !== false;
    // 多标签页 / 网络监控 / 请求拦截
    this.currentTabId = null;
    this.network = { enabled: false, requests: new Map(), order: [] };
    this.routes = [];
    this.intercepting = false;
    this._eventHandlers = new Set();
  }

  async launch() {
    if (this.ws) return this;
    const exe = this.opts.executablePath || findBrowser();
    if (!exe) throw new Error('未找到 Chrome / Edge / Chromium，请安装浏览器或设置环境变量 APICODE_BROWSER_PATH');
    this.userDataDir = this.opts.userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-browser-'));
    const args = [
      this.headless ? '--headless=new' : '--start-maximized',
      '--remote-debugging-port=0',
      `--user-data-dir=${this.userDataDir}`,
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--disable-sync', '--disable-extensions', '--mute-audio',
      '--window-size=' + (this.opts.width || 1280) + ',' + (this.opts.height || 800),
      'about:blank'
    ];
    this.proc = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('启动浏览器超时（15 秒内未监听调试端口）')), 15000);
      const onData = (d) => {
        buf += String(d);
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      };
      this.proc.stderr.on('data', onData);
      this.proc.stdout.on('data', onData);
      this.proc.on('error', (e) => { clearTimeout(timer); reject(new Error('无法启动浏览器: ' + e.message)); });
      this.proc.on('exit', (code) => { clearTimeout(timer); reject(new Error('浏览器进程提前退出（code=' + code + '）')); });
    });
    const pm = /ws:\/\/[^:]+:(\d+)\//.exec(wsUrl);
    if (!pm) throw new Error('无法解析调试端口: ' + wsUrl);
    this.port = Number(pm[1]);

    // 新建页面 target
    let pageInfo = null;
    for (let i = 0; i < 20 && !pageInfo; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/json/new?about:blank`, { method: 'PUT' });
        if (res.ok) pageInfo = await res.json();
      } catch (e) { /* retry */ }
      if (!pageInfo) await sleep(150);
    }
    if (!pageInfo) throw new Error('无法创建浏览器页面');
    this.pageWsUrl = pageInfo.webSocketDebuggerUrl;
    this.currentTabId = pageInfo.id || null;
    await this._connect();
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    return this;
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.pageWsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('连接浏览器调试通道超时')), 10000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
      ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('浏览器调试通道错误: ' + (e && e.message || 'unknown'))); });
      ws.addEventListener('message', (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result);
        } else if (msg.method) {
          try { this._handleEvent(msg); } catch (e) { /* 事件处理失败不影响主流程 */ }
        }
      });
      ws.addEventListener('close', () => {
        for (const { reject: rej } of this.pending.values()) rej(new Error('浏览器连接已关闭'));
        this.pending.clear();
      });
    });
  }

  /** 处理 CDP 事件：网络日志、请求拦截（Fetch.requestPaused）、自定义监听 */
  _handleEvent(msg) {
    const p = msg.params || {};
    if (msg.method === 'Network.requestWillBeSent') {
      if (this.network.enabled) {
        const id = p.requestId;
        if (!this.network.requests.has(id)) this.network.order.push(id);
        this.network.requests.set(id, { id, url: p.request && p.request.url, method: p.request && p.request.method, type: p.type || '', status: null, mimeType: '', startedAt: Date.now(), failed: false });
        if (this.network.order.length > 500) { const old = this.network.order.shift(); this.network.requests.delete(old); }
      }
    } else if (msg.method === 'Network.responseReceived') {
      const rec = this.network.requests.get(p.requestId);
      if (rec && p.response) { rec.status = p.response.status; rec.mimeType = p.response.mimeType || ''; }
    } else if (msg.method === 'Network.loadingFailed') {
      const rec = this.network.requests.get(p.requestId);
      if (rec) { rec.failed = true; rec.errorText = p.errorText || ''; }
    } else if (msg.method === 'Fetch.requestPaused') {
      this._handlePaused(p);
    }
    for (const h of this._eventHandlers) { try { h(msg); } catch (e) { /* ignore */ } }
  }

  _findRoute(url) {
    for (const r of this.routes) {
      if (!r || !r.urlPattern) continue;
      if (r.regex) {
        try { if (new RegExp(r.urlPattern, r.flags || '').test(url)) return r; } catch (e) { /* ignore */ }
      } else if (String(url || '').includes(r.urlPattern)) return r;
    }
    return null;
  }

  _handlePaused(p) {
    const url = (p.request && p.request.url) || '';
    const route = this._findRoute(url);
    const send = (method, params) => this.send(method, params).catch(() => {});
    if (route && route.action === 'block') {
      send('Fetch.failRequest', { requestId: p.requestId, errorReason: route.errorReason || 'BlockedByClient' });
      this._interceptLog = this._interceptLog || [];
      this._interceptLog.push({ url, action: 'blocked' });
      return;
    }
    if (route && route.action === 'mock') {
      const body = Buffer.from(String(route.body == null ? '' : route.body), 'utf8').toString('base64');
      const headers = [{ name: 'Content-Type', value: route.contentType || 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }];
      if (route.headers && typeof route.headers === 'object') for (const [k, v] of Object.entries(route.headers)) headers.push({ name: k, value: String(v) });
      send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: Number(route.status) || 200, responseHeaders: headers, body });
      this._interceptLog = this._interceptLog || [];
      this._interceptLog.push({ url, action: 'mocked' });
      return;
    }
    send('Fetch.continueRequest', { requestId: p.requestId });
  }

  onEvent(fn) { if (typeof fn === 'function') this._eventHandlers.add(fn); return () => this._eventHandlers.delete(fn); }

  async enableNetwork() {
    if (!this.network.enabled) { await this.send('Network.enable'); this.network.enabled = true; }
    return { ok: true };
  }

  async disableNetwork() { if (this.network.enabled) { try { await this.send('Network.disable'); } catch (e) { /* ignore */ } this.network.enabled = false; } return { ok: true }; }

  /** 列出捕获的网络请求（可按 url 子串 / 类型 / 状态码过滤） */
  listRequests(opts = {}) {
    const filter = String(opts.filter || '').toLowerCase();
    let list = this.network.order.map(id => this.network.requests.get(id)).filter(Boolean);
    if (filter) list = list.filter(r => String(r.url || '').toLowerCase().includes(filter));
    if (opts.type) list = list.filter(r => String(r.type || '').toLowerCase() === String(opts.type).toLowerCase());
    if (opts.status) list = list.filter(r => r.status === Number(opts.status));
    const limit = Math.max(1, Math.min(500, Number(opts.limit) || 100));
    return list.slice(-limit);
  }

  clearRequests() { this.network.requests.clear(); this.network.order = []; return { ok: true }; }

  /** 等待匹配的响应（url 子串或正则）；超时返回 null */
  waitForResponse(pattern, timeoutMs = 15000) {
    const test = (url) => {
      const u = String(url || '');
      if (pattern instanceof RegExp) return pattern.test(u);
      return u.includes(String(pattern));
    };
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; clearTimeout(timer); off(); resolve(v); };
      const timer = setTimeout(() => finish(null), timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      const off = this.onEvent((msg) => {
        if (msg.method === 'Network.responseReceived' && msg.params && msg.params.response && test(msg.params.response.url)) {
          const p = msg.params;
          finish({ requestId: p.requestId, url: p.response.url, status: p.response.status, mimeType: p.response.mimeType });
        }
      });
    });
  }

  /**
   * 设置请求拦截规则：rules = [{ urlPattern, regex?, action:'block'|'mock'|'continue', status?, body?, contentType?, headers?, errorReason? }]
   * 启用后会开启 CDP Fetch 拦截；action='continue' 的请求照常放行。
   */
  async setRoutes(rules) {
    this.routes = Array.isArray(rules) ? rules.filter(r => r && r.urlPattern).map(r => Object.assign({}, r, { action: r.action || 'continue' })) : [];
    if (this.routes.length && !this.intercepting) {
      await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      this.intercepting = true;
    } else if (!this.routes.length && this.intercepting) {
      await this.send('Fetch.disable');
      this.intercepting = false;
    }
    return { ok: true, routes: this.routes.length };
  }

  async clearRoutes() { return this.setRoutes([]); }

  async _listTargets() {
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/json/list`);
      if (!res.ok) return [];
      const list = await res.json();
      return (Array.isArray(list) ? list : []).filter(t => t && t.type === 'page');
    } catch (e) { return []; }
  }

  async listTabs() {
    const list = await this._listTargets();
    return list.map(t => ({ id: t.id, url: t.url, title: t.title, current: t.id === this.currentTabId }));
  }

  async _switchToTarget(wsUrl, id) {
    try { if (this.ws) this.ws.close(); } catch (e) { /* ignore */ }
    for (const { reject } of this.pending.values()) { try { reject(new Error('已切换标签页')); } catch (e) { /* ignore */ } }
    this.pending.clear();
    this.ws = null;
    this.pageWsUrl = wsUrl;
    this.currentTabId = id || null;
    await this._connect();
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    if (this.network.enabled) await this.send('Network.enable');
    if (this.intercepting) await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  }

  /** 新建标签页并切换过去；url 缺省为 about:blank */
  async newTab(url) {
    let target = String(url || 'about:blank').trim();
    if (target && target !== 'about:blank' && !/^[a-z][a-z0-9+.-]*:/i.test(target)) target = 'https://' + target;
    const res = await fetch(`http://127.0.0.1:${this.port}/json/new?${encodeURIComponent(target)}`, { method: 'PUT' });
    if (!res.ok) throw new Error('新建标签页失败：HTTP ' + res.status);
    const info = await res.json();
    await this._switchToTarget(info.webSocketDebuggerUrl, info.id);
    return { ok: true, id: info.id, url: target };
  }

  /** 切换标签页：id 或列表下标 */
  async switchTab(idOrIndex) {
    const list = await this._listTargets();
    let t = list.find(x => x.id === idOrIndex);
    if (!t && /^\d+$/.test(String(idOrIndex))) t = list[Number(idOrIndex)];
    if (!t) throw new Error(`未找到标签页：${idOrIndex}（共 ${list.length} 个）`);
    if (t.id !== this.currentTabId) await this._switchToTarget(t.webSocketDebuggerUrl, t.id);
    return { ok: true, id: t.id, url: t.url, title: t.title };
  }

  /** 关闭标签页（缺省关闭当前；若关的是当前页则切到剩余的第一个） */
  async closeTab(id) {
    const list = await this._listTargets();
    const target = id ? list.find(x => x.id === id) : list.find(x => x.id === this.currentTabId);
    if (!target) throw new Error('没有可关闭的标签页');
    const wasCurrent = target.id === this.currentTabId;
    try { await fetch(`http://127.0.0.1:${this.port}/json/close/${target.id}`); } catch (e) { /* ignore */ }
    if (wasCurrent) {
      const rest = (await this._listTargets()).filter(x => x.id !== target.id);
      if (rest.length) await this._switchToTarget(rest[0].webSocketDebuggerUrl, rest[0].id);
    }
    return { ok: true, closed: target.id };
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('浏览器未启动或已关闭'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }, this.opts.timeoutMs || 30000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async goto(url, opts = {}) {
    let target = String(url || '').trim();
    if (!target) throw new Error('缺少 url');
    if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) target = 'https://' + target;
    const timeout = opts.timeoutMs || this.opts.navTimeoutMs || 30000;
    await this.send('Page.navigate', { url: target });
    // 等待 document.readyState === 'complete' 且正文有内容
    const start = Date.now();
    while (Date.now() - start < timeout) {
      await sleep(150);
      try {
        const r = await this.eval('document.readyState');
        if (r === 'complete') {
          await sleep(opts.settleMs != null ? opts.settleMs : 250);
          return { ok: true, url: await this.eval('location.href'), title: await this.eval('document.title') };
        }
      } catch (e) { /* 页面切换中 */ }
    }
    return { ok: false, url: target, error: `页面加载超时（${timeout}ms）` };
  }

  async eval(expression, opts = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression: String(expression),
      returnByValue: opts.byValue !== false,
      awaitPromise: opts.awaitPromise !== false,
      userGesture: true
    });
    if (r && r.exceptionDetails) {
      const desc = r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text || 'evaluate 失败';
      throw new Error(desc);
    }
    return r && r.result ? r.result.value : undefined;
  }

  /** 生成页面快照：标题、URL、可见文本、带编号的可交互元素 */
  async snapshot(opts = {}) {
    const maxText = opts.maxText || 6000;
    const js = `(() => {
      const maxText = ${Number(maxText)};
      const vis = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
      };
      const sel = 'a,button,input,textarea,select,[role=button],[role=link],[role=textbox],[role=checkbox],[onclick],[contenteditable=true]';
      const els = Array.from(document.querySelectorAll(sel)).filter(vis).slice(0, 150);
      els.forEach((el, i) => el.setAttribute('data-apicode-idx', String(i)));
      const items = els.map((el, i) => {
        const tag = el.tagName.toLowerCase();
        const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || el.value || el.getAttribute('alt') || '').trim().replace(/\\s+/g, ' ').slice(0, 100);
        const href = tag === 'a' && el.href ? ' -> ' + el.href : '';
        const type = el.getAttribute('type') ? '[' + el.getAttribute('type') + ']' : '';
        return '[' + i + '] ' + tag + type + (el.name ? ' name=' + el.name : '') + (el.id ? ' #' + el.id : '') + (label ? ' "' + label + '"' : '') + href;
      });
      const bodyText = (document.body && document.body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
      return { url: location.href, title: document.title, text: bodyText.slice(0, maxText), truncated: bodyText.length > maxText, items, scrollY: window.scrollY, scrollHeight: document.documentElement.scrollHeight, viewport: { w: innerWidth, h: innerHeight } };
    })()`;
    const snap = await this.eval(js);
    this.lastSnapshot = snap;
    return snap;
  }

  async _elementCenter(selector) {
    const rect = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'center', inline:'center'}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
    return rect;
  }

  async _mouseClick(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  /**
   * 点击元素。target 可为：快照编号（数字）、CSS 选择器、或 {x,y} 坐标。
   */
  async click(target) {
    let sel = null;
    if (typeof target === 'number' || /^\d+$/.test(String(target))) sel = `[data-apicode-idx="${Number(target)}"]`;
    else if (typeof target === 'string' && target.trim()) sel = target.trim();
    if (sel) {
      const rect = await this._elementCenter(sel);
      if (!rect) throw new Error(`未找到元素: ${sel}（请先 browser_snapshot 获取最新编号）`);
      await this._mouseClick(rect.x, rect.y);
      await sleep(150);
      return { ok: true, clicked: sel };
    }
    if (target && typeof target === 'object' && Number.isFinite(target.x) && Number.isFinite(target.y)) {
      await this._mouseClick(target.x, target.y);
      await sleep(150);
      return { ok: true, clicked: { x: target.x, y: target.y } };
    }
    throw new Error('click 需要元素编号、CSS 选择器或 {x,y} 坐标');
  }

  /** 在指定元素（或当前焦点）输入文本；clear=true 先清空 */
  async type(text, opts = {}) {
    if (opts.selector || opts.index != null) {
      const sel = opts.index != null ? `[data-apicode-idx="${Number(opts.index)}"]` : opts.selector;
      const ok = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.scrollIntoView({block:'center'}); el.focus(); ${opts.clear ? 'if (el.select) el.select(); else if (el.value !== undefined) el.value = "";' : ''} return true; })()`);
      if (!ok) throw new Error(`未找到输入元素: ${sel}`);
    }
    await this.send('Input.insertText', { text: String(text == null ? '' : text) });
    if (opts.submit) {
      await this.press('Enter');
    }
    await sleep(100);
    return { ok: true };
  }

  /** 按键：Enter / Tab / Escape / Backspace / ArrowDown / Control+A 等 */
  async press(key, modifiers) {
    const keyMap = {
      Enter: { code: 'Enter', keyCode: 13 }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
      Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 },
      ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
      ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
      Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 }, PageDown: { code: 'PageDown', keyCode: 34 }, PageUp: { code: 'PageUp', keyCode: 33 }
    };
    let mods = 0;
    if (Array.isArray(modifiers)) { for (const m of modifiers) mods |= ({ Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 })[m] || 0; }
    if (keyMap[key]) {
      const k = keyMap[key];
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: mods });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: mods });
    } else {
      const ch = String(key);
      if (mods && ch.length === 1) {
        const up = ch.toUpperCase();
        const kc = up.charCodeAt(0);
        await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: up, code: 'Key' + up, windowsVirtualKeyCode: kc, modifiers: mods });
        await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: up, code: 'Key' + up, windowsVirtualKeyCode: kc, modifiers: mods });
      } else {
        await this.send('Input.insertText', { text: ch });
      }
    }
    await sleep(80);
  }

  async screenshot(filePath, opts = {}) {
    const params = { format: 'png' };
    if (opts.fullPage) {
      const m = await this.send('Page.getLayoutMetrics');
      const size = m.cssContentSize || m.contentSize;
      if (size) params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
      params.captureBeyondViewport = true;
    }
    const r = await this.send('Page.captureScreenshot', params);
    const out = path.resolve(filePath || path.join(os.tmpdir(), `apicode-shot-${Date.now()}.png`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
    return out;
  }

  /** 按可见文本（或 aria-label / placeholder / title）查找并点击元素；opts.exact 要求完全相等 */
  async clickByText(text, opts = {}) {
    const want = String(text == null ? '' : text).trim();
    if (!want) throw new Error('clickByText 需要文本');
    const found = await this.eval(`(() => {
      const want = ${JSON.stringify(want)}.toLowerCase();
      const exact = ${opts.exact === true ? 'true' : 'false'};
      const vis = (el) => { if (!el || !el.getBoundingClientRect) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
      const sel = 'a,button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[onclick],[contenteditable=true],label,summary';
      const cands = Array.from(document.querySelectorAll(sel)).filter(vis);
      const labelOf = (el) => ((el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || el.value || el.getAttribute('alt') || '') + '').trim().replace(/\s+/g, ' ');
      let hit = cands.find(el => { const l = labelOf(el).toLowerCase(); return exact ? l === want : l.includes(want); });
      if (!hit) { const any = Array.from(document.querySelectorAll('body *')).filter(vis).filter(el => { const l = labelOf(el).toLowerCase(); return l && (exact ? l === want : l.includes(want)); }); any.sort((a, b) => labelOf(a).length - labelOf(b).length); hit = any[0]; }
      if (!hit) return null;
      hit.scrollIntoView({ block: 'center', inline: 'center' });
      const r = hit.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: hit.tagName.toLowerCase(), label: labelOf(hit).slice(0, 100) };
    })()`);
    if (!found) throw new Error(`未找到文本为「${want}」的可点击元素`);
    await this._mouseClick(found.x, found.y);
    await sleep(150);
    return { ok: true, clicked: found };
  }

  /** 滚动页面：delta 正数向下、负数向上（像素）；缺省滚动一屏 */
  async scroll(delta) {
    const dy = Number.isFinite(Number(delta)) && Number(delta) !== 0 ? Number(delta) : null;
    const r = await this.eval(`(() => { const dy = ${dy == null ? 'Math.round(innerHeight * 0.8)' : dy}; window.scrollBy(0, dy); return { scrollY: Math.round(window.scrollY), scrollHeight: document.documentElement.scrollHeight, innerHeight }; })()`);
    await sleep(120);
    return r;
  }

  async close() {
    try { if (this.ws && this.ws.readyState === 1) this.ws.close(); } catch (e) { /* ignore */ }
    this.ws = null;
    try { if (this.proc && !this.proc.killed) this.proc.kill(); } catch (e) { /* ignore */ }
    this.proc = null;
    try { if (this.userDataDir) fs.rmSync(this.userDataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

let current = null;

async function getBrowser() {
  if (current && current.ws && current.ws.readyState === 1) return current;
  current = new BrowserSession();
  await current.launch();
  return current;
}

async function closeBrowser() {
  if (!current) return { ok: true, closed: false };
  const c = current;
  current = null;
  await c.close();
  return { ok: true, closed: true };
}

module.exports = { BrowserSession, findBrowser, getBrowser, closeBrowser };

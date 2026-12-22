/**
 * 浏览器 / 电脑控制类扩展工具（从 tools-extra.js 拆出）。
 * 默认 core 工具档不暴露；需要时在 config.json 设置 enabledTools: ["browser"] / ["computer"] 或 toolProfile: "full"。
 */

const browser = require('./browser');
const computer = require('./computer');

async function runBrowserComputerTool(name, args) {
  switch (name) {
    case 'browser_open': {
      try {
        const b = await browser.getBrowser();
        const r = await b.goto(args.url, { settleMs: args.wait_ms });
        return r.ok ? `✅ 已打开：${r.title || '(无标题)'} — ${r.url}` : `❌ ${r.error}`;
      } catch (e) { return `❌ 浏览器打开失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_snapshot': {
      try {
        const b = await browser.getBrowser();
        const snap = await b.snapshot({ maxText: args.max_text });
        const head = `URL: ${snap.url}
标题: ${snap.title}
视口: ${snap.viewport.w}x${snap.viewport.h} · 页面高度 ${snap.scrollHeight}\n\n可交互元素（用编号点击/输入）：\n${snap.items.length ? snap.items.join('\n') : '(无)'}\n\n正文：\n${snap.text || '(空)'}${snap.truncated ? '\n... [正文过长已截断]' : ''}`;
        return head;
      } catch (e) { return `❌ 获取页面快照失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_click': {
      try {
        const b = await browser.getBrowser();
        const target = args.index != null ? args.index : (args.selector != null ? args.selector : (args.x != null && args.y != null ? { x: Number(args.x), y: Number(args.y) } : null));
        if (target == null) return '❌ 需要 index、selector 或 x/y 之一。';
        const r = await b.click(target);
        return `✅ 已点击 ${typeof r.clicked === 'string' ? r.clicked : JSON.stringify(r.clicked)}`;
      } catch (e) { return `❌ 点击失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_type': {
      try {
        const b = await browser.getBrowser();
        await b.type(args.text, { index: args.index, selector: args.selector, clear: args.clear, submit: args.submit });
        return `✅ 已输入 ${String(args.text || '').length} 个字符${args.submit ? '并提交' : ''}`;
      } catch (e) { return `❌ 输入失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_screenshot': {
      try {
        const b = await browser.getBrowser();
        const out = await b.screenshot(args.path, { fullPage: args.full_page });
        return JSON.stringify({ type: 'image', path: out, note: '可用 read_image 查看该截图' });
      } catch (e) { return `❌ 截图失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_eval': {
      try {
        const b = await browser.getBrowser();
        const v = await b.eval(args.expression);
        return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
      } catch (e) { return `❌ 执行失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_close': {
      const r = await browser.closeBrowser();
      return r.closed ? '✅ 浏览器已关闭。' : '浏览器未在运行。';
    }
    case 'browser_click_text': {
      try {
        const b = await browser.getBrowser();
        const r = await b.clickByText(args.text, { exact: args.exact === true });
        return `✅ 已点击 <${r.clicked.tag}>「${r.clicked.label}」(${Math.round(r.clicked.x)}, ${Math.round(r.clicked.y)})`;
      } catch (e) { return `❌ 按文本点击失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_tabs': {
      try {
        const b = await browser.getBrowser();
        const action = String(args.action || 'list');
        if (action === 'new') { const r = await b.newTab(args.url); return `✅ 已新建并切换标签页：${r.id} ${r.url}`; }
        if (action === 'switch') { if (args.id == null) return '❌ switch 需要 id（标签页 id 或下标）'; const r = await b.switchTab(String(args.id)); return `✅ 已切换到：${r.title || '(无标题)'} — ${r.url}`; }
        if (action === 'close') { const r = await b.closeTab(args.id != null ? String(args.id) : undefined); return `✅ 已关闭标签页 ${r.closed}`; }
        if (action === 'list') { const tabs = await b.listTabs(); return tabs.length ? tabs.map((t, i) => `${t.current ? '▶' : ' '} [${i}] ${t.id} ${t.title || '(无标题)'} — ${t.url}`).join('\n') : '（没有标签页）'; }
        return `❌ 未知 action：${action}`;
      } catch (e) { return `❌ 标签页操作失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_network': {
      try {
        const b = await browser.getBrowser();
        const action = String(args.action || 'list');
        if (action === 'enable') { await b.enableNetwork(); return '✅ 已开始捕获网络请求（可用 browser_network action=list 查看）。'; }
        if (action === 'disable') { await b.disableNetwork(); return '✅ 已停止捕获网络请求。'; }
        if (action === 'clear') { b.clearRequests(); return '✅ 已清空网络请求记录。'; }
        if (action === 'clear_routes') { await b.clearRoutes(); return '✅ 已清除请求拦截规则。'; }
        if (action === 'route') {
          const r = await b.setRoutes(args.rules || []);
          return `✅ 已设置 ${r.routes} 条拦截规则（block / mock / continue）。`;
        }
        if (action === 'wait') {
          if (!args.pattern) return '❌ wait 需要 pattern（URL 子串或正则）';
          if (!b.network.enabled) await b.enableNetwork();
          const r = await b.waitForResponse(String(args.pattern), Number(args.timeout_ms) || 15000);
          return r ? `✅ 收到响应：${r.status} ${r.mimeType || ''} ${r.url}` : `⌛ 等待超时（${args.pattern} 未出现）`;
        }
        if (!b.network.enabled) await b.enableNetwork();
        const list = b.listRequests({ filter: args.filter, type: args.type, status: args.status, limit: args.limit });
        if (!list.length) return '（没有捕获到匹配的请求）';
        return list.map(r => `${r.failed ? '✗' : (r.status || '…')} ${r.method || ''} ${r.type || ''} ${r.url}${r.errorText ? ' — ' + r.errorText : ''}`).join('\n');
      } catch (e) { return `❌ 网络操作失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_scroll': {
      try {
        const b = await browser.getBrowser();
        const r = await b.scroll(args.delta);
        return `✅ 已滚动到 y=${r.scrollY} / ${r.scrollHeight}（视口高 ${r.innerHeight}）`;
      } catch (e) { return `❌ 滚动失败：${e && e.message ? e.message : e}`; }
    }
    case 'computer_screenshot': {
      const r = computer.screenshot(null, { x: args.x, y: args.y, width: args.width, height: args.height });
      if (!r.ok) return `❌ ${r.error}`;
      return JSON.stringify({ type: 'image', path: r.path, note: '可用 read_image 查看该截图' });
    }
    case 'computer_click': {
      const r = computer.mouse(args.action || 'click', { x: args.x, y: args.y, button: args.button, amount: args.amount });
      return r.ok ? `✅ 鼠标 ${r.action} (${r.x}, ${r.y})` : `❌ ${r.error}`;
    }
    case 'computer_type': {
      const r = computer.typeText(args.text);
      return r.ok ? `✅ 已输入 ${r.typed} 个字符` : `❌ ${r.error}`;
    }
    case 'computer_key': {
      const r = computer.pressKey(args.key);
      return r.ok ? `✅ 已按键 ${r.key}` : `❌ ${r.error}`;
    }
    default:
      return null;
  }
}

module.exports = { runBrowserComputerTool };

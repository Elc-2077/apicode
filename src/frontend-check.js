/**
 * 前端改动自动验证：改了前端文件（html / jsx / tsx / vue / svelte / css 等）后，
 * 用无头浏览器打开页面（config.frontendUrl，或本次改动 / 项目里的 index.html），
 * 扫一遍 Console 报错、未捕获异常与白屏（body 无内容），把结果附在编辑工具返回值末尾。
 * 配置：config.frontendCheck === false 可关闭；config.frontendUrl 指定要检查的地址；
 *       browser 可注入（测试 / 复用已有 BrowserSession）。
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const FRONTEND_EXTS = new Set(['.html', '.htm', '.jsx', '.tsx', '.vue', '.svelte', '.css', '.scss', '.less']);
const MAX_ERRORS = 15;

function isFrontendFile(file) {
  return FRONTEND_EXTS.has(path.extname(String(file || '')).toLowerCase());
}

function pickTarget({ rootDir, files, url }) {
  if (url) return { url: String(url), kind: 'url' };
  const list = (files || []).map(f => String(f || '').replace(/\\/g, '/'));
  const html = list.find(f => /\.html?$/i.test(f)) || (fs.existsSync(path.join(rootDir, 'index.html')) ? 'index.html' : '');
  if (!html) return null;
  const abs = path.resolve(rootDir, html);
  try { if (!fs.existsSync(abs)) return null; } catch (e) { return null; }
  return { url: pathToFileURL(abs).href, kind: 'file', file: abs };
}

function describeRemoteObject(o) {
  if (!o) return '';
  if (o.value !== undefined) return typeof o.value === 'string' ? o.value : JSON.stringify(o.value);
  return o.description || o.className || o.type || '';
}

/** 从 CDP 事件里提取错误文本（导出供测试直接验证） */
function eventToError(msg) {
  if (!msg || !msg.method) return null;
  const p = msg.params || {};
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails || {};
    const ex = d.exception || {};
    return '未捕获异常: ' + (ex.description || d.text || '未知异常');
  }
  if (msg.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) {
    const text = (p.args || []).map(describeRemoteObject).join(' ');
    return `console.${p.type}: ${text || '(空)'}`;
  }
  if (msg.method === 'Log.entryAdded' && p.entry && p.entry.level === 'error') {
    return `日志错误: ${p.entry.text || ''}${p.entry.url ? ' (' + p.entry.url + ')' : ''}`;
  }
  return null;
}

/**
 * 运行一次前端检查。
 * @param {{ rootDir:string, files:string[], url?:string, timeoutMs?:number, settleMs?:number, browser?:object }} opts
 * @returns {Promise<{ ran:boolean, ok:boolean, blank?:boolean, errors:string[], url?:string, text:string }>}
 */
async function runFrontendCheck(opts = {}) {
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const files = (Array.isArray(opts.files) ? opts.files : []).filter(Boolean);
  if (!files.some(isFrontendFile)) return { ran: false, ok: true, errors: [], text: '' };
  const target = pickTarget({ rootDir, files, url: opts.url });
  if (!target) return { ran: false, ok: true, errors: [], text: '' };
  let browser = opts.browser;
  let owned = false;
  if (!browser) {
    try {
      browser = await require('./browser').getBrowser();
    } catch (e) {
      return { ran: false, ok: true, errors: [], text: `【前端检查】跳过：无法启动无头浏览器（${e && e.message ? e.message : e}）` };
    }
  }
  if (opts.responsive !== false && typeof browser.send === 'function' && !opts.locked) {
    return require('./layout-review').exclusive(browser, () => runFrontendCheck({ ...opts, browser, locked: true }));
  }
  const errors = [];
  const off = typeof browser.onEvent === 'function' ? browser.onEvent((msg) => {
    const err = eventToError(msg);
    if (err && errors.length < 200) errors.push(err);
  }) : () => {};
  try {
    // 打开页面前先清空计数：只统计本次加载产生的错误
    const nav = await browser.goto(target.url, { settleMs: opts.settleMs != null ? opts.settleMs : 600, timeoutMs: opts.timeoutMs || 15000 });
    if (!nav || nav.ok === false) {
      const msg = (nav && nav.error) || '页面加载失败';
      errors.push('页面加载失败: ' + msg);
      return { ran: true, ok: false, errors: errors.slice(0, MAX_ERRORS), url: target.url, text: formatFrontendResult({ ok: false, errors: errors.slice(0, MAX_ERRORS), url: target.url, blank: false }) };
    }
    let info = null;
    try {
      info = await browser.eval(`(() => {
        const b = document.body;
        if (!b) return { textLen: 0, elements: 0, htmlLen: 0 };
        const t = (b.innerText || '').trim();
        return { textLen: t.length, elements: b.querySelectorAll('*').length, htmlLen: (b.innerHTML || '').trim().length };
      })()`);
    } catch (e) { info = null; }
    // 白屏：body 里既没有可见文本，也没有实质元素（只有 script / 空容器）
    const blank = !!info && info.htmlLen === 0 && info.elements <= 1;
    const layout = opts.locked ? await require('./layout-review').scan(browser, { signal: opts.signal }) : null;
    if (layout) errors.push(...layout.issues);
    const ok = !blank && errors.length === 0;
    const shown = errors.slice(0, MAX_ERRORS);
    return { ran: true, ok, blank, errors: shown, totalErrors: errors.length, url: target.url, text: formatFrontendResult({ ok, blank, errors: shown, totalErrors: errors.length, url: target.url, title: nav.title }) + (layout && layout.ok ? '\n' + layout.text : '') };
  } catch (e) {
    errors.push('检查失败: ' + (e && e.message ? e.message : e));
    const shown = errors.slice(0, MAX_ERRORS);
    return { ran: true, ok: false, errors: shown, url: target.url, text: formatFrontendResult({ ok: false, errors: shown, url: target.url, blank: false }) };
  } finally {
    try { off(); } catch (e) { /* ignore */ }
  }
}

function formatFrontendResult(r) {
  if (!r) return '';
  if (r.ok) return `【前端检查】✅ 无头浏览器打开 ${r.url || ''}：无 Console 报错、无未捕获异常、非白屏。`;
  const lines = [`【前端检查】❌ 无头浏览器检查发现问题（${r.url || ''}）：`];
  if (r.blank) lines.push('- 白屏：页面 body 没有任何可见内容（可能是脚本报错导致渲染中断）');
  const total = r.totalErrors || (r.errors || []).length;
  for (const e of (r.errors || [])) lines.push('- ' + String(e).replace(/\s+/g, ' ').slice(0, 300));
  if (total > (r.errors || []).length) lines.push(`…另有 ${total - (r.errors || []).length} 条错误未显示`);
  return lines.join('\n');
}

module.exports = { isFrontendFile, pickTarget, eventToError, runFrontendCheck, formatFrontendResult, FRONTEND_EXTS };

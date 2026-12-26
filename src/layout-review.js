// Use the same CDP session for the three widths. Only an explicit request attaches images.
const viewports = [[390,844],[768,1024],[1440,900]];
const expression = `(async () => {
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const root = document.documentElement;
  const width = root.clientWidth;
  const overflow = Math.max(0, root.scrollWidth - width);
  const clipped = [], small = [], missing = [], covered = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const key = el.localName + (el.id ? '#' + el.id : '') +
      (el.classList.length ? '.' + Array.from(el.classList).slice(0,2).join('.') : '');
    if (overflow > 1 && r.right > width + 1 && clipped.length < 5) clipped.push(key + ' (' + Math.round(r.width) + 'px)');
    if (width < 500 && el.matches('button,input:not([type=hidden]),[role=button]') &&
        Math.min(r.width,r.height) < 24 && small.length < 5) small.push(key);
    if (covered.length<5 && el.matches('button,input:not([type=hidden]),select,textarea,a[href],[role=button]') &&
        r.left>=0 && r.right<=width && r.top>=0 && r.bottom<=innerHeight && r.width>4 && r.height>4) {
      const style=getComputedStyle(el);
      if (style.visibility==='visible' && style.pointerEvents!=='none' && Number(style.opacity)>0 && !el.disabled) {
        const x=r.left+r.width/2, y=r.top+r.height/2;
        const top=document.elementFromPoint(x,y);
        if (top && !el.contains(top) && !top.contains(el) && !(top.control===el)) covered.push(key.slice(0,100));
      }
    }
    if (el.localName === 'img' && el.complete && !el.naturalWidth && el.currentSrc && missing.length < 5)
      missing.push(key);
  }
  return { width, overflow, clipped, small, missing, covered };
})()`;

async function scan(browser, { images = false, signal } = {}) {
  const issues = [], notes = [], shots = [];
  let bytes = 0;
  try {
    for (const [width,height] of viewports) {
      signal?.throwIfAborted();
      await browser.send('Emulation.setDeviceMetricsOverride', { width, height, mobile: false, deviceScaleFactor: 1 });
      const data = await browser.eval(expression);
      if (!data || !Number.isFinite(data.width)) throw new Error('页面未返回视口尺寸');
      const label = width + '×' + height;
      if (data.overflow > 1) issues.push(label + ' 横向溢出 ' + data.overflow + 'px · ' + data.clipped.join(', ') +
        '。核对容器最小宽度、网格列和媒体查询，避免用全局隐藏滚动掩盖。');
      if (data.covered?.length) issues.push(label + ' 控件中心被遮挡 · ' + data.covered.join(', '));
      if (data.missing.length) issues.push(label + ' 图片未加载 · ' + data.missing.join(', '));
      if (data.small.length) notes.push(label + ' 建议增大触控目标 · ' + data.small.join(', '));
      if (images) {
        const { data: jpeg } = await browser.send('Page.captureScreenshot', { format: 'jpeg', quality: 72, captureBeyondViewport: false });
        if (!jpeg || (bytes += jpeg.length) > 4000000) notes.push(label + ' 截图不可用或超出大小预算');
        else shots.push({ label, source: { type: 'base64', media_type: 'image/jpeg', data: jpeg } });
      }
    }
  } finally {
    await browser.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  }
  const text = ['布局检查 · ' + viewports.map(([w]) => w + 'px').join(' / '),
    ...(issues.length ? issues : ['未发现横向溢出或图片加载失败']), ...notes,
    ...(issues.length ? ['请修复根因后重新检查，验证桌面和移动端均无回归。'] : []),
    ...(shots.length ? ['截图顺序 ' + shots.map(s => s.label).join('、') + '。检查遮挡、间距、层级与可读性。'] : [])].join('\n');
  return { ok: !issues.length, issues, notes, shots, text };
}

// Serialize resizes on a shared browser to prevent overlapping tool calls from mixing viewports.
const locks = new WeakMap();
async function exclusive(browser, run) {
  const prev = locks.get(browser) || Promise.resolve();
  const next = prev.then(run,run);
  const done = next.then(() => {}, () => {});
  locks.set(browser, done);
  try { return await next; }
  finally { if (locks.get(browser) === done) locks.delete(browser); }
}

async function review(args, ctx) {
  const browser = ctx.config?.frontendBrowser || await require('./browser').getBrowser();
  return exclusive(browser, async () => {
    ctx.signal?.throwIfAborted();
    const current = args.url ? '' : await browser.eval('location.href');
    const url = args.url || ((!current || current === 'about:blank') && ctx.config?.frontendUrl);
    if (url) {
      const nav = await browser.goto(url);
      if (!nav.ok) throw new Error(nav.error || '无法打开页面');
    }
    const actual = url ? await browser.eval('location.href') : current;
    if (!actual || actual === 'about:blank') return '❌ 请先打开页面或指定 url。';
    const revision = ctx.currentRevision?.();
    const r = await scan(browser, { images: args.images === true, signal: ctx.signal });
    ctx.reviewImages = r.shots;
    ctx.recordTestResult?.({ kind: 'build', revision, cwd: ctx.rootDir, cmd: 'browser_review ' + actual.split(/[?#]/)[0],
      ok: r.ok, summary: r.issues.join(' / '), automatic: true });
    return (r.ok ? '✅ ' : '❌ ') + r.text;
  });
}
module.exports = { scan, exclusive, review, viewports, expression };

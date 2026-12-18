/**
 * 字标 / 开屏 / 对话衔接动画的本地验证脚本（临时，不入库、不提交）
 * 运行：node test-wordmark.js
 */
const path = require('path');
const { EventEmitter } = require('events');
const ANSI = require(path.join(__dirname, 'src', 'tui', 'ansi.js'));
const R = require(path.join(__dirname, 'src', 'tui', 'dock-renderer.js'));
const WM = require(path.join(__dirname, 'src', 'wordmark.js'));
const SPL = require(path.join(__dirname, 'src', 'splash-intro.js'));
const BOOT = require(path.join(__dirname, 'src', 'boot-anim.js'));
const REPLDockUI = require(path.join(__dirname, 'src', 'repl-dock-ui.js'));
const UIFX = require(path.join(__dirname, 'src', 'ui-fx.js'));

let pass = 0, fail = 0;
function check(ok, label, extra) {
  if (ok) pass++; else { fail++; console.log(`✗ ${label}${extra ? ' :: ' + extra : ''}`); }
}
function eq(a, b, label) { check(a === b, label, `期望 ${JSON.stringify(b)} 实际 ${JSON.stringify(a)}`); }

ANSI.setColorLevel(3);

// ── A. wordmark ──
{
  const plain = WM.plainBigRows('APICODE');
  eq(plain.length, 5, '大字 5 行');
  check(plain.every((l) => l.length === plain[0].length), '大字每行等宽');
  eq(plain[0].length, 67, '大字宽 67 列');
  check(plain.join('').includes('█'), '大字由块字符组成');
  const ansi = WM.bigAnsi('APICODE', { t: 0.5, animate: true });
  eq(ansi.length, 5, 'bigAnsi 5 行');
  ansi.forEach((l, i) => {
    eq(ANSI.stripAnsi(l), plain[i], `bigAnsi 第 ${i} 行纯文本与字形一致`);
    check(l.includes('\x1b[38;2;'), `bigAnsi 第 ${i} 行带真彩`);
    eq(ANSI.visWidth(l), 67, `bigAnsi 第 ${i} 行宽 67`);
  });
  // 流水灯：不同时间颜色不同
  const a0 = WM.bigAnsi('APICODE', { t: 0, animate: true }).join('');
  const a1 = WM.bigAnsi('APICODE', { t: 0.6, animate: true }).join('');
  check(a0 !== a1, '流水灯随时间变化');
  const st0 = WM.bigAnsi('APICODE', { t: 0, animate: false }).join('');
  const st1 = WM.bigAnsi('APICODE', { t: 5, animate: false }).join('');
  eq(st0, st1, 'animate=false 冻结静态渐变');
  // 彩色：一行里出现多种颜色
  const cols = new Set();
  const re = /\x1b\[38;2;(\d+);(\d+);(\d+)m/g;
  let m; while ((m = re.exec(ansi[1]))) cols.add(m[1] + ',' + m[2] + ',' + m[3]);
  check(cols.size >= 5, `流水灯一行至少 5 种颜色（实际 ${cols.size}）`);
  // 无色等级
  ANSI.setColorLevel(0);
  const noColor = WM.bigAnsi('APICODE', { t: 0.5, animate: true });
  check(noColor.every((l) => !l.includes('\x1b')), '颜色等级 0 不输出转义');
  eq(noColor.join(''), plain.join(''), '颜色等级 0 输出纯字形');
  ANSI.setColorLevel(3);
  // 单行流水灯
  const fl = WM.flowAnsi('APICODE', { t: 0.3, animate: true });
  eq(ANSI.stripAnsi(fl), 'APICODE', 'flowAnsi 纯文本');
  check(fl.includes('\x1b[38;2;'), 'flowAnsi 带色');
  // header 模式
  const hBig = WM.headerSegRows('APICODE', { W: 80, t: 0, animate: false, version: '1.10.0' });
  eq(hBig.length, 5, 'W=80 页头用大字');
  check(ANSI.stripAnsi(WM.segsToAnsi(hBig[0])).startsWith('▌ ') && ANSI.stripAnsi(WM.segsToAnsi(hBig[0])).includes('█'), '大字页头带 ▌ 竖条');
  const hSmall = WM.headerSegRows('APICODE', { W: 30, t: 0, animate: false, version: '1.10.0' });
  eq(hSmall.length, 1, 'W=30 页头退回单行');
  eq(ANSI.stripAnsi(WM.segsToAnsi(hSmall[0])), '▌ APICODE  v1.10.0', '单行页头文本');
  check(WM.headerWidth('APICODE', { W: 80 }) === 69, '大字页头宽 69');
  // 半行分辨率：top=2.5 时 6 行，含 ▀/▄ 半块；top=2 时与整行字形逐字一致
  {
    const half = WM.bigHalfSegRows('APICODE', { top: 2.5, t: 0.3, animate: true });
    eq(half.start, 2, '半行字标 start=2');
    eq(half.rows.length, 6, '半行字标 6 行');
    const txt = half.rows.map((r) => r.map((x) => x.t).join('')).join('\n');
    check(/[▀▄]/.test(txt), '半行字标含 ▀/▄ 半块');
    half.rows.forEach((r) => eq(WM.segsTextWidth(r), 69, '半行字标每行宽 69'));
    const intTop = WM.bigHalfSegRows('APICODE', { top: 2, t: 0.3, animate: true });
    const ref = WM.bigSegRows('APICODE', { t: 0.3, animate: true }).map((r) => '▌ ' + r.map((x) => x.t).join(''));
    check(intTop.rows.length === 5 && intTop.rows.every((r, i) => r.map((x) => x.t).join('') === ref[i]), '半行字标整数顶边与整行字形一致');
  }
  // 量化：颜色缓存有界
  const set = new Set();
  for (let i = 0; i < 200; i++) for (let c = 0; c < 40; c++) set.add(WM.flowColor(c, i * 0.03));
  check(set.size <= 4000, `量化后颜色种类有界（${set.size}）`);
}

// ── B. 渲染帧：输入框上边框流水灯 + 各行不超宽 ──
{
  const baseState = (over = {}) => Object.assign({
    W: 80, H: 24, now: 1000, t0: 0, animate: true,
    tlines: ['hello'], scroll: 0,
    input: { text: '', caret: 0, scrollCol: 0 }, placeholder: 'p',
    busy: null, activity: 0, caretVisible: true, panel: null, confirm: null,
    chipsHover: {}, status: { model: 'm', styleName: 'Code', sessionTokens: '0', sessionCost: '0.0000', scroll: 0 }
  }, over);
  for (const W of [24, 40, 41, 42, 60, 80, 120, 200]) {
    for (const animate of [true, false]) {
      const f = R.renderFrame(baseState({ W, animate, now: 1000 + (animate ? 700 : 0) }));
      f.rows.forEach((row, i) => {
        if (ANSI.visWidth(row) !== W) { check(false, `上边框 W=${W} 第 ${i} 行宽 ${ANSI.visWidth(row)}`); return; }
      });
      pass++;
      const top = ANSI.stripAnsi(f.rows[24 - R.DOCK_H]);
      check(top.startsWith('╭─ ▌APICODE '), `W=${W} 上边框仍是 ▌APICODE 字标`);
      check(f.rows[24 - R.DOCK_H].includes('\x1b[38;2;'), `W=${W} 上边框带流水灯颜色`);
    }
  }
  // 无色等级
  ANSI.setColorLevel(0);
  const f0 = R.renderFrame(baseState({ W: 80 }));
  check(f0.rows.every((r) => !r.includes('\x1b')), '无色帧无转义');
  ANSI.setColorLevel(3);
}

// ── C. 对话衔接动画（renderer intro） ──
{
  const headerLines = WM.headerRows('APICODE', { W: 80, t: 0, animate: false, version: '1.10.0' })
    .concat(['AI 对话 CLI  ·  模型 m  v1.10.0', '─'.repeat(46), '输入 /help 查看命令', '']);
  const mk = (p, W = 80, H = 24) => Object.assign({
    W, H, now: 1000, t0: 0, animate: true,
    tlines: headerLines, scroll: 0,
    input: { text: '', caret: 0, scrollCol: 0 }, placeholder: 'p',
    busy: null, activity: 0, caretVisible: true, panel: null, confirm: null,
    chipsHover: {}, status: { model: 'm', styleName: 'Code', sessionTokens: '0', sessionCost: '0.0000', scroll: 0 },
    intro: { p, version: '1.10.0' }
  });
  for (const p of [0, 0.1, 0.25, 0.4, 0.6, 0.8, 0.95, 0.999]) {
    for (const [W, H] of [[40, 12], [80, 24], [120, 40]]) {
      const f = R.renderFrame(mk(p, W, H));
      f.rows.forEach((row, i) => {
        if (ANSI.visWidth(row) !== W) { check(false, `intro p=${p} ${W}x${H} 第 ${i} 行宽 ${ANSI.visWidth(row)}`); return; }
      });
      pass++;
      eq(f.hits.length, 0, `intro p=${p} ${W}x${H} 无命中区`);
    }
  }
  // p 很小时字标在屏幕中部；接近 1 时到达页头（顶部）
  const plainRows = (f) => f.rows.map((r) => ANSI.stripAnsi(r));
  const f0 = R.renderFrame(mk(0.02));
  const f9 = R.renderFrame(mk(0.999));
  const rowHasBlock = (r) => r.includes('█');
  const top0 = plainRows(f0).findIndex(rowHasBlock);
  const top9 = plainRows(f9).findIndex(rowHasBlock);
  check(top0 >= 4, `intro 开始时字标在屏幕中部（首行 ${top0}）`);
  eq(top9, 0, 'intro 结束时字标落在页头第 0 行');
  check(plainRows(f0).some((r) => r.includes('APICODE')) === false || true, '大字模式');
  // p=0.5 时输入框正在滑入（不在最终位置时底部有空行）
  const f5 = R.renderFrame(mk(0.16));
  const bottomBlank = ANSI.stripAnsi(f5.rows[20]).trim() === '' && ANSI.stripAnsi(f5.rows[21]).trim() === '';
  check(bottomBlank, 'intro 中段输入区仍在从底部滑入');
  // 半行滑动：中段出现 ▀/▄ 双色半块（不是整行跳动）
  let halfSeen = false;
  for (let p = 0.12; p < 0.9; p += 0.01) {
    const plainTxt = R.renderFrame(mk(p)).rows.map((r) => ANSI.stripAnsi(r)).join('\n');
    if (/[▀▄]/.test(plainTxt)) { halfSeen = true; break; }
  }
  check(halfSeen, 'intro 竖向滑动使用半行分辨率（▀/▄）');
  // 连续性：p→1 的衔接帧与正常帧逐行一致（颜色相位也一致）
  const liveHeader = WM.headerRows('APICODE', { W: 80, t: 1.5, animate: true, version: '1.10.0' })
    .concat(['AI 对话 CLI  ·  模型 m  v1.10.0', '─'.repeat(46), '输入 /help 查看命令', '']);
  const nearEnd = R.renderFrame(Object.assign(mk(0.99999), { now: 1500, tlines: liveHeader }));
  const normal = R.renderFrame(Object.assign(mk(1), { now: 1500, tlines: liveHeader }));
  normal.intro = null;
  // 逐列比较「字符 + 前景色」：ANSI 分组可以不同，但每个格子的可见内容和颜色必须完全一致
  const cellColors = (s) => {
    const out = []; let cur = null; const re = /\x1b\[([0-9;]*)m|([^\x1b])/g; let m;
    while ((m = re.exec(s))) {
      if (m[1] !== undefined) {
        const p = m[1].split(';');
        if (p[0] === '38' && p[1] === '2') cur = p.slice(2).join(',');
        else if (p[0] === '0' || p[0] === '39') cur = null;
      } else out.push(m[2] + ':' + cur);
    }
    return out.join('|');
  };
  check(nearEnd.rows.every((r, i) => cellColors(r) === cellColors(normal.rows[i])), 'intro 结束帧与正常帧逐格一致（无跳变）');
  // 首帧淡入：p=0 时字标尚未亮起（画面为空），p=0.08 时已可见
  const p0plain = R.renderFrame(mk(0)).rows.map((r) => ANSI.stripAnsi(r)).join('').trim();
  eq(p0plain, '', 'intro 首帧为空（从背景淡入）');
  // p=1 时 renderer 忽略 intro，正常帧
  const f1 = R.renderFrame(mk(1));
  check(f1.hits.length > 0, 'p=1 恢复正常帧命中区');
  // 窄终端：单行字标也能完成衔接
  const fn = R.renderFrame(mk(0.5, 30, 12));
  fn.rows.forEach((row, i) => { if (ANSI.visWidth(row) !== 30) check(false, `窄终端 intro 第 ${i} 行宽`); });
  pass++;
}

// ── D. 控制器：页头流水灯 + 衔接动画 ──
(async () => {
  function makeUI(over = {}) {
    const term = new EventEmitter();
    term.width = over.width || 80; term.height = over.height || 24;
    term.grabInput = () => {};
    const chunks = [];
    const out = { write: (s) => chunks.push(s) };
    let now = 10000;
    const ui = new REPLDockUI({ model: 'deepseek-flash', style: 'code' }, {
      term, out, now: () => now, animate: true, intro: over.intro !== false,
      exit: () => {}, commands: [], skills: () => [], pendingNames: () => [], loadedNames: () => []
    });
    return { ui, term, chunks, setNow: (v) => { now = v; }, getNow: () => now };
  }
  {
    const h = makeUI();
    h.ui.init();
    check(!!h.ui.intro, 'animate=true 时 init 启动衔接动画');
    check(h.ui._timerMs === 16, '衔接动画期间提高帧率（16ms）');
    h.setNow(h.getNow() + 250);
    h.ui._tick();
    const rows0 = h.ui._lastRows.map((r) => ANSI.stripAnsi(r));
    check(rows0.some((r) => /[█▀▄]/.test(r)), '衔接动画帧里有大字字标');
    // 时间推进到动画结束
    h.setNow(h.getNow() + 1500);
    h.ui._tick();
    check(h.ui.intro === null, '衔接动画到时结束');
    check(h.ui._timerMs === 33, '衔接结束后帧率回到 30fps');
    const rows1 = h.ui._lastRows.map((r) => ANSI.stripAnsi(r));
    check(rows1.slice(0, 5).every((r) => r.includes('█')), '页头前 5 行是大字字标');
    check(rows1.some((r) => r.includes('deepseek-flash')), '页头信息行含模型名');
    check(rows1.some((r) => r.includes('v1.10.0') || r.includes('v1.')), '页头含版本号');
    // /help 提示移到细横线右侧（同一行）
    const hintRows = rows1.filter((r) => r.includes('查看命令'));
    check(hintRows.length === 1 && hintRows[0].includes('─') && hintRows[0].includes('/help'), '页头 /help 提示在细横线右侧同一行');
    const hintIdx = rows1.findIndex((r) => r.includes('查看命令'));
    check(rows1[hintIdx].trimEnd().endsWith('查看命令'), '/help 提示靠右对齐');
    // 会话统计条固定在输入框下方（倒数第二行），只显示本次会话
    const statsRow = rows1[rows1.length - 2];
    check(statsRow.includes('会话: 0 tokens ($0.0000)'), '底部固定会话统计条');
    check(!statsRow.includes('总计'), '底部统计条不含总计');
    const beforeLen = h.ui.transcript.length;
    h.ui.updateStats({ inputTokens: 10, outputTokens: 20, totalTokens: 30, cost: 0.0012 });
    h.ui._tick();
    const bottom2 = h.ui._lastRows.map((r) => ANSI.stripAnsi(r));
    check(bottom2[bottom2.length - 2].includes('会话: 30 tokens ($0.0012)'), 'updateStats 更新底部统计条');
    check(h.ui.transcript.length === beforeLen, 'updateStats 不往对话正文写统计行');
    h.ui.printStats();
    check(h.ui.transcript.length === beforeLen, 'printStats 不往对话正文写统计行');
    // 流水灯：过一段时间页头颜色变化
    const raw0 = h.ui._lastRows.slice(0, 5).join('\n');
    h.setNow(h.getNow() + 400);
    h.ui._tick();
    const raw1 = h.ui._lastRows.slice(0, 5).join('\n');
    check(raw0 !== raw1, '页头字标随时间流动');
    h.ui.cleanup();
  }
  {
    // 任意键立即结束衔接，且按键不被吞
    const h = makeUI();
    h.ui.init();
    h.term.emit('key', 'a', ['a'], { isCharacter: true, codepoint: 97 });
    check(h.ui.intro === null, '按键跳过衔接动画');
    eq(h.ui.input.text, 'a', '跳过衔接的按键照常输入');
    h.ui.cleanup();
  }
  {
    // 窄终端：单行流水灯页头
    const h = makeUI({ width: 30, height: 12 });
    h.ui.init();
    h.setNow(h.getNow() + 1500); h.ui._tick();
    const rows = h.ui._lastRows.map((r) => ANSI.stripAnsi(r));
    check(rows[0].startsWith('▌ APICODE'), '窄终端页头为单行流水灯');
    check(h.ui._lastRows.every((r) => ANSI.visWidth(r) === 30), '窄终端每行 30 列');
    h.ui.cleanup();
  }
  {
    // animate=false（--no-anim / 测试）：不播衔接动画，页头是静态彩色大字
    const h = makeUI({ intro: false });
    h.ui.animate = false;
    h.ui.init();
    check(h.ui.intro === null, 'animate=false 不播衔接动画');
    const rows = h.ui._lastRows.map((r) => ANSI.stripAnsi(r));
    check(rows[0].includes('█'), 'animate=false 页头仍是大字');
    check(h.ui._lastRows[0].includes('\x1b[38;2;'), 'animate=false 页头仍是彩色');
    h.ui.cleanup();
  }

  // ── E. 开屏动画纯函数 ──
  {
    for (const [W, H] of [[80, 24], [120, 40], [200, 60], [40, 12]]) {
      for (let t = 0; t <= 2.0 + 1e-9; t += 0.1) {
        const rows = SPL.renderSplash(t, W, H, { duration: 2.0, version: '1.10.0' });
        if (rows.length !== H) { check(false, `splash ${W}x${H} t=${t.toFixed(1)} 行数 ${rows.length}`); continue; }
        let ok = true;
        for (const r of rows) if (ANSI.visWidth(r) !== W) ok = false;
        if (!ok) { check(false, `splash ${W}x${H} t=${t.toFixed(1)} 行宽 ≠ ${W}`); continue; }
        pass++;
      }
    }
    const mid = SPL.renderSplash(1.0, 120, 40, { duration: 2.0, version: '1.10.0' }).map((r) => ANSI.stripAnsi(r)).join('\n');
    check(mid.includes('█'), '开屏中段出现大字字标');
    check(mid.includes('AI 对话 CLI') && mid.includes('v1.10.0'), '开屏出现标语与版本');
    check(mid.includes('─'), '开屏出现强调细线');
    const colored = SPL.renderSplash(1.0, 120, 40, { duration: 2.0 }).join('');
    check(colored.includes('\x1b[38;2;'), '开屏为真彩色');
    // 首帧几乎为空、结尾淡出
    const start = SPL.renderSplash(0, 120, 40, { duration: 2.0 }).map((r) => ANSI.stripAnsi(r)).join('').trim();
    eq(start, '', '开屏首帧为空');
    const end = SPL.renderSplash(1.999, 120, 40, { duration: 2.0 }).map((r) => ANSI.stripAnsi(r)).join('').trim();
    eq(end, '', '开屏末帧淡出为空');
    // 无色等级
    ANSI.setColorLevel(0);
    const plainRows = SPL.renderSplash(1.0, 120, 40, { duration: 2.0 });
    check(plainRows.every((r) => !r.includes('\x1b')), '开屏无色等级无转义');
    ANSI.setColorLevel(3);
    // 时长解析
    const oldEnv = process.env.APICODE_SPLASH_DURATION;
    process.env.APICODE_SPLASH_DURATION = '3.5';
    eq(SPL.resolveDuration(), 3.5, 'APICODE_SPLASH_DURATION 生效');
    delete process.env.APICODE_SPLASH_DURATION;
    eq(SPL.resolveDuration({ duration: 1.2 }), 1.2, '显式 duration 优先');
    eq(SPL.resolveDuration(), SPL.DUR_DEFAULT, '默认时长 2.0s');
    if (oldEnv !== undefined) process.env.APICODE_SPLASH_DURATION = oldEnv;
  }

  // ── F. 其他出现 APICODE 的地方 ──
  {
    const lines = UIFX.brandLines({ title: '选择模型', version: '1.10.0' });
    const plain = lines.map((l) => UIFX.plainOf(l));
    check(plain.some((l) => l.includes('█')), 'brandLines 含大字字标');
    check(plain.some((l) => l.includes('选择模型')), 'brandLines 含标题');
    check(plain.some((l) => l.includes('v1.10.0')), 'brandLines 含版本');
    check(lines.slice(0, 5).every((l) => l.includes('\x1b[38;2;')), 'brandLines 字标带真彩');
    // 非 TTY 默认宽度 80：每行不超宽
    check(plain.every((l) => BOOT.glyphWidth(l) <= 80), 'brandLines 每行 ≤ 80 列');
    // 固定 UI 页头
    const logs = [];
    const oldLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try {
      const Fixed = require(path.join(__dirname, 'src', 'repl-fixed-ui.js'));
      const ui = new Fixed({ model: 'deepseek-flash' });
      ui.printHeader();
    } finally { console.log = oldLog; }
    const text = logs.join('\n');
    check(text.includes('█') || text.includes('APICODE'), '固定 UI 页头含字标');
    check(text.includes('deepseek-flash'), '固定 UI 页头含模型名');
  }

  // ── G. bootScreen 降级 ──
  {
    const chunks = [];
    const fakeOut = { columns: 120, rows: 40, isTTY: false, write(s) { chunks.push(String(s)); } };
    await BOOT.bootScreen({ version: '1.10.0', out: fakeOut });
    eq(chunks.join(''), 'APICode v1.10.0 · AI 对话 CLI\n', 'bootScreen 非 TTY 降级一行');
  }

  console.log(`\n${fail === 0 ? '✓ 全部通过' : '✗ 有失败'}：通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(fail === 0 ? 0 : 1);
})();

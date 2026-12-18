/**
 * 底部固定输入框 TUI 的本地验证脚本（临时，不入库；与 test-render.js 同风格）
 * 运行：node test-dock-ui.js
 *
 * 覆盖三层：
 *   A. src/tui/ansi.js        —— 显示宽度、折行（跨行保持 SGR）、裁剪
 *   B. src/tui/input-model.js —— 编辑、历史、光标定位、点击映射、水平滚动
 *   C. src/tui/dock-renderer.js + src/repl-dock-ui.js —— 渲染帧（每行不超宽 + 命中区）
 *      与控制器（用假终端事件驱动：打字 / 方向键 / 鼠标点击 / 确认 / 面板 / 滚动）
 */
const path = require('path');
const { EventEmitter } = require('events');

const ANSI = require(path.join(__dirname, 'src', 'tui', 'ansi.js'));
const IM = require(path.join(__dirname, 'src', 'tui', 'input-model.js'));
const R = require(path.join(__dirname, 'src', 'tui', 'dock-renderer.js'));
const REPLDockUI = require(path.join(__dirname, 'src', 'repl-dock-ui.js'));

let failures = 0;
let passes = 0;
function check(ok, label, extra) {
  if (ok) { passes++; } else { failures++; console.log(`✗ ${label}${extra ? ' :: ' + extra : ''}`); }
}
function eq(a, b, label) {
  check(a === b, label, `期望 ${JSON.stringify(b)} 实际 ${JSON.stringify(a)}`);
}

// ═══════════════════════ A. ansi ═══════════════════════
ANSI.setColorLevel(3);

eq(ANSI.visWidth('abc'), 3, 'ascii 宽 3');
eq(ANSI.visWidth('中文'), 4, '中文宽 4');
eq(ANSI.visWidth('a中b'), 4, '混排宽 4');
eq(ANSI.visWidth('😀'), 2, 'emoji 宽 2');
eq(ANSI.visWidth('─│╭╮'), 4, '框线宽 4');
eq(ANSI.visWidth('\x1b[31mred\x1b[39m'), 3, 'ANSI 不计宽度');

{
  // 折行：纯 ASCII
  const w = ANSI.wrapAnsi('abcdefghij', 4);
  eq(w.length, 3, '折行行数');
  w.forEach((l, i) => check(ANSI.visWidth(l) <= 4, `折行第 ${i} 行 ≤ 4`));
  // 中文折行（2 列一个字）
  const c = ANSI.wrapAnsi('你好世界测试', 5);
  eq(c.length, 3, '中文折行 3 行');
  c.forEach((l, i) => check(ANSI.visWidth(l) <= 5, `中文折行第 ${i} 行 ≤ 5`));
  // 显式换行
  const n = ANSI.wrapAnsi('a\n\nb', 10);
  eq(n.length, 3, '保留空行');
  eq(ANSI.stripAnsi(n[1]), '', '中间是空行');
  // 末尾换行
  const t = ANSI.wrapAnsi('a\n', 10);
  eq(t.length, 2, '末尾换行产生空行');
  // 跨行保持 SGR
  const colored = ANSI.styleText('abcdef', { fg: '#ff0000' });
  const cw = ANSI.wrapAnsi(colored, 3);
  eq(cw.length, 2, '着色串折 2 行');
  check(cw[1].includes('\x1b[38;2;255;0;0m'), '第二行重开前景色');
  eq(ANSI.visWidth(cw[1]), 3, '着色第二行宽 3');
  // 折行后每行宽度不超（随机混合）
  const samples = [
    '你好，世界！这是一个很长的中文句子，用来测试折行是否正确。',
    'mixed 中英文 abc 123 混排 with \x1b[36mcolor 彩色文字\x1b[39m tail',
    '😀😀😀😀😀😀😀',
    ANSI.styleText('粗体', { bold: true }) + ANSI.styleText('红色', { fg: '#ff0000' }) + ' 普通'
  ];
  for (const s of samples) {
    for (const cols of [5, 8, 13, 20, 40]) {
      const lines = ANSI.wrapAnsi(s, cols);
      for (const l of lines) {
        if (ANSI.visWidth(l) > cols) {
          // 宽字符在 cols=1 时会不可避免溢出；cols>=5 不应溢出
          check(cols < 2, `折行不超宽 cols=${cols} got=${ANSI.visWidth(l)}`);
        }
      }
      eq(ANSI.stripAnsi(lines.join('')), ANSI.stripAnsi(s), `折行不丢字 cols=${cols}`);
    }
  }
  // clipAnsi
  eq(ANSI.visWidth(ANSI.clipAnsi(colored, 3)), 3, 'clipAnsi 宽 3');
  eq(ANSI.clipAnsi('你好世界', 5), '你好', 'clipAnsi 中文按列');
  eq(ANSI.clipPlain('你好世界', 5).text, '你好', 'clipPlain 中文按列');
  eq(ANSI.visWidth(ANSI.clipAnsi('a\x1b[31mbcd\x1b[39m', 2)), 2, 'clipAnsi 带色裁剪');
}

// ═══════════════════════ B. input-model ═══════════════════════
{
  const m = new IM.InputModel();
  m.insert('hello');
  eq(m.text, 'hello', '插入'); eq(m.caret, 5, '光标在尾');
  m.moveLeft(); m.moveLeft();
  m.insert('X');
  eq(m.text, 'helXlo', '中间插入'); eq(m.caret, 4, '光标 4');
  m.backspace();
  eq(m.text, 'hello', '退格'); eq(m.caret, 3, '退格后光标 3');
  m.deleteForward();
  eq(m.text, 'helo', '向后删除');
  m.home(); eq(m.caret, 0, 'home');
  m.moveWordRight(); eq(m.caret, 4, '按词右移');
  m.end(); eq(m.caret, 4, 'end');
  // 中文与 emoji 按码点
  const m2 = new IM.InputModel();
  m2.insert('你好😀');
  m2.backspace();
  eq(m2.text, '你好', '退格删掉整个 emoji');
  eq(m2.caret, 2, '退格后光标落在 emoji 前');
  m2.insert('😀');
  m2.moveLeft(); eq(m2.caret, 2, 'emoji 占 2 个 UTF-16 单元，左移一步落在代理对前');
  m2.moveRight(); eq(m2.caret, 4, '右移跨过整个 emoji');
  // 历史
  const h = new IM.InputModel();
  h.pushHistory('one'); h.pushHistory('two');
  h.insert('draft');
  h.historyPrev(); eq(h.text, 'two', '上翻历史 1');
  h.historyPrev(); eq(h.text, 'one', '上翻历史 2');
  eq(h.historyPrev(), false, '到顶返回 false');
  h.historyNext(); eq(h.text, 'two', '下翻历史');
  h.historyNext(); eq(h.text, 'draft', '回到草稿');
  // 光标列
  eq(IM.caretVisual('a中b', 1), 1, '光标列 a 后 = 1');
  eq(IM.caretVisual('a中b', 2), 3, '光标列 中 后 = 3');
  eq(IM.caretVisual('a中b', 3), 4, '光标列 b 后 = 4');
  eq(IM.caretFromVisual('a中b', 0), 0, '点击列 0 → 0');
  eq(IM.caretFromVisual('a中b', 1), 1, '点击列 1 → 1');
  eq(IM.caretFromVisual('a中b', 2), 1, '点击中文左半 → 字前');
  eq(IM.caretFromVisual('a中b', 3), 2, '点击中文右边界 → 字后');
  eq(IM.caretFromVisual('a中b', 99), 3, '点击超出 → 末尾');
  // 输入视图：不滚动
  let v = IM.inputView('hello', 2, 10, 0);
  eq(v.before, 'he', 'view.before'); eq(v.at, 'l', 'view.at'); eq(v.after, 'lo', 'view.after');
  eq(v.caretCol, 2, 'view.caretCol'); eq(v.scrollCol, 0, 'view.scrollCol');
  // 光标在末尾
  v = IM.inputView('hello', 5, 10, 0);
  eq(v.before, 'hello', '末尾 before'); eq(v.at, '', '末尾 at 空'); eq(v.after, '', '末尾 after 空');
  eq(v.caretCol, 5, '末尾 caretCol 5');
  // 水平滚动：光标在右侧被滚进可见区
  v = IM.inputView('0123456789', 10, 5, 0);
  eq(v.caretCol, 4, '末尾光标在可见区最后一列');
  eq(v.scrollCol, 6, '滚动起点 6');
  eq(v.before + v.after, '6789', '可见文本 6789');
  // 中文宽字符滚动
  v = IM.inputView('一二三四五六', 6, 5, 0);
  check(v.caretCol < 5, '中文末尾光标可见', JSON.stringify(v));
  check(ANSI.visWidth(v.before + v.at + v.after) <= 5, '中文视图不超宽');
  // 光标向左滚回去
  v = IM.inputView('0123456789', 0, 5, 6);
  eq(v.scrollCol, 0, '光标到 0 滚回起点');
  eq(v.caretCol, 0, '光标列 0');
  // 点击列 → 光标（含滚动偏移）
  v = IM.inputView('0123456789', 10, 5, 6);
  eq(IM.caretFromVisual('0123456789', 1 + v.scrollCol), 7, '滚动后点击列 1 → 光标 7');
}

// ═══════════════════════ C1. 渲染帧 ═══════════════════════
ANSI.setColorLevel(3);

// 按显示列（1-based，含端点）从纯文本里取出子串（考虑宽字符占 2 列）
function colSlice(s, x1, x2) {
  let col = 1, out = '';
  for (const ch of Array.from(s)) {
    const cw = ANSI.visWidth(ch);
    const start = col, end = col + cw - 1;
    col += cw;
    if (end < x1) continue;
    if (start > x2) break;
    out += ch;
  }
  return out;
}

function baseState(over = {}) {
  return Object.assign({
    W: 80, H: 24, now: 1000, t0: 0, animate: true,
    tlines: ['hello world', '你好，世界'], scroll: 0,
    input: { text: 'abc', caret: 1, scrollCol: 0 },
    placeholder: 'placeholder',
    busy: null, activity: 0.6, caretVisible: true,
    panel: null, confirm: null,
    chipsHover: { model: 0, style: 0, help: 0, clear: 0 },
    status: { model: 'gpt-4o', styleName: 'Code 模式', sessionTokens: '1,234', sessionCost: '0.0123', scroll: 0 }
  }, over);
}
function measureFrame(st, label) {
  const f = R.renderFrame(st);
  eq(f.rows.length, st.H, `${label}: 行数 = H`);
  f.rows.forEach((row, i) => {
    const w = ANSI.visWidth(row);
    if (w !== st.W) { failures++; if (failures < 30) console.log(`✗ ${label}: 第 ${i} 行宽 ${w} ≠ ${st.W}`); }
    else passes++;
  });
  for (const h of f.hits) {
    if (h.x1 < 1 || h.x2 > st.W || h.y1 < 1 || h.y2 > st.H || h.x1 > h.x2) {
      failures++; console.log(`✗ ${label}: 非法命中区 ${JSON.stringify(h)}`);
    }
  }
  return f;
}

{
  // 基础帧：底部 5 行结构
  const st = baseState();
  const f = measureFrame(st, '基础帧');
  const top = st.H - R.DOCK_H; // 0-based
  check(ANSI.stripAnsi(f.rows[top]).startsWith('╭─ ▌APICODE '), '上边框含 ▌APICODE 字标');
  check(ANSI.stripAnsi(f.rows[top]).endsWith('╮'), '上边框右端封口');
  const inputPlain = ANSI.stripAnsi(f.rows[top + 1]);
  check(inputPlain.includes('abc'), '输入行含文本 abc');
  check(inputPlain.startsWith('│ > '), '输入行前缀 │ >');
  check(ANSI.stripAnsi(f.rows[top + 2]).startsWith('╰') && ANSI.stripAnsi(f.rows[top + 2]).endsWith('╯'), '下边框');
  const statsPlain = ANSI.stripAnsi(f.rows[top + 3]);
  check(statsPlain.includes('会话: 1,234 tokens ($0.0123)'), '输入框下方固定会话统计条');
  check(!statsPlain.includes('总计'), '统计条不含跨会话总计');
  const statsRaw = f.rows[top + 3];
  check(statsRaw.includes('38;2;122;131;148') && !statsRaw.includes('48;2;156;163;175'), '统计条为灰色字体、无高亮底色');
  const statusPlain = ANSI.stripAnsi(f.rows[top + 4]);
  check(statusPlain.includes('model: gpt-4o') && statusPlain.includes('style: Code 模式') && statusPlain.includes('help') && statusPlain.includes('clear'), '状态栏 chips');
  check(!statusPlain.includes('tok '), '状态栏不再重复显示 tok 统计');
  // 命中区：input / chip
  const hitKinds = f.hits.map(h => h.kind);
  check(hitKinds.includes('input'), '有 input 命中区');
  check(f.hits.filter(h => h.kind === 'chip').length === 4, '4 个 chip 命中区');
  const chipHelp = f.hits.find(h => h.kind === 'chip' && h.payload === 'help');
  check(chipHelp && chipHelp.y1 === st.H, 'chip 位于最后一行');
  check(chipHelp && colSlice(statusPlain, chipHelp.x1, chipHelp.x2).trim() === 'help', 'help chip 命中区列对齐');
  // 输入框命中区覆盖文本列 5..W-2
  const inHit = f.hits.find(h => h.kind === 'input');
  eq(inHit.x1, 5, 'input x1 = 5'); eq(inHit.x2, st.W - 2, 'input x2 = W-2');
  eq(inHit.y1, top + 2, 'input y = 输入行');
}

{
  // 多尺寸 × 动画相位：每行严格 W 列、不抛异常
  const sizes = [[40, 10], [60, 16], [80, 24], [120, 40], [200, 60]];
  for (const [W, H] of sizes) {
    for (const t of [0, 0.13, 0.5, 1.2, 3.5, 10]) {
      for (const animate of [true, false]) {
        const st = baseState({
          W, H, now: 1000 + t * 1000, animate,
          tlines: Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 行：这是一条比较长的对话内容，用来测试自动折行是否稳定 abcdefghijklmnopqrstuvwxyz ${i}`),
          input: { text: '你好，世界！hello world 这是一段很长的输入', caret: 12, scrollCol: 0 },
          activity: t % 1
        });
        measureFrame(st, `尺寸 ${W}x${H} t=${t} anim=${animate}`);
      }
    }
  }
}

{
  // 忙碌态：输入行显示 spinner + Esc 中断，没有 input 命中区
  const st = baseState({ busy: { label: '思考中', elapsed: '1.2' } });
  const f = measureFrame(st, '忙碌帧');
  const plain = ANSI.stripAnsi(f.rows[st.H - R.DOCK_H + 1]);
  check(plain.includes('思考中 1.2s') && plain.includes('Esc 中断'), '忙碌行文案');
  check(!f.hits.some(h => h.kind === 'input'), '忙碌时无 input 命中区');
  const statusPlain = ANSI.stripAnsi(f.rows[st.H - 1]);
  check(statusPlain.includes('Esc 中断'), '状态栏忙碌提示');
}

{
  // 候选面板：可见窗口、提示行、命中行号
  const items = Array.from({ length: 30 }, (_, i) => ({ type: 'cmd', cmd: `/cmd${i}`, desc: `命令 ${i}` }));
  const st = baseState({
    panel: {
      items, sel: 10, win: 6, bodyRows: 5, hint: '', query: 'c', total: 30,
      pendingNames: [], loadedNames: [], reveal: 1, selPosAbs: 10, hoverIndex: -1, mode: 'slash'
    }
  });
  const f = measureFrame(st, '面板帧');
  const dockTop = st.H - R.DOCK_H; // 0-based
  const panelTop = dockTop - 6;    // bodyRows+1 行
  const plainTop = ANSI.stripAnsi(f.rows[panelTop]);
  check(plainTop.includes('/cmd6'), '面板从 win 开始显示');
  check(ANSI.stripAnsi(f.rows[dockTop - 1]).includes('第 11/30 项'), '提示行显示选中位置');
  const itemHits = f.hits.filter(h => h.kind === 'panel-item');
  eq(itemHits.length, 5, '5 个面板条目命中区');
  eq(itemHits[0].payload, 6, '首个命中条目下标 = win');
  eq(itemHits[0].y1, panelTop + 1, '命中行号 = 1-based');
  // 高亮行的背景色应当是 accent 混色（用 ANSI 背景序列存在的近似判断：含 48;2; 且含 ff）
  check(f.rows[panelTop + 4].includes('\x1b[48;2;'), '选中行带背景色');
  // reveal=0.3 时画出的行数变少（不抛异常、不超宽）
  const st2 = baseState({ panel: Object.assign({}, st.panel, { reveal: 0.3 }) });
  measureFrame(st2, '面板展开中');
}

{
  // 确认卡片：按钮命中区与位置
  const st = baseState({
    confirm: { name: 'write_file', previewLines: ['line1', 'line2', 'line3'], focus: 0, hover: -1 }
  });
  const f = measureFrame(st, '确认帧');
  const btns = f.hits.filter(h => h.kind === 'confirm-btn');
  eq(btns.length, 4, '4 个确认按钮');
  eq(btns.map(b => b.payload).join(','), 'y,n,a,s', '按钮 id 顺序');
  check(btns[0].x1 < btns[1].x1 && btns[1].x1 < btns[2].x1, '按钮从左到右');
  const plainBtn = ANSI.stripAnsi(f.rows[btns[0].y1 - 1]);
  check(colSlice(plainBtn, btns[0].x1, btns[0].x2) === '[ 允许 y ]', '按钮文字与命中区对齐');
  check(colSlice(plainBtn, btns[1].x1, btns[1].x2) === '[ 拒绝 n ]', '拒绝按钮对齐');
  const titleRow = ANSI.stripAnsi(f.rows[btns[0].y1 - 5]);
  check(titleRow.includes('write_file'), '确认卡片显示工具名');
  // 极小终端：预览压缩后仍能显示按钮
  const small = baseState({ W: 40, H: 10, confirm: { name: 'x', previewLines: ['1', '2', '3'], focus: 0, hover: -1 } });
  const fs = measureFrame(small, '小终端确认帧');
  check(fs.hits.some(h => h.kind === 'confirm-btn'), '小终端仍有确认按钮');
}

{
  // 滚动后的正文视口 + 状态栏滚动提示
  const lines = Array.from({ length: 100 }, (_, i) => `line-${i}`);
  const st = baseState({ tlines: lines, scroll: 5 });
  const f = measureFrame(st, '滚动帧');
  const viewH = st.H - R.DOCK_H;
  const end = 100 - 5;
  check(ANSI.stripAnsi(f.rows[0]).includes(`line-${end - viewH}`), '滚动后视口起始行正确');
  check(ANSI.stripAnsi(f.rows[viewH - 1]).includes(`line-${end - 1}`), '滚动后视口末行正确');
  check(ANSI.stripAnsi(f.rows[st.H - 1]).includes('PgDn 回到底部'), '状态栏滚动提示');
}

{
  // 颜色等级 0（NO_COLOR）：仍不超宽、无 ANSI
  ANSI.setColorLevel(0);
  const f = measureFrame(baseState(), '无色帧');
  check(f.rows.every(r => !r.includes('\x1b')), '无色等级不输出转义');
  ANSI.setColorLevel(3);
}

// ═══════════════════════ C2. 控制器（假终端） ═══════════════════════
(async () => {
function makeHarness(opts = {}) {
  const term = new EventEmitter();
  term.width = opts.width || 80;
  term.height = opts.height || 24;
  term.grabs = [];
  term.grabInput = (o) => { term.grabs.push(o); };
  term.clear = () => {};
  term.cyan = () => {};
  const chunks = [];
  const out = { write: (s) => { chunks.push(s); } };
  const calls = { submit: [], accept: [], abort: 0 };
  let exits = [];
  const config = { model: 'gpt-4o', style: 'code', skills: [] };
  const ui = new REPLDockUI(config, {
    term, out, exit: (c) => exits.push(c),
    animate: opts.animate === true,
    commands: [
      { cmd: '/help', desc: '帮助' }, { cmd: '/clear', desc: '清空' },
      { cmd: '/model', desc: '模型' }, { cmd: '/style', desc: '风格' }
    ],
    skills: () => [{ name: 'skill-a', description: '技能甲' }, { name: 'skill-b', description: '技能乙' }],
    pendingNames: () => [], loadedNames: () => [],
    onSubmit: (t) => { calls.submit.push(t); },
    onAbort: () => { calls.abort++; },
    onAcceptItem: (it) => { calls.accept.push(it); if (it.type === 'cmd') ui.inputBuffer = it.cmd; else if (it.type === 'skill') ui.inputBuffer = ''; }
  });
  const key = (name, data) => term.emit('key', name, [name], data || {});
  const type = (s) => { for (const ch of s) key(ch, { isCharacter: true, codepoint: ch.codePointAt(0) }); ui._renderNow(); };
  const mouse = (name, x, y) => term.emit('mouse', name, { x, y });
  ui.init();
  ui._lastRows = null; // 便于按需重绘
  ui._renderNow();
  return { ui, term, out, chunks, calls, key, type, mouse, config, exits: () => exits };
}

{
  // 初始化 / 清理
  const h = makeHarness();
  check(h.term.grabs.some(g => g && g.mouse === 'motion'), 'init 开启鼠标 motion 上报');
  check(h.chunks.some(s => s.includes('\x1b[?1049h')), 'init 进入备用屏');
  check(h.chunks.some(s => s.includes('\x1b[?25l')), 'init 隐藏硬件光标');
  h.ui.cleanup();
  const joined = h.chunks.join('');
  check(joined.includes('\x1b[?25h'), 'cleanup 恢复光标');
  check(joined.includes('\x1b[?1049l'), 'cleanup 离开备用屏');
  check(h.term.grabs[h.term.grabs.length - 1] === false, 'cleanup 关闭 grabInput');
  // 幂等
  h.ui.cleanup();
  check(true, 'cleanup 幂等不抛错');
}

{
  // 打字 + 方向键编辑 + 回车提交
  const h = makeHarness();
  h.type('hello');
  eq(h.ui.input.text, 'hello', '打字进入输入模型');
  check(h.ui._lastRows.some(r => ANSI.stripAnsi(r).includes('hello')), '输入框帧里出现文本');
  h.key('LEFT'); h.key('LEFT');
  eq(h.ui.input.caret, 3, '← ← 光标移到 3');
  h.type('X');
  eq(h.ui.input.text, 'helXlo', '光标处插入');
  h.key('HOME'); h.type('>');
  eq(h.ui.input.text, '>helXlo', 'Home 后行首插入');
  h.key('END'); h.key('BACKSPACE');
  eq(h.ui.input.text, '>helXl', 'End 后 Backspace 删末尾');
  h.key('ENTER');
  eq(h.calls.submit.length, 1, '回车触发 onSubmit');
  eq(h.calls.submit[0], '>helXl', '提交文本正确');
  eq(h.ui.input.text, '', '提交后输入框清空');
  // 历史：↑ 调回
  h.key('UP');
  eq(h.ui.input.text, '>helXl', '↑ 调出历史');
  h.key('DOWN');
  eq(h.ui.input.text, '', '↓ 回到空草稿');
  // Ctrl+W / Ctrl+K / Ctrl+U
  h.type('foo bar'); h.key('CTRL_W');
  eq(h.ui.input.text, 'foo ', 'Ctrl+W 删除上一个词');
  h.key('CTRL_U');
  eq(h.ui.input.text, '', 'Ctrl+U 删到行首');
  h.ui.cleanup();
}

{
  // 鼠标点击输入框定位光标（含中文宽字符）
  const h = makeHarness();
  h.type('a中b');
  const inHit = h.ui._lastHits.find(x => x.kind === 'input');
  const rowY = inHit.y1;
  // 点击列：'a'(0) '中'(1,2) 'b'(3)
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', inHit.x1 + 0, rowY);   // 第 0 列 → 光标 0
  eq(h.ui.input.caret, 0, '点击行首 → 光标 0');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', inHit.x1 + 1, rowY);   // '中' 左半 → 光标 1
  eq(h.ui.input.caret, 1, '点击中文左半 → 光标 1');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', inHit.x1 + 3, rowY);   // '中' 后（b 前）→ 光标 2
  eq(h.ui.input.caret, 2, '点击中文后 → 光标 2');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', inHit.x2, rowY);       // 行尾 → 光标末尾
  eq(h.ui.input.caret, 3, '点击行尾 → 光标末尾');
  h.type('!');
  eq(h.ui.input.text, 'a中b!', '点击定位后输入插入在末尾');
  // 点击上边框 → 光标回到行尾
  h.key('HOME');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', 10, rowY - 1);
  eq(h.ui.input.caret, h.ui.input.text.length, '点击边框 → 光标回行尾');
  h.ui.cleanup();
}

{
  // 输入框水平滚动 + 点击定位（长文本）
  const h = makeHarness({ width: 40 });
  h.type('0123456789abcdefghijklmnopqrstuvwxyz'); // 36 字符，fieldW=34
  const inHit = h.ui._lastHits.find(x => x.kind === 'input');
  check(h.ui.inputScroll > 0, '长输入自动水平滚动');
  // 点击可见区第 2 列 → 光标 = scroll + 1 对应的边界
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', inHit.x1 + 1, inHit.y1);
  const expect = IM.caretFromVisual(h.ui.input.text, h.ui.inputScroll + 1);
  eq(h.ui.input.caret, expect, '滚动后点击列映射正确');
  h.ui.cleanup();
}

{
  // 思考链：默认折叠成一行摘要，点击展开 / 收起；流式中也能点开
  const h = makeHarness({ height: 14 });
  const plainAll = () => h.ui._lastRows.map(r => ANSI.stripAnsi(r)).join('\n');
  h.ui.streamReasoning('第一行思考');
  h.ui.streamReasoning('\n第二行思考');
  h.ui.endReasoning();
  h.ui.stream('正文回答');
  h.ui._renderNow();
  check(plainAll().includes('思考过程 · 2 行') && plainAll().includes('点击展开'), '思考链折叠为摘要行');
  check(!plainAll().includes('第一行思考'), '折叠时不显示思考内容');
  check(plainAll().includes('正文回答'), '正文正常显示');
  const hit = h.ui._lastHits.find(x => x.kind === 'reasoning-toggle');
  check(!!hit, '摘要行有可点击命中区');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', hit.x1 + 2, hit.y1);
  h.ui._renderNow();
  check(plainAll().includes('第一行思考') && plainAll().includes('第二行思考'), '点击后展开显示思考内容');
  check(plainAll().includes('点击收起'), '展开后提示点击收起');
  const hit2 = h.ui._lastHits.find(x => x.kind === 'reasoning-toggle');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', hit2.x1 + 2, hit2.y1);
  h.ui._renderNow();
  check(!plainAll().includes('第一行思考'), '再次点击收起');
  check(plainAll().includes('点击展开'), '收起后恢复提示');

  // 流式思考中（busy）：摘要显示「思考中」，仍可点击展开实时内容
  const h2 = makeHarness({ height: 14 });
  h2.ui.setBusy(true, '思考中');
  h2.ui.streamReasoning('实时思考内容');
  h2.ui._renderNow();
  const p2 = () => h2.ui._lastRows.map(r => ANSI.stripAnsi(r)).join('\n');
  check(p2().includes('思考中 · 1 行'), '流式思考中摘要文案');
  check(!p2().includes('实时思考内容'), '流式思考中默认隐藏内容');
  const hb = h2.ui._lastHits.find(x => x.kind === 'reasoning-toggle');
  check(!!hb, '流式中摘要行可点击');
  h2.mouse('MOUSE_LEFT_BUTTON_PRESSED', hb.x1 + 1, hb.y1);
  h2.ui._renderNow();
  check(p2().includes('实时思考内容'), '流式中点击可展开');
  h2.ui.setBusy(false);
  h2.ui.cleanup();

  // 空推理不留摘要；print / endStream 自动收尾
  const h3 = makeHarness();
  h3.ui.streamReasoning('   \n');
  h3.ui.endReasoning();
  h3.ui._renderNow();
  check(!h3.ui._wrapped.some(r => ANSI.stripAnsi(r).includes('思考过程')), '空推理不留摘要');
  h3.ui.streamReasoning('先想一下');
  h3.ui.print('工具输出');
  h3.ui._renderNow();
  check(h3.ui._wrapped.some(r => ANSI.stripAnsi(r).includes('思考过程 · 1 行')), 'print 自动收尾思考块');
  check(h3.ui._blocks.size === 1, '连续推理片段合并为一个块');
  h3.ui.cleanup();
  h.ui.cleanup();
}

{
  // 斜杠面板：/ 打开、↓ 选择、鼠标点击条目、Esc 收起
  const h = makeHarness();
  h.type('/');
  check(h.ui.panel.items.length === 6, '/ 打开命令面板（4 个命令 + 2 个技能）');
  const f = R.renderFrame({
    W: 80, H: 24, now: 0, t0: 0, animate: false,
    tlines: h.ui._wrapped, scroll: 0,
    input: { text: '/', caret: 1, scrollCol: 0 }, placeholder: '', busy: null,
    activity: 0, caretVisible: true, panel: null, confirm: null, chipsHover: {},
    status: { model: 'gpt-4o', styleName: 'Code 模式', sessionTokens: '0', sessionCost: '0.0000' }
  });
  void f;
  h.ui._renderNow();
  const itemHits = h.ui._lastHits.filter(x => x.kind === 'panel-item');
  eq(itemHits.length, 6, '面板 6 个可点击条目');
  h.key('DOWN');
  eq(h.ui.panel.sel, 1, '↓ 选中第 2 项');
  // 鼠标点第 3 项（/model）→ 触发 onAcceptItem
  const hit3 = itemHits.find(x => x.payload === 2);
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', hit3.x1 + 2, hit3.y1);
  eq(h.calls.accept.length, 1, '点击面板条目触发接受');
  eq(h.calls.accept[0].cmd, '/model', '点击的是第 3 项 /model');
  eq(h.ui.input.text, '/model', '命令条目被填入输入框');
  check(h.ui.panel.items.length === 0, '接受后面板收起');
  // 再回车 → 提交完整命令
  h.key('ENTER');
  eq(h.calls.submit[h.calls.submit.length - 1], '/model', '完整命令回车提交');
  // 技能条目：输入 '/' 后用 Down 选到技能
  h.type('/');
  for (let i = 0; i < 4; i++) h.key('DOWN');
  eq(h.ui.panel.sel, 4, '选中第一个技能');
  h.key('ENTER');
  eq(h.calls.accept[h.calls.accept.length - 1].type, 'skill', '回车接受技能条目');
  eq(h.ui.input.text, '', '接受技能后输入清空');
  // Esc 收起
  h.type('/');
  check(h.ui.panel.items.length > 0, '重新打开面板');
  h.key('ESCAPE');
  eq(h.ui.panel.items.length, 0, 'Esc 收起面板');
  eq(h.ui.input.text, '/', 'Esc 不清空输入');
  h.type('h');
  check(h.ui.panel.items.length > 0, '继续输入后重新出现面板');
  h.ui.cleanup();
}

{
  // 状态栏点击：help / clear
  const h = makeHarness();
  const chip = (id) => h.ui._lastHits.find(x => x.kind === 'chip' && x.payload === id);
  const help = chip('help');
  h.mouse('MOUSE_MOTION', help.x1, help.y1);
  h.ui._renderNow();
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', help.x1, help.y1);
  eq(h.calls.submit[h.calls.submit.length - 1], '/help', '点击 help → 提交 /help');
  const clear = chip('clear');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', clear.x1, clear.y1);
  eq(h.calls.submit[h.calls.submit.length - 1], '/clear', '点击 clear → 提交 /clear');
  h.ui.cleanup();
}

{
  // 二级选择面板 pick()：回车 / 点击 / 数字 / Esc
  const h = makeHarness();
  const items = [
    { type: 'choice', id: 'a', label: 'A', desc: '甲' },
    { type: 'choice', id: 'b', label: 'B', desc: '乙' },
    { type: 'choice', id: 'c', label: 'C', desc: '丙' }
  ];
  const p1 = h.ui.pick(items, '选择');
  h.ui._renderNow();
  h.key('DOWN');
  h.key('ENTER');
  const r1 = await p1;
  eq(r1 && r1.id, 'b', 'pick：↓ Enter 选中 B');
  const p2 = h.ui.pick(items, '选择');
  h.ui._renderNow();
  const hits = h.ui._lastHits.filter(x => x.kind === 'panel-item');
  const hitC = hits.find(x => x.payload === 2);
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', hitC.x1 + 1, hitC.y1);
  const r2 = await p2;
  eq(r2 && r2.id, 'c', 'pick：鼠标点击选中 C');
  const p3 = h.ui.pick(items, '选择');
  h.ui._renderNow();
  h.key('ESCAPE');
  eq(await p3, null, 'pick：Esc 取消返回 null');
  const p4 = h.ui.pick(items, '选择');
  h.ui._renderNow();
  h.type('2');
  eq((await p4).id, 'b', 'pick：数字 2 直接选中 B');
  const p5 = h.ui.pick(items, '选择');
  h.ui._renderNow();
  h.type('x');
  eq(await p5, null, 'pick：其他字符取消选择');
  eq(h.ui.input.text, 'x', '取消后字符进入输入框');
  h.ui.cleanup();
}

{
  // 确认卡片：键 y / n / a、→ Enter、鼠标点击
  const h = makeHarness();
  const show = () => { h.ui._renderNow(); return h.ui._lastHits.filter(x => x.kind === 'confirm-btn'); };
  const c1 = h.ui.confirm({ name: 'write_file', preview: 'a\nb\nc\nd' });
  let btns = show();
  eq(btns.length, 4, '确认卡片 4 个按钮');
  h.key('y', { isCharacter: true, codepoint: 121 });
  eq(await c1, 'y', '按 y → 允许');
  const c2 = h.ui.confirm({ name: 'run_shell', preview: 'rm -rf x' });
  show();
  h.key('n', { isCharacter: true, codepoint: 110 });
  eq(await c2, 'n', '按 n → 拒绝');
  const c3 = h.ui.confirm({ name: 'edit_file', preview: 'x' });
  show();
  h.key('RIGHT'); h.key('RIGHT'); h.key('ENTER');
  eq(await c3, 'a', '→ → Enter → 全部同意');
  const c4 = h.ui.confirm({ name: 'edit_file', preview: 'x' });
  btns = show();
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', btns[1].x1 + 1, btns[1].y1);
  eq(await c4, 'n', '点击「拒绝」按钮 → n');
  const c5 = h.ui.confirm({ name: 'edit_file', preview: 'x' });
  show();
  h.key('ESCAPE');
  eq(await c5, 'n', 'Esc → 拒绝');
  h.ui.cleanup();
}

{
  // 忙碌：ESC 触发 onAbort，其他按键被忽略；滚轮仍可滚动正文
  const h = makeHarness({ width: 60, height: 12 });
  for (let i = 0; i < 40; i++) h.ui.print(`line ${i}`);
  h.ui._renderNow();
  h.ui.setBusy(true, '思考中');
  h.ui._renderNow();
  h.type('zzz');
  eq(h.ui.input.text, '', '忙碌时普通输入被忽略');
  h.key('ESCAPE');
  eq(h.calls.abort, 1, '忙碌时 Esc 触发 onAbort');
  const before = h.ui.scroll;
  h.mouse('MOUSE_WHEEL_UP', 5, 3);
  check(h.ui.scroll > before, '滚轮上滚增加 scroll');
  h.ui._renderNow();
  check(h.ui._lastRows.some(r => ANSI.stripAnsi(r).includes('line')), '滚轮后仍显示正文');
  const s1 = h.ui.scroll;
  h.mouse('MOUSE_WHEEL_DOWN', 5, 3);
  check(h.ui.scroll < s1, '滚轮下滚减少 scroll');
  h.ui.setBusy(false);
  h.ui.cleanup();
}

{
  // PgUp / PgDn 键盘滚动
  const h = makeHarness({ width: 60, height: 12 });
  for (let i = 0; i < 40; i++) h.ui.print(`line ${i}`);
  h.ui._renderNow();
  h.key('PAGE_UP');
  check(h.ui.scroll > 0, 'PgUp 向上翻页（scroll 增加）');
  const up = h.ui.scroll;
  h.key('PAGE_DOWN');
  check(h.ui.scroll < up, 'PgDn 向下翻页（scroll 减少）');
  h.ui.cleanup();
}

{
  // 面板打开时滚轮在面板上 = 移动选中项
  const h = makeHarness();
  h.type('/');
  h.ui._renderNow();
  const hit = h.ui._lastHits.find(x => x.kind === 'panel-item' && x.payload === 0);
  h.mouse('MOUSE_WHEEL_DOWN', hit.x1 + 2, hit.y1);
  eq(h.ui.panel.sel, 1, '面板上滚轮下 → 选中下一项');
  h.mouse('MOUSE_WHEEL_UP', hit.x1 + 2, hit.y1);
  eq(h.ui.panel.sel, 0, '面板上滚轮上 → 选中上一项');
  h.ui.cleanup();
}

{
  // 流式输出 + 折行 + 滚动锚定
  const h = makeHarness({ width: 40, height: 14 });
  h.ui.print('开头');
  h.ui.stream('你好，');
  h.ui.stream('世界！这是一段流式输出的很长的中文内容，需要自动折行。');
  h.ui.stream('\n第二段 \x1b[36m青色文字\x1b[39m');
  h.ui.endStream();
  h.ui.print('尾行');
  h.ui._renderNow();
  check(h.ui._wrapped.every(l => ANSI.visWidth(l) <= 40), '流式折行每行 ≤ 宽度');
  check(h.ui._wrapped.some(l => ANSI.stripAnsi(l).includes('第二段')), '流式换行产生新行');
  check(h.ui._lastRows.some(r => ANSI.stripAnsi(r).includes('尾行')), '最新内容显示在底部');
  // 往上翻后新内容进来不跳走
  h.ui.scroll = 3;
  const anchorEnd = h.ui._wrapped.length - h.ui.scroll;
  h.ui.print('新的一行进来');
  eq(h.ui._wrapped.length - h.ui.scroll, anchorEnd, '翻看历史时新内容不顶走视口');
  h.ui.cleanup();
}

{
  // 尺寸变化：重排、滚动夹紧、不抛异常
  const h = makeHarness();
  for (let i = 0; i < 30; i++) h.ui.print('很长的一行内容 '.repeat(4) + i);
  h.ui._renderNow();
  h.term.width = 50; h.term.height = 14;
  h.term.emit('resize');
  check(h.ui._lastRows && h.ui._lastRows.length === 14, 'resize 后行数跟随新高度');
  check(h.ui._lastRows.every(r => ANSI.visWidth(r) === 50), 'resize 后每行 = 新宽度');
  h.term.width = 100; h.term.height = 30;
  h.term.emit('resize');
  check(h.ui._lastRows.every(r => ANSI.visWidth(r) === 100), '再次 resize 仍严格对齐');
  h.ui.cleanup();
}

{
  // 差分刷新：空闲帧重复渲染不重复写终端
  const h = makeHarness();
  h.chunks.length = 0;
  h.ui._renderNow();
  const n1 = h.chunks.length;
  h.ui._renderNow();
  const n2 = h.chunks.length;
  eq(n2, n1, '无变化时二次渲染不写输出');
  // 只改一行（打字机光标）→ 只写少量
  h.type('a');
  h.chunks.length = 0;
  h.ui._renderNow();
  const written = h.chunks.join('');
  check(written.length < 4000, '单次击键只重写变化的行', `wrote ${written.length}`);
  h.ui.cleanup();
}

{
  // 思考强度：注册表 + Agent 请求参数（OpenAI reasoning_effort / Anthropic thinking）+ 400 兜底
  const Reasoning = require(path.join(__dirname, 'src', 'reasoning.js'));
  const Agent = require(path.join(__dirname, 'src', 'agent.js'));
  eq(Reasoning.normalizeReasoningEffort('HIGH'), 'high', '思考强度大小写归一');
  eq(Reasoning.normalizeReasoningEffort('weird'), 'off', '未知思考强度回退 off');
  eq(Reasoning.nextReasoningLevel('off'), 'low', '思考强度下一档');
  const mk = (type, effort) => new Agent({ type, baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm', reasoningEffort: effort });
  const fakeStream = async function* () { yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }; };
  const a = mk('openai', 'high');
  let captured = null;
  a.client = { chat: { completions: { create: async (opts) => { captured = opts; return fakeStream(); } } } };
  await a.run('hi', {});
  eq(captured.reasoning_effort, 'high', 'OpenAI 带 reasoning_effort');
  const a2 = mk('openai', 'max');
  let cap2 = null;
  a2.client = { chat: { completions: { create: async (opts) => { cap2 = opts; return fakeStream(); } } } };
  await a2.run('hi', {});
  eq(cap2.reasoning_effort, 'xhigh', '旧值 max 归到 xhigh 并透传');
  eq(Reasoning.normalizeReasoningEffort('xhigh'), 'xhigh', 'xhigh 档位存在');
  eq(Reasoning.REASONING_LEVELS[Reasoning.REASONING_LEVELS.length - 1], 'xhigh', '最高档是 xhigh');
  const a3 = mk('openai', 'off');
  let cap3 = null;
  a3.client = { chat: { completions: { create: async (opts) => { cap3 = opts; return fakeStream(); } } } };
  await a3.run('hi', {});
  eq(cap3.reasoning_effort, undefined, 'off 不带 reasoning_effort');
  // 400 兜底重试
  const b = mk('openai', 'medium');
  const calls = [];
  b.client = { chat: { completions: { create: async (opts) => { calls.push(Object.assign({}, opts)); if (opts.reasoning_effort) { const e = new Error('Unknown parameter: reasoning_effort'); e.status = 400; throw e; } return fakeStream(); } } } };
  await b.run('hi', {});
  eq(calls.length, 2, '400 时去掉思考参数重试');
  eq(calls[1].reasoning_effort, undefined, '重试请求不带 reasoning_effort');
  // Anthropic thinking
  const c = mk('anthropic', 'low');
  let acap = null;
  c.client = { messages: { create: async (opts) => { acap = opts; return { content: [{ type: 'thinking', thinking: '先想一想' }, { type: 'text', text: '答' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } } };
  let seen = '';
  await c.run('hi', { onReasoning: (t) => { seen += t; } });
  check(acap.thinking && acap.thinking.type === 'enabled' && acap.thinking.budget_tokens === 1024, 'Anthropic 带 thinking 预算');
  check(seen.includes('先想一想'), 'Anthropic thinking 块回调 onReasoning');
  const c2 = mk('anthropic', 'off');
  let acap2 = null;
  c2.client = { messages: { create: async (opts) => { acap2 = opts; return { content: [{ type: 'text', text: '答' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } } };
  await c2.run('hi', {});
  eq(acap2.thinking, undefined, 'Anthropic off 不带 thinking');
}

{
  // 拖拽文件：路径规范化（引号 / PowerShell & / file:// URI / 不存在的路径不替换）+ UI 提交
  const fs = require('fs');
  const os = require('os');
  const FD = require(path.join(__dirname, 'src', 'file-drop.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-drop-'));
  const f1 = path.join(dir, 'a b.txt');
  const f2 = path.join(dir, 'c.txt');
  fs.writeFileSync(f1, 'hi');
  fs.writeFileSync(f2, 'yo');
  const r1 = FD.normalizeDroppedText(`"${f1}"`, { cwd: dir });
  eq(r1.paths.length, 1, '引号路径识别');
  check(r1.text.startsWith('"') && r1.text.includes('a b.txt'), '含空格路径加引号');
  const r2 = FD.normalizeDroppedText(`& '${f2}' 帮我看看`, { cwd: dir });
  eq(r2.paths[0], f2, 'PowerShell & 路径识别');
  check(r2.text.includes('帮我看看'), '其他文字保留');
  const uri = 'file:///' + f2.replace(/\\/g, '/');
  const r3 = FD.normalizeDroppedText(uri, { cwd: dir });
  eq(r3.paths[0], f2, 'file:// URI 识别');
  const r4 = FD.normalizeDroppedText('"not-exist-xyz.txt" 普通文字', { cwd: dir });
  eq(r4.paths.length, 0, '不存在路径不替换');
  const h = makeHarness();
  h.type(`"${f1}"`);
  h.key('ENTER');
  const sub = h.calls.submit[h.calls.submit.length - 1];
  eq(sub, FD.quotePath(f1), '拖入文件路径提交时规范化');
  h.ui.cleanup();
  fs.rmSync(dir, { recursive: true, force: true });
}

{
  // 思考强度 chip：状态栏显示 / 点击提交 /think / off 隐藏
  const h = makeHarness();
  h.ui.setReasoningEffort('high');
  h.ui._renderNow();
  const lastRow = () => ANSI.stripAnsi(h.ui._lastRows[h.ui._lastRows.length - 1]);
  check(lastRow().includes('think: high'), '状态栏显示 think chip');
  const chip = h.ui._lastHits.find(x => x.kind === 'chip' && x.payload === 'think');
  check(!!chip, 'think chip 有命中区');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', chip.x1 + 1, chip.y1);
  eq(h.calls.submit[h.calls.submit.length - 1], '/think', '点击 think chip 提交 /think');
  h.ui.setReasoningEffort('off');
  h.ui._renderNow();
  check(!lastRow().includes('think:'), 'off 时不显示 think chip');
  h.ui.cleanup();
}


{
  // 思考强度浮层：渲染（含 xhigh）/ 方向键切换 / 回车确认 / Esc 取消 / 鼠标点击 / 每行不超宽
  const Reasoning = require(path.join(__dirname, 'src', 'reasoning.js'));
  const levels = Reasoning.listReasoningLevels();
  const h = makeHarness();
  let picked = null;
  const p = h.ui.pickEffort(levels, 'high').then(it => { picked = it; });
  h.ui._renderNow();
  const rows = h.ui._lastRows.map(r => ANSI.stripAnsi(r));
  rows.forEach((r, i) => check(ANSI.visWidth(h.ui._lastRows[i]) === h.ui._termWidth(), `浮层第 ${i + 1} 行宽 = W`));
  const plain = rows.join('\n');
  check(plain.includes('思考强度'), '浮层显示标题');
  check(plain.includes('xhigh'), '浮层列出 xhigh');
  check(plain.includes('off') && plain.includes('low') && plain.includes('medium') && plain.includes('high'), '浮层列出全部档位');
  eq(h.ui.effortState.sel, 3, '打开时选中当前档 high');
  check(h.ui._lastHits.some(x => x.kind === 'effort-item' && x.payload === 4), 'xhigh 档有可点击命中区');
  h.key('RIGHT');
  eq(h.ui.effortState.sel, 4, '→ 调到 xhigh');
  h.ui._renderNow();
  check(ANSI.stripAnsi(h.ui._lastRows.join('\n')).includes('100%'), '最高档仪表显示 100%');
  h.key('ENTER');
  await p;
  eq(picked && picked.id, 'xhigh', '回车返回选中 xhigh');
  eq(h.ui.effortState, null, '确认后浮层关闭');
  // Esc 取消
  const p2 = h.ui.pickEffort(levels, 'low');
  h.key('ESCAPE');
  eq(await p2, null, 'Esc 取消返回 null');
  // 数字直选 + 鼠标点击
  const p3 = h.ui.pickEffort(levels, 'off');
  h.key('4', { isCharacter: true, codepoint: 52 });
  eq((await p3).id, 'high', '数字 4 直选 high');
  const p4 = h.ui.pickEffort(levels, 'off');
  h.ui._renderNow();
  const hit = h.ui._lastHits.find(x => x.kind === 'effort-item' && x.payload === 2);
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', hit.x1, hit.y1);
  eq((await p4).id, 'medium', '点击档位直接选中');
  // 窄终端也不超宽
  const hs = makeHarness({ width: 46, height: 16 });
  const p5 = hs.ui.pickEffort(levels, 'medium');
  hs.ui._renderNow();
  hs.ui._lastRows.forEach((r, i) => check(ANSI.visWidth(r) === hs.ui._termWidth(), `窄浮层第 ${i + 1} 行不超宽`));
  hs.key('ESCAPE');
  await p5;
  h.ui.cleanup();
  hs.ui.cleanup();
}

{
  // 历史会话：保存 / 列表 / 读取 / 标题截断 / 清理测试数据
  const fs = require('fs');
  const S = require(path.join(__dirname, 'src', 'sessions.js'));
  eq(S.makeTitle('  你好\n世界  '), '你好 世界', '标题压缩空白');
  check(S.makeTitle('x'.repeat(100)).endsWith('…'), '长标题截断加省略号');
  eq(S.normalizeDroppedText, undefined, 'sessions 不导出拖拽函数');
  const id = 'test-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const sess = {
    id, title: '测试会话', model: 'm', cwd: 'C:\\tmp',
    createdAt: Date.now(), updatedAt: Date.now(),
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }],
    display: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }]
  };
  eq(S.saveSession(sess), true, 'saveSession 成功');
  const loaded = S.loadSession(id);
  eq(loaded.title, '测试会话', 'loadSession 读回标题');
  eq(loaded.messages.length, 2, 'loadSession 读回 messages');
  const list = S.listSessions(50);
  check(list.some(x => x.id === id && x.turns === 1), 'listSessions 含新会话与轮数');
  const file = path.join(S.SESSION_DIR, id + '.json');
  try { fs.unlinkSync(file); } catch (e) { /* ignore */ }
  eq(S.loadSession(id), null, '删除后 loadSession 返回 null');
  eq(S.loadSession('../evil'), null, '非法 id 拒绝读取');
}

{
  // 拖拽 / 粘贴：bracketed paste 解析（整块 / 分片 / 普通输入转交 / 多文件 / 非文件文本）
  const fs = require('fs');
  const fd = fs;
  const os = require('os');
  const dir = fd.mkdtempSync(path.join(os.tmpdir(), 'api-paste-'));
  const f1 = path.join(dir, 'a b.txt');
  const f2 = path.join(dir, 'c.txt');
  fd.writeFileSync(f1, 'hi'); fd.writeFileSync(f2, 'yo');
  const h = makeHarness();
  const fwd = [];
  h.ui._origOnStdin = (buf) => { fwd.push(buf.toString('utf8')); };
  // 整块拖入文件（Windows Terminal 样式）
  h.ui._handleRawStdin(`\x1b[200~"${f1}"\x1b[201~`);
  eq(h.ui.input.text, '"' + f1 + '"', '整块拖入路径规范化后进入输入框');
  eq(fwd.join(''), '', '粘贴帧不转交 terminal-kit');
  h.ui.input.clear();
  // 非文件文本粘贴
  h.ui._handleRawStdin('\x1b[200~hello world\x1b[201~');
  eq(h.ui.input.text, 'hello world', '普通文本粘贴原样插入');
  h.ui.input.clear();
  // 跨 chunk 拆开的标记 + 多文件换行分隔
  h.ui._handleRawStdin('\x1b[20');
  h.ui._handleRawStdin(`0~"${f1}"\n"${f2}"\x1b[2`);
  eq(h.ui.input.text, '', '粘贴帧未收全前不插入');
  h.ui._handleRawStdin('01~');
  check(h.ui.input.text.includes(f1) && h.ui.input.text.includes(f2), '跨 chunk 多文件粘贴识别');
  h.ui.input.clear();
  // 普通按键数据原样转交 terminal-kit
  const rest = h.ui._handleRawStdin('ab\x1b[A');
  eq(rest.toString('utf8'), 'ab\x1b[A', '非粘贴字节原样转交');
  // 粘贴前后的普通字节分别转交
  const rest2 = h.ui._handleRawStdin(`x\x1b[200~"${f2}"\x1b[201~y`);
  eq(rest2.toString('utf8'), 'xy', '粘贴帧外字节原样转交');
  eq(h.ui.input.text, f2, '帧内文件路径插入（无空格不加引号）');
  h.ui.cleanup();
  fd.rmSync(dir, { recursive: true, force: true });
}


{
  // 剪贴板解析（Ctrl+V / /attach 的纯函数部分）
  const CB = require(path.join(__dirname, 'src', 'clipboard.js'));
  const f = CB.parseClipboardOutput('FILES\r\nC:\\a b\\x.txt\r\nD:\\y.txt\r\n');
  eq(f.type, 'files', '解析文件列表类型');
  eq(f.files.length, 2, '解析出两个文件');
  eq(f.files[0], 'C:\\a b\\x.txt', '文件路径保留空格');
  const t = CB.parseClipboardOutput('TEXT\r\nhello\r\nworld');
  eq(t.type, 'text', '解析文本类型');
  eq(t.text, 'hello\nworld', '文本保留换行');
  eq(CB.parseClipboardOutput('').type, 'empty', '空输出返回 empty');
  eq(CB.parseClipboardOutput('ERROR\r\nboom').message, 'boom', '错误消息解析');
  const h = makeHarness();
  check(typeof h.ui.pasteClipboard === 'function', 'dock UI 有 pasteClipboard');
  h.ui.cleanup();
}



{
  // 工具调用折叠块：默认隐藏参数/结果，只显示一行摘要，点击展开/收起（与思考链一致）
  const h = makeHarness();
  h.ui.startTool({ name: 'read_file', args: { path: 'src/a.js' } });
  h.ui._renderNow();
  const plain1 = ANSI.stripAnsi(h.ui._lastRows.join('\n'));
  check(plain1.includes('工具调用 · read_file'), '工具调用显示折叠摘要');
  check(plain1.includes('执行中'), '工具执行中显示状态');
  check(!plain1.includes('src/a.js'), '折叠时不显示参数内容');
  const hit = h.ui._lastHits.find(x => x.kind === 'reasoning-toggle');
  check(!!hit, '工具调用摘要行可点击');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', hit.x1 + 1, hit.y1);
  h.ui._renderNow();
  const plain2 = ANSI.stripAnsi(h.ui._lastRows.join('\n'));
  check(plain2.includes('参数：') && plain2.includes('src/a.js'), '展开后显示参数');
  h.ui.endTool({ name: 'read_file', result: 'line1\nline2' });
  h.ui._renderNow();
  const plain3 = ANSI.stripAnsi(h.ui._lastRows.join('\n'));
  check(plain3.includes('结果：') && plain3.includes('line1'), '结束后显示结果');
  h.mouse('MOUSE_LEFT_BUTTON_PRESSED', hit.x1 + 1, hit.y1);
  h.ui._renderNow();
  const plain4 = ANSI.stripAnsi(h.ui._lastRows.join('\n'));
  check(!plain4.includes('line1'), '再次点击收起结果');
  h.ui.cleanup();
}

{
  // 稳定性：截断自动续写 / 流式空闲超时 / run_shell 异步可中断不冻结
  const Agent = require(path.join(__dirname, 'src', 'agent.js'));
  const { executeTool } = require(path.join(__dirname, 'src', 'agent-tools.js'));
  const mk = (type, extra) => new Agent(Object.assign({ type, baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm' }, extra || {}));

  // OpenAI finish_reason=length 自动续写并拼接正文
  const a = mk('openai', {});
  const reqs = [];
  a.client = { chat: { completions: { create: async (opts) => {
    reqs.push(JSON.parse(JSON.stringify(opts.messages)));
    const n = reqs.length;
    return (async function* () {
      if (n === 1) yield { choices: [{ delta: { content: '前半段' }, finish_reason: 'length' }] };
      else yield { choices: [{ delta: { content: '后半段' }, finish_reason: 'stop' }] };
    })();
  } } } };
  const notices = [];
  const r1 = await a.run('写长文', { onNotice: (t) => notices.push(t) });
  eq(r1.content, '前半段后半段', 'OpenAI 截断自动续写并拼接正文');
  eq(reqs.length, 2, 'OpenAI 截断后自动发起第二次请求');
  check(notices.join('').includes('自动继续'), 'OpenAI 自动续写给出提示');
  check(reqs[1].some(m => m.role === 'user' && String(m.content).includes('继续')), 'OpenAI 续写请求带继续指令');

  // Anthropic stop_reason=max_tokens 自动续写
  const b = mk('anthropic', {});
  let bCalls = 0;
  b.client = { messages: { create: async () => {
    bCalls++;
    if (bCalls === 1) return { content: [{ type: 'text', text: 'AAA' }], stop_reason: 'max_tokens', usage: { input_tokens: 1, output_tokens: 1 } };
    return { content: [{ type: 'text', text: 'BBB' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
  } } };
  const r2 = await b.run('写长文', {});
  eq(r2.content, 'AAABBB', 'Anthropic 截断自动续写并拼接正文');
  eq(bCalls, 2, 'Anthropic 截断后自动发起第二次请求');

  // 流式空闲超时：不永远挂起
  const slow = mk('openai', { streamIdleMs: 40 });
  slow.client = { chat: { completions: { create: (opts) => (async function* () {
    await new Promise((resolve, reject) => {
      const onAbort = () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); };
      if (opts.signal && opts.signal.aborted) onAbort();
      else if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    });
  })() } } };
  let timeoutErr = null;
  const keepAlive = setInterval(() => {}, 1000);
  try { await slow.run('hi', {}); } catch (e) { timeoutErr = e; }
  clearInterval(keepAlive);
  check(timeoutErr && /超时/.test(timeoutErr.message), '流式空闲超时抛出明确错误');

  // run_shell 异步执行：不阻塞事件循环，支持中断
  const os = require('os');
  const fs = require('fs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-shell-'));
  let ticks = 0;
  const ticker = setInterval(() => { ticks++; }, 10);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 120);
  const sr = await executeTool('run_shell', { command: 'node -e "setTimeout(()=>{},10000)"' }, { rootDir: tmp, signal: ac.signal });
  clearInterval(ticker);
  check(/中断/.test(sr), 'run_shell 可被中断');
  check(ticks >= 3, 'run_shell 执行期间事件循环未被阻塞', `ticks=${ticks}`);
  const okRes = await executeTool('run_shell', { command: 'node -e "process.stdout.write(\'ok-out\')"' }, { rootDir: tmp });
  check(okRes.includes('ok-out'), 'run_shell 正常返回输出');
  fs.rmSync(tmp, { recursive: true, force: true });
}


{
  // 长任务不再静默中断：步数上限可见提示 + 空响应自动重试
  const Agent = require(path.join(__dirname, 'src', 'agent.js'));
  const fs = require('fs');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-steps-'));
  const f = path.join(tmp, 'a.txt');
  fs.writeFileSync(f, 'hello');

  // maxSteps=1：工具执行后达到上限，必须给出可见提示
  const a = new Agent({ type: 'openai', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm', maxSteps: 1 });
  a.client = { chat: { completions: { create: async () => (async function* () {
    yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: f }) } }] }, finish_reason: 'tool_calls' }] };
  })() } } };
  const n1 = [];
  const r1 = await a.run('hi', { onNotice: (t) => n1.push(t) });
  check(n1.join('').includes('最大步数上限'), '达到步数上限时发出可见提示');
  check(/最大步数上限/.test(r1.content), '步数上限结果文本包含原因');

  // 空响应自动重试
  const b = new Agent({ type: 'openai', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm' });
  let bCalls = 0;
  b.client = { chat: { completions: { create: async () => {
    bCalls++;
    return (async function* () {
      if (bCalls === 1) yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
      else yield { choices: [{ delta: { content: '恢复了' }, finish_reason: 'stop' }] };
    })();
  } } } };
  const n2 = [];
  const r2 = await b.run('hi', { onNotice: (t) => n2.push(t) });
  eq(r2.content, '恢复了', '空响应自动重试后拿到正文');
  eq(bCalls, 2, '空响应自动重试一次');
  check(n2.join('').includes('自动重试'), '空响应重试给出提示');
  fs.rmSync(tmp, { recursive: true, force: true });
}


{
  // 并行工具调用：同一轮多个工具同时执行，确认框串行排队，结果按原顺序回传
  const Agent = require(path.join(__dirname, 'src', 'agent.js'));
  const a = new Agent({ type: 'openai', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm' });
  let calls = 0;
  let secondReq = null;
  a.client = { chat: { completions: { create: async (opts) => {
    calls++;
    if (calls === 1) {
      const cmd = 'node -e "setTimeout(()=>process.stdout.write(\'ok\'),400)"';
      return (async function* () {
        yield { choices: [{ delta: { tool_calls: [
          { index: 0, id: 'c1', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ command: cmd }) } },
          { index: 1, id: 'c2', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ command: cmd }) } }
        ] }, finish_reason: 'tool_calls' }] };
      })();
    }
    secondReq = opts;
    return (async function* () {
      yield { choices: [{ delta: { content: '都完成了' }, finish_reason: 'stop' }] };
    })();
  } } } };
  let confirmActive = 0, confirmMax = 0;
  const starts = [], ends = [];
  const t0 = Date.now();
  const r = await a.run('并行跑两个命令', {
    confirm: async () => { confirmActive++; confirmMax = Math.max(confirmMax, confirmActive); await new Promise(x => setTimeout(x, 20)); confirmActive--; return true; },
    onToolStart: (e) => starts.push(e.id),
    onToolResult: (e) => ends.push(e.id)
  });
  const elapsed = Date.now() - t0;
  eq(r.content, '都完成了', '并行工具执行后拿到最终回答');
  check(elapsed < 700, '两个 400ms 命令并行执行（总耗时 < 700ms）', `elapsed=${elapsed}`);
  eq(confirmMax, 1, '多个危险工具确认框串行排队');
  eq(starts.length, 2, '两个工具都触发 onToolStart');
  eq(ends.length, 2, '两个工具都触发 onToolResult');
  const toolMsgs = secondReq.messages.filter(m => m.role === 'tool');
  eq(toolMsgs.length, 2, '两个工具结果都回传给模型');
  eq(toolMsgs[0].tool_call_id, 'c1', '工具结果保持原顺序 1');
  eq(toolMsgs[1].tool_call_id, 'c2', '工具结果保持原顺序 2');
  check(toolMsgs.every(m => m.content.includes('ok')), '两个并行命令都返回输出');

  // 并行工具折叠块：各自独立显示执行中/完成
  const h = makeHarness();
  h.ui.startTool({ id: 'p1', name: 'read_file', args: { path: 'a.js' } });
  h.ui.startTool({ id: 'p2', name: 'grep', args: { pattern: 'x' } });
  h.ui._renderNow();
  const p1 = ANSI.stripAnsi(h.ui._lastRows.join('\n'));
  check(p1.includes('工具调用 · read_file') && p1.includes('工具调用 · grep'), '并行工具各自有折叠块');
  check((p1.match(/执行中/g) || []).length >= 2, '并行工具都显示执行中');
  h.ui.endTool({ id: 'p1', name: 'read_file', result: 'A' });
  h.ui._renderNow();
  const p2 = ANSI.stripAnsi(h.ui._lastRows.join('\n'));
  check((p2.match(/执行中/g) || []).length === 1, '完成一个后另一个仍在执行中');
  h.ui.endTool({ id: 'p2', name: 'grep', result: 'B' });
  h.ui._renderNow();
  check(!ANSI.stripAnsi(h.ui._lastRows.join('\n')).includes('执行中'), '全部完成后不再显示执行中');
  h.ui.cleanup();
}


{
  // 只返回思考内容（没有正文/工具调用）时不能结束对话，必须自动继续直到模型给出最终回答
  const Agent = require(path.join(__dirname, 'src', 'agent.js'));
  const a = new Agent({ type: 'openai', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm' });
  let n = 0;
  a.client = { chat: { completions: { create: async () => {
    n++;
    return (async function* () {
      if (n === 1) yield { choices: [{ delta: { reasoning_content: '先想一想' }, finish_reason: 'stop' }] };
      else yield { choices: [{ delta: { content: '最终答案' }, finish_reason: 'stop' }] };
    })();
  } } } };
  const notices = [];
  const r = await a.run('hi', { onNotice: (t) => notices.push(t), onReasoning: () => {} });
  eq(r.content, '最终答案', '只返回思考内容时自动继续并拿到最终回答');
  eq(n, 2, '思考内容不算最终回答，会再请求一次');
  check(notices.join('').includes('只返回了思考内容'), '思考内容继续时给出提示');

  // 单个工具调用后也要等模型给出最终回答才结束
  const fs = require('fs');
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'api-single-'));
  const f = path.join(tmp, 'x.txt');
  fs.writeFileSync(f, 'hi');
  const b = new Agent({ type: 'openai', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm' });
  let m = 0;
  b.client = { chat: { completions: { create: async () => {
    m++;
    return (async function* () {
      if (m === 1) yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 's1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: f }) } }] }, finish_reason: 'tool_calls' }] };
      else yield { choices: [{ delta: { content: '读完了' }, finish_reason: 'stop' }] };
    })();
  } } } };
  const r2 = await b.run('读文件', {});
  eq(m, 2, '单个工具执行后继续请求模型');
  eq(r2.content, '读完了', '单个工具后等待模型最终回答');
  fs.rmSync(tmp, { recursive: true, force: true });
}


{
  // 默认无上限：工具循环轮数、并行工具数量都不设上限（仅显式配置时才限制）
  const Agent = require(path.join(__dirname, 'src', 'agent.js'));
  const d = new Agent({ type: 'openai', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm' });
  eq(d.maxSteps, 100, '默认工具循环轮数上限 100');
  eq(d.maxParallelTools, Infinity, '默认并行工具数量无上限');
  const lim = new Agent({ type: 'openai', baseUrl: 'http://127.0.0.1', apiKey: 'x', model: 'm', maxParallelTools: 2, maxSteps: 5 });
  eq(lim.maxParallelTools, 2, '显式配置并行上限生效');
  eq(lim.maxSteps, 5, '显式配置轮数上限生效');
}


{
  // 自动检查更新 + 自动下载：版本比较、节流、发现新版本后台安装、失败提示
  const UP = require(path.join(__dirname, 'src', 'updater.js'));
  const fs = require('fs');
  const os = require('os');
  eq(UP.compareVersions('1.9.0', '1.8.8'), 1, '版本比较：新版本更大');
  eq(UP.compareVersions('v1.8.8', '1.8.8'), 0, '版本比较：v 前缀相等');
  eq(UP.compareVersions('1.8.7', '1.8.8'), -1, '版本比较：旧版本更小');
  eq(UP.shouldCheck({}, 1000), true, '首次总是检查');
  eq(UP.shouldCheck({ lastCheckedAt: 1000 }, 1000 + 1000, 5000), false, '未到间隔不重复检查');
  eq(UP.shouldCheck({ lastCheckedAt: 1000 }, 1000 + 6000, 5000), true, '超过间隔重新检查');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-upd-'));
  const sf = path.join(dir, 'update-state.json');

  // 发现新版本 → 自动安装
  let installedWith = null;
  const msgs1 = [];
  const r1 = await UP.checkAndAutoUpdate({
    currentVersion: '1.8.8', stateFile: sf, now: 10000, skipVerify: true,
    fetchLatest: async () => '9.9.9',
    install: async (v) => { installedWith = v; return { ok: true }; },
    notify: (m) => msgs1.push(m)
  });
  eq(r1.updateAvailable, true, '检测到新版本');
  eq(r1.updated, true, '自动下载安装成功');
  eq(installedWith, '9.9.9', '自动安装的是最新版本');
  check(msgs1.join('').includes('发现新版本') && msgs1.join('').includes('已自动下载并更新'), '自动更新过程有提示');
  const st1 = UP.loadUpdateState(sf);
  eq(st1.installedVersion, '9.9.9', '更新状态记录已安装版本');
  eq(st1.lastCheckedAt, 10000, '更新状态记录检查时间');

  // 24 小时内不重复检查
  let fetchCount = 0;
  const r2 = await UP.checkAndAutoUpdate({
    currentVersion: '1.8.8', stateFile: sf, now: 20000,
    fetchLatest: async () => { fetchCount++; return '9.9.9'; },
    install: async () => ({ ok: true })
  });
  eq(r2.skipped, true, '节流期内跳过检查');
  eq(fetchCount, 0, '节流期内不请求 registry');

  // 已是最新版本 → 不安装
  let installCount = 0;
  const r3 = await UP.checkAndAutoUpdate({
    currentVersion: '9.9.9', stateFile: sf, now: 99999999,
    fetchLatest: async () => '9.9.9',
    install: async () => { installCount++; return { ok: true }; }
  });
  eq(r3.updateAvailable, false, '已是最新版本不更新');
  eq(installCount, 0, '已是最新版本不调用安装');

  // 安装失败 → 明确提示
  const msgs4 = [];
  const r4 = await UP.checkAndAutoUpdate({
    currentVersion: '1.8.8', stateFile: sf, now: 999999999, force: true, skipVerify: true,
    fetchLatest: async () => '10.0.0',
    install: async () => ({ ok: false, error: 'npm 权限不足' }),
    notify: (m) => msgs4.push(m)
  });
  eq(r4.updated, false, '安装失败时 updated=false');
  check(msgs4.join('').includes('自动更新到 v10.0.0 失败'), '安装失败给出提示');
  check(msgs4.join('').includes('apicode update'), '安装失败提示手动命令');

  // 关闭开关时不检查
  const r5 = await UP.checkAndAutoUpdate({ currentVersion: '1.8.8', stateFile: sf, enabled: false });
  eq(r5.skipped, true, '禁用时不自动检查');
  fs.rmSync(dir, { recursive: true, force: true });
}


{
  // 终端标题：初始化写 OSC 0，包含 apicode 与模型名
  const h = makeHarness();
  const initOut = h.chunks.join('');
  check(initOut.includes('\x1b]0;') && initOut.includes('apicode'), 'init 设置终端标题为 apicode');
  check(h.ui._titleText.includes('apicode') && h.ui._titleText.includes('gpt-4o'), '空闲标题含模型名');

  // 忙碌时标题切换
  h.ui.setBusy(true, '思考中');
  check(h.ui._titleText.includes('思考中'), '忙碌标题显示状态');
  h.ui.setBusy(false);
  check(h.ui._titleText.includes('gpt-4o'), '空闲恢复模型标题');

  // 完成通知：响铃 + OSC 9 + OSC 777 + 标题变为任务完成
  h.chunks.length = 0;
  h.ui.notifyDone({ ok: true, elapsedMs: 3200 });
  const doneOut = h.chunks.join('');
  check(doneOut.includes('\x07'), '完成时终端响铃');
  check(doneOut.includes('\x1b]9;') && doneOut.includes('apicode 任务已完成'), '完成时发送 OSC 9 通知');
  check(doneOut.includes('\x1b]777;notify;apicode;'), '完成时发送 OSC 777 通知');
  check(doneOut.includes('3.2s'), '通知里包含任务用时');
  check(h.ui._titleText.includes('任务完成'), '完成标题显示任务完成');

  // 中断不响铃，只改标题
  h.chunks.length = 0;
  h.ui.notifyDone({ aborted: true });
  check(!h.chunks.join('').includes('\x1b]9;') && !h.chunks.join('').includes('\x1b]777;'), '中断不响铃、不发系统通知');
  check(h.ui._titleText.includes('已中断'), '中断标题显示已中断');

  // 关闭通知开关后不响铃
  h.config.notifyOnComplete = false;
  h.chunks.length = 0;
  h.ui.notifyDone({ ok: true, elapsedMs: 1000 });
  check(!h.chunks.join('').includes('\x1b]9;') && !h.chunks.join('').includes('\x1b]777;'), 'notifyOnComplete=false 时不发系统通知');

  // cleanup 保留 apicode 标题
  h.chunks.length = 0;
  h.ui.cleanup();
  check(h.chunks.join('').includes('\x1b]0;✳ apicode\x07'), 'cleanup 退出后保持 apicode 标题');
}

{
  // 悬停重绘：同步输出包裹、不先擦除整行；悬停目标未变时不标脏
  const h = makeHarness();
  h.ui._renderNow(); h.chunks.length = 0; h.ui._dirty = false;
  h.mouse('MOUSE_MOTION', 1, 1);
  eq(h.ui._dirty, false, '鼠标在空白处移动不触发重绘');
  const chip = h.ui._lastHits.find(x => x.kind === 'chip' && x.payload === 'help');
  h.mouse('MOUSE_MOTION', chip.x1, chip.y1);
  eq(h.ui._dirty, true, '鼠标移到 chip 上触发重绘');
  h.ui.chipsHover.help = 0.5; // 模拟悬停缓动已推进，使状态栏行发生变化
  h.chunks.length = 0; h.ui._renderNow();
  const frameOut = h.chunks.join('');
  check(frameOut.startsWith(ANSI.SYNC_ON) && frameOut.endsWith(ANSI.SYNC_OFF), '帧写入用同步输出包裹');
  check(!frameOut.includes('\x1b[2K'), '整行重绘不再先擦除（避免闪烁）');
  // 鼠标在同一 chip 内继续移动不重复标脏
  h.ui._dirty = false;
  h.mouse('MOUSE_MOTION', chip.x2, chip.y1);
  eq(h.ui._dirty, false, '同一 chip 内移动鼠标不重复标脏');
  h.ui.cleanup();
}

{
  // 开屏动画：同步输出包裹、不逐行擦除
  const SPL = require(path.join(__dirname, 'src', 'splash-intro.js'));
  const out = { isTTY: true, columns: 100, rows: 30, chunks: [], write(x) { this.chunks.push(x); } };
  const inp = new EventEmitter(); inp.isTTY = true; inp.setRawMode = () => {}; inp.resume = () => {}; inp.pause = () => {};
  const keepAlive = setTimeout(() => {}, 2000); // playSplash 的定时器 unref 了，测试里用引用定时器撑住事件循环
  const played = await SPL.playSplash({ version: '0.0.0', out, inp, duration: 0.35, fps: 30 });
  clearTimeout(keepAlive);
  check(played === true, 'splash 实际播放');
  const syncFrames = out.chunks.filter(c => c.includes('\x1b[?2026h'));
  check(syncFrames.length > 0, 'splash 帧用同步输出包裹');
  check(syncFrames.every(c => c.startsWith('\x1b[?2026h') && c.endsWith('\x1b[?2026l')), 'splash 同步标记成对包裹整帧');
  check(!out.chunks.join('').includes('\x1b[2K'), 'splash 重绘不逐行擦除');
}

console.log(`\n${failures ? '✗' : '✓'} 通过 ${passes} 项，失败 ${failures} 项`);
process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

/**
 * 跳转页面的通用观感层：居中排版 + 静态等待提示 + 主题色
 *
 * 这个模块只解决两件事，都不碰业务逻辑：
 *   1. 居中 —— 按**显示列**算偏移，绝不用 String.length（中文/全角占 2 列，
 *      用字符数居中会整体偏右，中文越多偏得越狠）。
 *   2. 等待反馈 —— 会等网络请求的步骤只打一行**静态**状态文案，请求结束就擦掉。
 *      原先的「550W 冷青扫描轨道」载入动画与跳转动画已按用户要求取消，
 *      `transition()` 保留为空操作，避免旧调用方报错。
 *
 * 配色参考 lusion.co：近黑底、米白字、单一橙色强调，灰色只做次要信息。
 * 主题色用 chalk.hex，非 TTY 时 chalk 自动降级成无色文本，日志依然可读。
 *
 * ── 为什么自带 glyphWidth 而不是用 term-width.dispWidth ──────────────────
 * dispWidth 是**保守**测量：为了面板的 term.up(n) 记账安全，把 0x2500–0x27BF 的
 * 制表符/几何符（─ │ ╭ ▶ ● ✓）一律算 2 列。这个方向对面板是对的（宁可估宽，
 * 最多整块不画），但拿来居中就会偏：真实渲染 1 列的 `▶` 被算成 2 列。
 * 这里的测量只服务于「对齐得好不好看」，偏一点不会崩，所以按真实渲染给宽度表。
 */

const chalk = require('chalk');
const termkit = require('terminal-kit');
const term = termkit.terminal;
const { glyphWidth, shouldAnimate } = require('./boot-anim');

// ─────────────────────────── 主题（lusion 风格） ───────────────────────────

/** 与 TUI 的 PAL 保持同一套色值：近黑底 + 米白字 + 橙色强调 */
const T = {
  accent: chalk.hex('#ff6a2b'),       // 主强调：橙
  accentSoft: chalk.hex('#ffb347'),   // 次强调：琥珀
  text: chalk.hex('#e9e7e2'),         // 正文：米白
  dim: chalk.hex('#7a8394'),          // 次要信息
  faint: chalk.hex('#4a5263'),        // 极弱信息 / 分隔线
  ok: chalk.hex('#3ddc97'),           // 成功
  warn: chalk.hex('#ffd166'),         // 警告
  err: chalk.hex('#ff4d5e'),          // 错误
  cyan: chalk.hex('#5ce1e6')          // 辅助高亮
};

/** 去掉 ANSI 转义序列，只为量宽度（chalk 把颜色码混在字符串里） */
function plainOf(s) {
  return String(s || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/** 一行可见文本的显示列宽（不占列的 \n \r \t 已在 glyphWidth 里归零） */
function lineWidth(s) {
  return glyphWidth(plainOf(s));
}

/** 终端列数：非 TTY（管道 / CI）下 terminal-kit 会给 Infinity，必须兜底成 80 */
function colsOf(cols) {
  const c = cols || term.width;
  return Number.isFinite(c) && c > 0 ? Math.floor(c) : 80;
}

/** 左侧补空格，把一行居中到 cols 列。宽度不足时至少留 2 列缩进，不贴左边界 */
function padFor(s, cols = term.width) {
  const c = colsOf(cols);
  const pad = Math.floor((c - lineWidth(s)) / 2);
  return ' '.repeat(pad > 0 ? pad : 2);
}

/**
 * 单行居中（含左侧补白，不含换行）。
 * 补白后仍超出 cols 的部分会裁掉 —— 居中不该换来一次物理折行。
 */
function centerLine(s, cols = term.width) {
  const c = colsOf(cols);
  const pad = padFor(s, c);
  return pad + clipFor(s, Math.max(8, c - pad.length));
}

/**
 * 整块的左侧补白：以**最宽那一行**算偏移，整块一起平移。
 * 逐行各自居中会把列表的编号和缩进全打散（每行缩进不同，看起来像锯齿）。
 *
 * 放不下就**不补白**（返回空串）：终端比内容还窄时再补 2 列也居中不了，
 * 只会把右边多挤出去一截、白多折一行。此时退回贴左排版，与改版前一致。
 * @param {string[]} lines
 */
function padWidth(lines, cols = term.width) {
  const arr = (lines || []).map((l) => String(l == null ? '' : l));
  const c = colsOf(cols);
  const wide = arr.reduce((m, l) => Math.max(m, l === '' ? 0 : lineWidth(l)), 0);
  // 至少留 2 列边距才值得居中；放不下就贴左
  if (wide + 4 > c) return '';
  const pad = Math.floor((c - wide) / 2);
  return ' '.repeat(pad > 0 ? pad : 0);
}

/**
 * 整块居中：按最宽一行算偏移后整块平移（见 padWidth），
 * 并把每行裁到剩余列宽 —— 居中不该让任何一行越过右边界（越界即物理折行）。
 */
function centerLines(lines, cols = term.width) {
  const arr = (lines || []).map((l) => String(l == null ? '' : l));
  const pad = padWidth(arr, cols);
  const room = Math.max(8, colsOf(cols) - pad.length);
  return arr.map((l) => pad + clipFor(l, room));
}

/** 居中输出一行普通文本（非 TTY 也照打，只是不走动画） */
function outLine(s, opts = {}) {
  const cols = colsOf(opts.cols);
  console.log(centerLine(s, cols));
}

// ─────────────────────────── 品牌页头（lusion 风格） ───────────────────────────

function versionOf() {
  try { return require('../package.json').version; } catch (e) { return ''; }
}

/**
 * 生成品牌页头（未加左侧补白的若干行）：
 *   ▌ ███  ...（大字彩色流水灯字标，终端够宽时 5 行；不够宽退回单行）
 *   v1.11.1
 *   选择 API 配置
 *   ──────────────────────────────
 * 参照 lusion.co 的排版：大字字标 + 橙色竖块标记 + 细横线，不堆装饰。
 * @param {{title?:string, version?:string, width?:number, cols?:number}} [o]
 * @returns {string[]}
 */
function brandLines(o = {}) {
  const wordmark = require('./wordmark');
  const version = o.version != null ? o.version : versionOf();
  const cols = colsOf(o.cols);
  const width = Math.max(16, Math.min(o.width || 46, cols - 4));
  const lines = [];
  const wm = wordmark.headerRows('APICODE', {
    W: cols, t: 0, animate: false, bg: '#0b0c10', accent: '#ff6a2b', dim: '#4a5263', version
  });
  for (const l of wm) lines.push(l);
  if (version && wm.length > 1) lines.push(T.faint('v' + version));
  if (o.title) lines.push(T.dim(o.title));
  lines.push(T.faint('─'.repeat(width)));
  return lines;
}

/** 居中打印品牌页头 + 空行（选择配置 / 选择模型 / 配置向导等页面共用） */
function printBrand(title, opts = {}) {
  const lines = brandLines({ title, version: opts.version, width: opts.width, cols: opts.cols });
  centerLines(lines, colsOf(opts.cols)).forEach((l) => console.log(l));
  console.log();
  return padWidth(lines, colsOf(opts.cols));
}

// ─────────────────────────── 等待反馈（静态，无动画） ───────────────────────────

/**
 * 跳转动画已取消：保留函数签名作为空操作，旧调用方无需改动。
 * @param {string} text
 */
async function transition(text) {
  void text;
}

/**
 * 带等待的静态状态行：把一段异步操作包在一行静态提示里，结束后擦掉这一行
 * （失败时也必须擦干净再抛，否则错误信息会叠在提示上）。
 * 不启动任何定时器、不重画、没有载入动画。
 *
 * @param {string} text
 * @param {Function} [task]  要等待的异步操作；省略则直接返回
 * @param {{indent?:string}} [opts]
 *   indent —— 左侧固定补白（带外框的页面里让提示与内容左边界对齐；
 *             不给就居中）
 * @returns {Promise<any>} task 的结果（无 task 时为 undefined）
 */
async function withLoader(text, task, opts = {}) {
  const cols = colsOf(term.width);

  if (!shouldAnimate()) {
    // 非 TTY：不原地重画，但也让「正在做 X」这条线索出现在日志里
    if (text) process.stdout.write((opts.indent || '  ') + plainOf(text) + '\n');
    return task ? await task() : undefined;
  }

  const plain = '▌ ' + text + '…';
  let pad = opts.indent || '';
  if (!opts.indent) {
    const w = glyphWidth(plain);
    pad = w + 4 <= cols ? ' '.repeat(Math.max(0, Math.floor((cols - w) / 2))) : '';
  }
  const line = pad + T.accent.bold('▌') + ' ' + T.dim(text + '…');

  term.column(1);
  term.eraseLine();
  term(clipFor(line, cols));

  try {
    return task ? await task() : undefined;
  } finally {
    term.column(1);
    term.eraseLine();
  }
}

/**
 * 按显示列裁剪（不换行）；保留 \r 前缀的原地重画语义。
 * 省略号自身占 2 列，必须先从预算里扣掉 —— 按 `cols - 1` 留位再补上 2 列的 `…`
 * 会正好多出 1 列，在等宽临界点上把行挤折。
 */
function clipFor(s, cols) {
  s = String(s || '');
  if (cols <= 0) return '';
  if (lineWidth(s) <= cols) return s;

  const ellW = glyphWidth('…');
  if (cols <= ellW) return '';

  const lead = s.startsWith('\r') ? '\r' : '';
  const body = lead ? s.slice(1) : s;
  let w = 0;
  let out = '';
  const ansi = /\x1b\[[0-9;?]*[ -/]*[@-~]/y;
  for (let i = 0; i < body.length;) {
    ansi.lastIndex = i;
    const m = ansi.exec(body);
    if (m) { out += m[0]; i = ansi.lastIndex; continue; }   // 转义序列原样保留、不占列
    const ch = String.fromCodePoint(body.codePointAt(i));
    const cw = glyphWidth(ch);
    if (w + cw > cols - ellW) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return lead + out + '…';
}

module.exports = {
  theme: T,
  T,
  lineWidth,
  padFor,
  padWidth,
  centerLine,
  centerLines,
  outLine,
  brandLines,
  printBrand,
  transition,
  withLoader,
  clipFor,
  plainOf
};

/**
 * APICODE 字标：大字块状字形 + 彩色流水灯渐变（纯函数、不碰终端）
 *
 * 统一所有出现 APICODE 的地方：
 *   - headerSegRows() / headerRows()  —— 页头用的大字字标（终端够宽画 5 行大字，
 *                                        不够宽退回单行流水灯字标），返回分段或 ANSI 字符串
 *   - bigSegRows() / bigAnsi()        —— 只有大字（开屏动画、对话衔接动画用）
 *   - flowSegs() / flowAnsi()         —— 单行流水灯文字（输入框上边框等窄位置）
 *
 * 流水灯是「时间 → 颜色」的纯函数：每列颜色由 `列坐标/span - t*speed` 在色环上取色，
 * 再叠一层明暗高光；animate=false 时冻结在 t=0 的彩色静态渐变。
 * 颜色等级 0（NO_COLOR / 非 TTY）下只输出纯文本，不输出任何转义序列。
 */

const { fgSeq, RESET, colorLevel, mixHex } = require('./tui/ansi');

// 流水灯色环：橙 → 琥珀 → 黄 → 绿 → 青 → 蓝紫 → 紫 → 玫红 → 回到橙
const FLOW_STOPS = [
  '#ff6a2b', '#ffb347', '#ffd166', '#3ddc97',
  '#5ce1e6', '#7c8cff', '#c05cff', '#ff5c8a'
];

const BG_DEFAULT = '#0b0c10';
const ACCENT_DEFAULT = '#ff6a2b';
const DIM_DEFAULT = '#4a5263';

// 5 行大字字形：横向加宽到 9 列（I 为 7 列、2 列粗笔画），避免在终端 1:2 字符格
// 里显得又高又窄；只覆盖 APICODE 需要的字母与空格
const FONT = {
  A: [' ███████ ', '██     ██', '██     ██', '█████████', '██     ██'],
  P: ['████████ ', '██     ██', '██     ██', '████████ ', '██       '],
  I: ['███████', '  ███  ', '  ███  ', '  ███  ', '███████'],
  C: [' ███████ ', '██     ██', '██       ', '██     ██', ' ███████ '],
  O: [' ███████ ', '██     ██', '██     ██', '██     ██', ' ███████ '],
  D: ['████████ ', '██     ██', '██     ██', '██     ██', '████████ '],
  E: ['█████████', '██       ', '███████  ', '██       ', '█████████'],
  H: ['██     ██', '██     ██', '█████████', '██     ██', '██     ██'],
  U: ['██     ██', '██     ██', '██     ██', '██     ██', ' ███████ '],
  B: ['████████ ', '██     ██', '████████ ', '██     ██', '████████ '],
  ' ': ['   ', '   ', '   ', '   ', '   ']
};
const BIG_H = 5;

/** 大字纯文本行（无 ANSI）；每行按最宽行右侧补空格，保证等宽 */
function plainBigRows(text) {
  const chars = Array.from(String(text == null ? '' : text).toUpperCase());
  const rows = Array.from({ length: BIG_H }, () => []);
  for (const ch of chars) {
    const g = FONT[ch] || FONT[' '];
    for (let r = 0; r < BIG_H; r++) rows[r].push(g[r]);
  }
  const lines = rows.map((r) => r.join(' ').replace(/\s+$/, ''));
  const w = lines.reduce((m, l) => Math.max(m, l.length), 0);
  return lines.map((l) => l.padEnd(w, ' '));
}

/** 大字字标的显示列宽（全部是 1 列块字符） */
function bigWidth(text) {
  const rows = plainBigRows(text);
  return rows.length ? rows[0].length : 0;
}

/** 在循环色环上取色：frac 每增加 1 走完一圈 */
function cycleColor(frac, stops) {
  const list = Array.isArray(stops) && stops.length >= 2 ? stops : FLOW_STOPS;
  const f = frac - Math.floor(frac);
  const x = f * list.length;
  const i = Math.floor(x) % list.length;
  const j = (i + 1) % list.length;
  return mixHex(list[i], list[j], x - Math.floor(x));
}

/**
 * 把 hex 颜色量化到 step 级（默认 8）：流水灯每帧都会产生新颜色，不量化会让
 * ansi.js 的 fgSeq 颜色缓存无限增长；量化后色阶肉眼无差别、缓存有界。
 */
function quantizeHex(hex, step) {
  const s = String(hex || '').replace('#', '');
  if (s.length !== 6) return hex;
  const st = step > 0 ? step : 8;
  const q = (i) => {
    const v = parseInt(s.slice(i, i + 2), 16);
    if (!Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(255, Math.round(v / st) * st));
  };
  const c = (v) => v.toString(16).padStart(2, '0');
  return '#' + c(q(0)) + c(q(2)) + c(q(4));
}

/**
 * 流水灯取色：pos 为沿字标的列坐标（可带小数），t 为秒。
 * o.span  —— 一个完整色环跨多少列
 * o.speed —— 每秒推进多少个色环
 */
function flowColor(pos, t, o = {}) {
  const span = o.span > 0 ? o.span : 22;
  const speed = o.speed == null ? 0.45 : o.speed;
  const tt = o.animate === false ? 0 : (Number(t) || 0);
  const base = cycleColor(pos / span - tt * speed + (o.offset || 0), o.stops);
  // 高光带：让颜色有明暗起伏，像一排流动的灯珠
  const wave = 0.5 + 0.5 * Math.sin((pos / span * 2 - tt * speed * 2) * Math.PI * 2);
  let c = mixHex(base, '#ffffff', 0.04 + 0.20 * wave * wave);
  const fade = o.fade == null ? 1 : Math.max(0, Math.min(1, Number(o.fade) || 0));
  if (fade < 1) c = mixHex(o.bg || BG_DEFAULT, c, fade);
  return quantizeHex(c, o.quant || 8);
}

/** 分段 → ANSI 字符串（颜色等级 0 时只拼纯文本） */
function segsToAnsi(segs) {
  if (!Array.isArray(segs)) return '';
  if (colorLevel() <= 0) return segs.map((s) => (s && s.t) || '').join('');
  let out = '';
  for (const s of segs) {
    if (!s || !s.t) continue;
    if (!s.fg) { out += s.t; continue; }
    out += (s.bold ? '\x1b[1m' : '') + fgSeq(s.fg) + s.t + RESET;
  }
  return out;
}

/** 分段总显示宽（字标里全是 1 列字符：块字符 / 空格 / ▌） */
function segsTextWidth(segs) {
  let w = 0;
  for (const s of segs) if (s && s.t) w += Array.from(String(s.t)).length;
  return w;
}

/**
 * 大字分段行：返回 BIG_H 行，每行是 [{ t, fg?, bold? }] 分段。
 * o: { t, animate, fade, bg, bold, span, speed, stops }
 */
function bigSegRows(text, o = {}) {
  const plain = plainBigRows(text);
  const fade = o.fade == null ? 1 : Math.max(0, Math.min(1, Number(o.fade) || 0));
  const bg = o.bg || BG_DEFAULT;
  const rows = [];
  for (let r = 0; r < plain.length; r++) {
    const line = plain[r];
    const segs = [];
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === ' ' || fade <= 0.02) { segs.push({ t: ' ' }); continue; }
      const fg = flowColor(c + r * 1.6, o.t, Object.assign({}, o, { fade, bg }));
      segs.push({ t: ch, fg, bold: o.bold !== false });
    }
    rows.push(segs);
  }
  return rows;
}

/** 大字 ANSI 行数组（每行等宽，宽度 = bigWidth(text)） */
function bigAnsi(text, o = {}) {
  return bigSegRows(text, o).map((r) => segsToAnsi(r));
}

/**
 * 半行分辨率的大字字标：把 5 行字形按「半行」细分（每行字形 = 上下两个半行），
 * 顶边 top 可以是 0.5 的整数倍，用 ▀ / ▄ / █ 组合上下半行各自的颜色，让竖向滑动
 * 以半行为步长（比整行跳动细一倍，配合缓动明显更顺滑）。
 * o: { top, t, animate, fade, bg, accent, bold, span, speed, stops, prefix }
 * 返回 { start, rows, frac }：start 为顶边所在终端行（0-based），rows 为从 start 起
 * 的分段行数组（每行已带左侧 ▌ 前缀，可直接交给 paint(segs, W, bg)）。
 */
function bigHalfSegRows(text, o = {}) {
  const plain = plainBigRows(text);
  const width = plain[0].length;
  const top = Math.max(0, Number(o.top) || 0);
  const start = Math.floor(top + 1e-9);
  const frac = Math.round((top - start) * 2) / 2; // 0 或 0.5
  const off = frac ? 1 : 0;                        // 顶边在半行单位里的偏移
  const fade = o.fade == null ? 1 : Math.max(0, Math.min(1, Number(o.fade) || 0));
  const bg = o.bg || BG_DEFAULT;
  const accent = o.accent || ACCENT_DEFAULT;
  const bold = o.bold !== false;
  const totalHalf = plain.length * 2;
  const rowCount = Math.ceil(plain.length + frac);
  const prefix = o.prefix === false ? null
    : [{ t: '▌ ', fg: fade < 1 ? mixHex(bg, accent, fade) : accent, bold: true }];
  const out = [];
  for (let r = 0; r < rowCount; r++) {
    const gTop = 2 * r - off;
    const gBot = gTop + 1;
    const segs = prefix ? prefix.slice() : [];
    let run = null;
    const push = (ch, fg, cbg) => {
      if (run && run.t[0] === ch && run.fg === fg && run.bg === cbg) { run.t += ch; return; }
      if (run) segs.push(run);
      run = { t: ch, fg, bg: cbg };
      if (fg && bold) run.bold = true;
    };
    for (let c = 0; c < width; c++) {
      const topOn = gTop >= 0 && gTop < totalHalf && plain[gTop >> 1][c] === '█';
      const botOn = gBot >= 0 && gBot < totalHalf && plain[gBot >> 1][c] === '█';
      if ((!topOn && !botOn) || fade <= 0.02) { push(' ', undefined, undefined); continue; }
      const topRow = gTop >> 1;
      const botRow = gBot >> 1;
      const fo = Object.assign({}, o, { fade, bg });
      const tc = topOn ? flowColor(c + topRow * 1.6, o.t, fo) : null;
      const bc = botOn ? flowColor(c + botRow * 1.6, o.t, fo) : null;
      if (topOn && botOn) {
        if (topRow === botRow) push('█', tc, undefined);
        else push('▀', tc, bc);       // 上半行 fg + 下半行 bg：一个字符里两种颜色
      } else if (topOn) push('▀', tc, undefined);
      else push('▄', bc, undefined);
    }
    if (run) segs.push(run);
    out.push(segs);
  }
  return { start, rows: out, frac };
}

/** 单行流水灯分段 */
function flowSegs(text, o = {}) {
  const chars = Array.from(String(text == null ? '' : text));
  const segs = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ') { segs.push({ t: ' ' }); continue; }
    const fg = flowColor(i + (o.pos0 || 0), o.t, o);
    segs.push({ t: ch, fg, bold: o.bold !== false });
  }
  return segs;
}

/** 单行流水灯 ANSI 字符串 */
function flowAnsi(text, o = {}) {
  return segsToAnsi(flowSegs(text, o));
}

/** 终端宽度 W 是否放得下带 ▌ 前缀的大字字标 */
function bigFits(W, text) {
  const prefix = 2; // '▌ '
  return (Number(W) || 0) >= bigWidth(text || 'APICODE') + prefix + 1;
}

/**
 * 页头字标（分段行）：终端够宽 → 5 行大字 + 每行左侧橙色 ▌ 竖条；
 * 不够宽 → 单行 `▌ APICODE` 流水灯 + 版本号。
 * 开屏/对话衔接动画与页头共用本函数，保证动画落点与页头逐列一致。
 * o: { W, t, animate, bg, accent, dim, version }
 */
function headerSegRows(text, o = {}) {
  const label = text || 'APICODE';
  const W = Number(o.W) || 80;
  const bg = o.bg || BG_DEFAULT;
  const accent = o.accent || ACCENT_DEFAULT;
  const dim = o.dim || DIM_DEFAULT;
  const version = o.version ? String(o.version) : '';
  if (bigFits(W, label)) {
    const rows = bigSegRows(label, Object.assign({}, o, { bg }));
    return rows.map((r) => [{ t: '▌ ', fg: accent, bold: true }].concat(r));
  }
  const segs = [{ t: '▌ ', fg: accent, bold: true }].concat(flowSegs(label, o));
  if (version) segs.push({ t: '  v' + version, fg: dim });
  return [segs];
}

/** 页头字标 ANSI 行（与 headerSegRows 一一对应） */
function headerRows(text, o = {}) {
  return headerSegRows(text, o).map((r) => segsToAnsi(r));
}

/** 页头字标宽度（列） */
function headerWidth(text, o = {}) {
  const rows = headerSegRows(text || 'APICODE', Object.assign({}, o, { t: 0, animate: false }));
  return rows.reduce((m, r) => Math.max(m, segsTextWidth(r)), 0);
}

module.exports = {
  FLOW_STOPS,
  BIG_H,
  plainBigRows,
  bigWidth,
  cycleColor,
  flowColor,
  segsToAnsi,
  segsTextWidth,
  bigSegRows,
  bigAnsi,
  bigHalfSegRows,
  flowSegs,
  flowAnsi,
  bigFits,
  headerSegRows,
  headerRows,
  headerWidth
};

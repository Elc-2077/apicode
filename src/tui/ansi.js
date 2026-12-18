/**
 * ANSI 感知的文本排版工具 —— 底部输入框 TUI 的地基（纯函数、不碰终端）
 *
 * 负责四件事：
 *   1. 显示宽度（charCols / visWidth）—— 中文、全角、emoji 占 2 列；框线、箭头、几何符按 1 列。
 *      注意与 term-width.dispWidth 的区别：那边是「保守测量」（框线也按 2 列），
 *      只适合校验面板行数；这里要真实对齐输入框边框与光标列，必须用终端的真实列宽。
 *   2. 折行 wrapAnsi —— 按显示列折行，并跨行保持 SGR 样式（chalk 的 \x1b[36m…\x1b[39m
 *      被折到两行时，第二行开头要重新打开同一组样式，否则后半截丢色）。
 *   3. 裁剪 clipAnsi —— 按显示列截断，保证单行不触边折行。
 *   4. 颜色 styleText / fgSeq / bgSeq —— 24 位真彩优先，降级到 256 色 / 16 色。
 */

const chalk = require('chalk');

// ─────────────────────────── 颜色等级 ───────────────────────────

// chalk 在 Windows Terminal 下有时只探测到 16 色（没设 COLORTERM）。win32 的现代终端
// （Windows Terminal / conhost + VT）都支持真彩，TTY 下直接按 3 级处理。
let LEVEL = (() => {
  if (process.env.NO_COLOR) return 0;
  if (process.env.APICODE_COLOR_LEVEL) {
    const n = parseInt(process.env.APICODE_COLOR_LEVEL, 10);
    if (Number.isFinite(n)) return Math.max(0, Math.min(3, n));
  }
  if (chalk.level >= 3) return 3;
  if (process.platform === 'win32' && process.stdout && process.stdout.isTTY) return 3;
  return chalk.level;
})();

/** 测试用：临时指定颜色等级（0=无色 1=16 色 2=256 色 3=真彩） */
function setColorLevel(n) {
  LEVEL = Math.max(0, Math.min(3, n | 0));
  _seqCache.clear();
}
function colorLevel() { return LEVEL; }

// ─────────────────────────── 宽度 ───────────────────────────

/**
 * 单个码点的终端显示列宽（真实口径，不保守）。
 * 0：控制字符 / 组合符号 / 变体选择符；2：东亚宽字符与 emoji；其余 1。
 */
function codepointCols(cp) {
  if (cp === 0x0A || cp === 0x0D || cp === 0x09) return 0;
  if (cp < 0x20 || (cp >= 0x7F && cp < 0xA0)) return 0;
  if ((cp >= 0x0300 && cp <= 0x036F) || (cp >= 0xFE00 && cp <= 0xFE0F) ||
      (cp >= 0x200B && cp <= 0x200F) || (cp >= 0x20D0 && cp <= 0x20FF)) return 0;
  if (cp >= 0x1100 && (
    cp <= 0x115F ||                        // 谚文字母
    cp === 0x2329 || cp === 0x232A ||
    (cp >= 0x2E80 && cp <= 0x303E) ||      // CJK 部首、标点
    (cp >= 0x3041 && cp <= 0x33FF) ||      // 假名、注音、CJK 兼容
    (cp >= 0x3400 && cp <= 0x4DBF) ||      // CJK 扩展 A
    (cp >= 0x4E00 && cp <= 0x9FFF) ||      // CJK 统一表意
    (cp >= 0xA000 && cp <= 0xA4CF) ||      // 彝文
    (cp >= 0xAC00 && cp <= 0xD7A3) ||      // 谚文音节
    (cp >= 0xF900 && cp <= 0xFAFF) ||      // CJK 兼容表意
    (cp >= 0xFE30 && cp <= 0xFE4F) ||      // CJK 兼容形式
    (cp >= 0xFF00 && cp <= 0xFF60) ||      // 全角
    (cp >= 0xFFE0 && cp <= 0xFFE6) ||      // 全角符号
    (cp >= 0x1F300 && cp <= 0x1FAFF) ||    // emoji
    (cp >= 0x20000 && cp <= 0x3FFFD))) return 2;
  return 1;
}

/** 一段字符（取第一个码点）的列宽 */
function charCols(ch) {
  if (!ch) return 0;
  return codepointCols(ch.codePointAt(0));
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[78]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/y;

/** 匹配从 i 开始的 ANSI 转义序列，返回匹配串或 null */
function matchAnsi(s, i) {
  if (s.charCodeAt(i) !== 0x1b) return null;
  ANSI_RE.lastIndex = i;
  const m = ANSI_RE.exec(s);
  return m ? m[0] : null;
}

function stripAnsi(s) {
  s = String(s == null ? '' : s);
  if (s.indexOf('\x1b') === -1) return s;
  let out = '';
  for (let i = 0; i < s.length;) {
    if (s.charCodeAt(i) === 0x1b) {
      const m = matchAnsi(s, i);
      if (m) { i += m.length; continue; }
    }
    out += s[i++];
  }
  return out;
}

/** 字符串占用的显示列数（ANSI 序列不计） */
function visWidth(s) {
  s = String(s == null ? '' : s);
  let w = 0;
  for (let i = 0; i < s.length;) {
    if (s.charCodeAt(i) === 0x1b) {
      const m = matchAnsi(s, i);
      if (m) { i += m.length; continue; }
    }
    const cp = s.codePointAt(i);
    w += codepointCols(cp);
    i += cp > 0xFFFF ? 2 : 1;
  }
  return w;
}

/** 纯文本按显示列裁剪；返回 { text, width } */
function clipPlain(text, cols) {
  text = String(text == null ? '' : text);
  cols = Math.max(0, cols | 0);
  let w = 0;
  let i = 0;
  let out = '';
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const step = cp > 0xFFFF ? 2 : 1;
    const cw = codepointCols(cp);
    if (w + cw > cols) break;
    out += text.slice(i, i + step);
    w += cw;
    i += step;
  }
  return { text: out, width: w };
}

// ─────────────────────────── SGR 状态跟踪 ───────────────────────────

const CLOSE_CATS = {
  39: 'fg', 49: 'bg', 22: 'int', 23: 'italic', 24: 'underline', 25: 'blink',
  27: 'inverse', 28: 'hidden', 29: 'strike', 54: 'frame', 55: 'overline',
  59: 'ulcolor', 65: 'ideogram'
};

function sgrCategory(p) {
  if (p === 38 || (p >= 30 && p <= 37) || (p >= 90 && p <= 97)) return 'fg';
  if (p === 48 || (p >= 40 && p <= 47) || (p >= 100 && p <= 107)) return 'bg';
  if (p === 1 || p === 2) return 'int';
  if (p === 3) return 'italic';
  if (p === 4 || p === 21) return 'underline';
  if (p === 5 || p === 6) return 'blink';
  if (p === 7) return 'inverse';
  if (p === 8) return 'hidden';
  if (p === 9) return 'strike';
  if (p >= 11 && p <= 19) return 'font';
  if (p >= 51 && p <= 53) return 'frame';
  if (p === 53) return 'overline';
  return 'misc' + p;
}

/**
 * 把一条 SGR 序列并入 active 列表（{cat, seq}）。只处理常见子集，
 * 足以覆盖 chalk v4 的输出（开：\x1b[36m / \x1b[1m / \x1b[38;2;r;g;bm；关：\x1b[39m 等）。
 */
function applySgr(seq, active) {
  const m = /^\x1b\[([0-9;]*)m$/.exec(seq);
  if (!m) return;
  const params = m[1] === '' ? ['0'] : m[1].split(';');
  for (let i = 0; i < params.length; i++) {
    const p = parseInt(params[i] || '0', 10);
    if (p === 0) { active.length = 0; continue; }
    if (CLOSE_CATS[p]) {
      const cat = CLOSE_CATS[p];
      for (let k = active.length - 1; k >= 0; k--) if (active[k].cat === cat) active.splice(k, 1);
      continue;
    }
    if (p === 38 || p === 48) {
      const mode = params[i + 1];
      let take = 0;
      if (mode === '5') take = 2;
      else if (mode === '2') take = 4;
      const full = '\x1b[' + params.slice(i, i + 1 + take).join(';') + 'm';
      i += take;
      const cat = p === 38 ? 'fg' : 'bg';
      for (let k = active.length - 1; k >= 0; k--) if (active[k].cat === cat) active.splice(k, 1);
      active.push({ cat, seq: full });
      continue;
    }
    const cat = sgrCategory(p);
    for (let k = active.length - 1; k >= 0; k--) if (active[k].cat === cat) active.splice(k, 1);
    active.push({ cat, seq: '\x1b[' + p + 'm' });
  }
}

function activePrefix(active) {
  if (!active.length) return '';
  let s = '';
  for (const a of active) s += a.seq;
  return s;
}

const RESET = '\x1b[0m';
// 同步输出（DEC 2026）：终端支持时把一帧内的多次写入合并成一次刷新，避免逐行重绘闪烁；不支持的终端会忽略该序列
const SYNC_ON = '\x1b[?2026h';
const SYNC_OFF = '\x1b[?2026l';

// ─────────────────────────── 折行 / 裁剪 ───────────────────────────

/**
 * 按显示列折行（保留 ANSI 样式，跨行重开 SGR）。
 * 保留空行与末尾换行产生的空行（"a\n" → ["a", ""]）。
 * @param {string} text
 * @param {number} cols
 * @returns {string[]}
 */
function wrapAnsi(text, cols) {
  text = String(text == null ? '' : text);
  cols = Math.max(1, cols | 0);
  const out = [];
  let line = '';
  let lineW = 0;
  const active = [];

  const flush = () => {
    out.push(line + (active.length ? RESET : ''));
    line = activePrefix(active);
    lineW = 0;
  };

  for (let i = 0; i < text.length;) {
    if (text.charCodeAt(i) === 0x1b) {
      const m = matchAnsi(text, i);
      if (m) {
        line += m;
        if (m.endsWith('m')) applySgr(m, active);
        i += m.length;
        continue;
      }
    }
    const cp = text.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (cp === 0x0A) { flush(); continue; }
    if (cp === 0x0D) continue;
    if (cp === 0x09) {
      const n = 4 - (lineW % 4);
      for (let k = 0; k < n; k++) {
        if (lineW + 1 > cols && lineW > 0) flush();
        line += ' ';
        lineW += 1;
      }
      continue;
    }
    const w = codepointCols(cp);
    if (w === 0) { line += ch; continue; }
    if (lineW + w > cols && lineW > 0) flush();
    line += ch;
    lineW += w;
  }
  out.push(line + (active.length ? RESET : ''));
  return out;
}

/**
 * 按显示列裁剪带 ANSI 的单行文本（不折行）。截断时补 \x1b[0m 防止颜色外溢。
 * @returns {string} 宽度 ≤ cols 的文本
 */
function clipAnsi(s, cols) {
  s = String(s == null ? '' : s);
  cols = Math.max(0, cols | 0);
  let w = 0;
  let out = '';
  let hasEsc = false;
  for (let i = 0; i < s.length;) {
    if (s.charCodeAt(i) === 0x1b) {
      const m = matchAnsi(s, i);
      if (m) { out += m; hasEsc = true; i += m.length; continue; }
    }
    const cp = s.codePointAt(i);
    const step = cp > 0xFFFF ? 2 : 1;
    const cw = codepointCols(cp);
    if (w + cw > cols) break;
    out += s.slice(i, i + step);
    w += cw;
    i += step;
  }
  return hasEsc ? out + RESET : out;
}

// ─────────────────────────── 颜色 ───────────────────────────

function hexToRgb(hex) {
  let h = String(hex || '').replace('#', '').trim();
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = parseInt(h, 16);
  if (!Number.isFinite(n)) return [255, 255, 255];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + c(r) + c(g) + c(b);
}

/** 两个 hex 颜色线性混合：t=0 → a，t=1 → b */
function mixHex(a, b, t) {
  const k = Math.max(0, Math.min(1, Number(t) || 0));
  const A = typeof a === 'string' ? hexToRgb(a) : a;
  const B = typeof b === 'string' ? hexToRgb(b) : b;
  return rgbToHex(A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k, A[2] + (B[2] - A[2]) * k);
}

function rgbTo256(r, g, b) {
  // 6×6×6 色立方 + 灰度
  const q = (v) => Math.round((v / 255) * 5);
  const cr = q(r), cg = q(g), cb = q(b);
  const cube = 16 + 36 * cr + 6 * cg + cb;
  const grayIdx = Math.max(0, Math.min(23, Math.round((((r + g + b) / 3) / 255) * 23)));
  const gray = 232 + grayIdx;
  const gv = 8 + grayIdx * 10;
  const cubeErr = Math.abs(r - Math.round((cr / 5) * 255)) + Math.abs(g - Math.round((cg / 5) * 255)) + Math.abs(b - Math.round((cb / 5) * 255));
  const grayErr = Math.abs(r - gv) + Math.abs(g - gv) + Math.abs(b - gv);
  return grayErr < cubeErr ? gray : cube;
}

function rgbTo16(r, g, b, isBg) {
  const bright = (r + g + b) / 3 > 128;
  const idx = (r > 128 ? 1 : 0) | (g > 128 ? 2 : 0) | (b > 128 ? 4 : 0);
  const map = [0, 4, 2, 6, 1, 5, 3, 7]; // 0黑 1红 2绿 3黄 4蓝 5紫 6青 7白
  let code = 30 + map[idx];
  if (bright) code += 60;
  if (isBg) code += 10;
  return code;
}

const _seqCache = new Map();
function colorSeq(hex, isBg) {
  const key = (isBg ? 'b' : 'f') + hex;
  let seq = _seqCache.get(key);
  if (seq !== undefined) return seq;
  if (LEVEL <= 0) {
    seq = '';
  } else {
    const [r, g, b] = hexToRgb(hex);
    if (LEVEL >= 3) seq = `\x1b[${isBg ? 48 : 38};2;${r};${g};${b}m`;
    else if (LEVEL === 2) seq = `\x1b[${isBg ? 48 : 38};5;${rgbTo256(r, g, b)}m`;
    else seq = `\x1b[${rgbTo16(r, g, b, isBg)}m`;
  }
  _seqCache.set(key, seq);
  return seq;
}

function fgSeq(hex) { return colorSeq(hex, false); }
function bgSeq(hex) { return colorSeq(hex, true); }

/** 给一段纯文本上样式（fg / bg / bold / dim） */
function styleText(text, o = {}) {
  let pre = '';
  if (o.bg) pre += bgSeq(o.bg);
  if (o.fg) pre += fgSeq(o.fg);
  if (o.bold) pre += '\x1b[1m';
  if (o.dim) pre += '\x1b[2m';
  if (o.underline) pre += '\x1b[4m';
  if (o.inverse) pre += '\x1b[7m';
  if (!pre) return String(text);
  return pre + text + RESET;
}

/** 按字符做两色渐变（用于 logo 等短文本；中文按码点处理） */
function gradientText(text, fromHex, toHex, o = {}) {
  const chars = Array.from(String(text));
  const n = Math.max(1, chars.length - 1);
  let out = '';
  chars.forEach((ch, i) => {
    if (ch === ' ' || ch === '\n') { out += ch; return; }
    const c = mixHex(fromHex, toHex, i / n);
    out += styleText(ch, { fg: c, bg: o.bg, bold: o.bold });
  });
  return out;
}

module.exports = {
  RESET,
  SYNC_ON,
  SYNC_OFF,
  codepointCols,
  charCols,
  stripAnsi,
  visWidth,
  clipPlain,
  wrapAnsi,
  clipAnsi,
  applySgr,
  mixHex,
  hexToRgb,
  rgbToHex,
  rgbTo256,
  fgSeq,
  bgSeq,
  colorSeq,
  styleText,
  gradientText,
  setColorLevel,
  colorLevel
};

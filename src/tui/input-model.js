/**
 * 输入行模型 —— 纯函数 / 纯状态，不碰终端，可单测。
 *
 * 支持：插入 / 退格 / 删除（按码点，不拆 emoji 代理对）、左右移动、按词移动、
 * Home/End、Ctrl+A/E/K/U/W/D、上下翻历史、点击定位光标、水平滚动窗口。
 *
 * 约定：caret 是 UTF-16 下标，永远落在码点边界上（0..text.length）。
 * 光标显示位置 = text[0..caret) 的显示列宽（中文占 2 列）。
 */

const { charCols, codepointCols } = require('./ansi');

/** 下标 i 之前一个码点的起始下标 */
function prevIndex(text, i) {
  if (i <= 0) return 0;
  const c = text.charCodeAt(i - 1);
  if (c >= 0xDC00 && c <= 0xDFFF && i >= 2) {
    const h = text.charCodeAt(i - 2);
    if (h >= 0xD800 && h <= 0xDBFF) return i - 2;
  }
  return i - 1;
}

/** 下标 i 之后一个码点的结束下标 */
function nextIndex(text, i) {
  if (i >= text.length) return text.length;
  const c = text.charCodeAt(i);
  if (c >= 0xD800 && c <= 0xDBFF && i + 1 < text.length) {
    const l = text.charCodeAt(i + 1);
    if (l >= 0xDC00 && l <= 0xDFFF) return i + 2;
  }
  return i + 1;
}

const WORD_RE = /[\w\u00C0-\uFFFF]/;

class InputModel {
  constructor() {
    this.text = '';
    this.caret = 0;
    this.history = [];
    this.histPos = -1;   // -1 = 不在历史浏览中
    this.draft = '';     // 进入历史浏览前暂存的草稿
    this.historyMax = 200;
  }

  // ── 编辑 ──
  insert(str) {
    str = String(str == null ? '' : str).replace(/[\r\n]+/g, ' ');
    if (!str) return;
    this.text = this.text.slice(0, this.caret) + str + this.text.slice(this.caret);
    this.caret += str.length;
  }

  setText(text, caret) {
    this.text = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ');
    this.caret = typeof caret === 'number'
      ? Math.max(0, Math.min(this.text.length, caret))
      : this.text.length;
  }

  clear() {
    this.text = '';
    this.caret = 0;
  }

  /** 多行输入：在光标处插入换行（Ctrl+J / Shift+Enter / vim o） */
  insertNewline() {
    this.text = this.text.slice(0, this.caret) + '\n' + this.text.slice(this.caret);
    this.caret += 1;
    return true;
  }

  /** 多行粘贴：保留换行（单行 insert 会把换行压成空格） */
  insertMultiline(str) {
    str = String(str == null ? '' : str).replace(/\r\n?/g, '\n');
    if (!str) return;
    this.text = this.text.slice(0, this.caret) + str + this.text.slice(this.caret);
    this.caret += str.length;
  }

  /** 当前光标所在行的起止下标 */
  lineBounds() {
    const start = this.text.lastIndexOf('\n', this.caret - 1) + 1;
    let end = this.text.indexOf('\n', this.caret);
    if (end < 0) end = this.text.length;
    return { start, end };
  }

  /** 上下移动一行（保持列位置尽量不变） */
  moveLineUp() {
    const { start } = this.lineBounds();
    if (start <= 0) return false;
    const col = this.caret - start;
    const prevStart = this.text.lastIndexOf('\n', start - 2) + 1;
    const prevEnd = start - 1;
    this.caret = Math.min(prevStart + col, prevEnd);
    return true;
  }

  moveLineDown() {
    const { start, end } = this.lineBounds();
    if (end >= this.text.length) return false;
    const col = this.caret - start;
    const nextStart = end + 1;
    let nextEnd = this.text.indexOf('\n', nextStart);
    if (nextEnd < 0) nextEnd = this.text.length;
    this.caret = Math.min(nextStart + col, nextEnd);
    return true;
  }

  /** 删除当前整行（vim dd） */
  deleteLine() {
    const { start, end } = this.lineBounds();
    if (end < this.text.length) this.text = this.text.slice(0, start) + this.text.slice(end + 1);
    else if (start > 0) this.text = this.text.slice(0, start - 1);
    else this.text = '';
    this.caret = Math.min(start, this.text.length);
    return true;
  }

  backspace() {
    if (this.caret <= 0) return false;
    const p = prevIndex(this.text, this.caret);
    this.text = this.text.slice(0, p) + this.text.slice(this.caret);
    this.caret = p;
    return true;
  }

  deleteForward() {
    if (this.caret >= this.text.length) return false;
    const n = nextIndex(this.text, this.caret);
    this.text = this.text.slice(0, this.caret) + this.text.slice(n);
    return true;
  }

  moveLeft() {
    this.caret = prevIndex(this.text, this.caret);
  }

  moveRight() {
    this.caret = nextIndex(this.text, this.caret);
  }

  moveWordLeft() {
    let i = this.caret;
    while (i > 0 && /\s/.test(this.text[i - 1])) i = prevIndex(this.text, i);
    while (i > 0 && !/\s/.test(this.text[i - 1])) i = prevIndex(this.text, i);
    this.caret = i;
  }

  moveWordRight() {
    let i = this.caret;
    const n = this.text.length;
    while (i < n && /\s/.test(this.text[i])) i = nextIndex(this.text, i);
    while (i < n && !/\s/.test(this.text[i])) i = nextIndex(this.text, i);
    this.caret = i;
  }

  home() { this.caret = this.lineBounds().start; }
  end() { this.caret = this.lineBounds().end; }

  /** Ctrl+W：删除光标前一个词（连同其后的空白） */
  deleteWordBefore() {
    if (this.caret <= 0) return false;
    const was = this.caret;
    this.moveWordLeft();
    const p = this.caret;
    this.text = this.text.slice(0, p) + this.text.slice(was);
    this.caret = p;
    return p !== was;
  }

  /** Ctrl+K：删到行尾 */
  killToEnd() {
    if (this.caret >= this.text.length) return false;
    this.text = this.text.slice(0, this.caret);
    return true;
  }

  /** Ctrl+U：删到行首 */
  killToStart() {
    if (this.caret <= 0) return false;
    this.text = this.text.slice(this.caret);
    this.caret = 0;
    return true;
  }

  // ── 历史 ──
  pushHistory(text) {
    text = String(text || '');
    if (!text) return;
    if (this.history[this.history.length - 1] === text) return;
    this.history.push(text);
    if (this.history.length > this.historyMax) this.history.shift();
    this.histPos = -1;
    this.draft = '';
  }

  historyPrev() {
    if (!this.history.length) return false;
    if (this.histPos === -1) {
      this.draft = this.text;
      this.histPos = this.history.length - 1;
    } else if (this.histPos > 0) {
      this.histPos--;
    } else {
      return false;   // 已在最旧一条
    }
    this.text = this.history[this.histPos];
    this.caret = this.text.length;
    return true;
  }

  historyNext() {
    if (this.histPos === -1) return false;
    this.histPos++;
    if (this.histPos >= this.history.length) {
      this.histPos = -1;
      this.text = this.draft;
    } else {
      this.text = this.history[this.histPos];
    }
    this.caret = this.text.length;
    return true;
  }
}

// ─────────────────────────── 光标定位与水平滚动 ───────────────────────────

/**
 * 每个码点边界的显示列位置。
 * @returns {{idx:number[], cols:number[]}} idx[k] 是第 k 个边界在文本里的下标
 */
function boundaryCols(text) {
  const idx = [0];
  const cols = [0];
  let w = 0;
  let i = 0;
  for (const ch of text) {
    w += codepointCols(ch.codePointAt(0));
    i += ch.length;
    idx.push(i);
    cols.push(w);
  }
  return { idx, cols };
}

/** 光标下标对应的显示列（caret 必须落在码点边界；否则回退到前一个边界） */
function caretVisual(text, caret) {
  const { idx, cols } = boundaryCols(text);
  let k = 0;
  for (let j = 0; j < idx.length; j++) {
    if (idx[j] <= caret) k = j; else break;
  }
  return cols[k];
}

/** 把显示列映射回光标下标：取「列 ≤ target」的最后一个边界，超过行尾则到末尾 */
function caretFromVisual(text, visualCol) {
  const { idx, cols } = boundaryCols(text);
  let k = 0;
  for (let j = 0; j < cols.length; j++) {
    if (cols[j] <= visualCol) k = j; else break;
  }
  return idx[k];
}

/**
 * 计算输入框的可见视图（水平滚动 + 光标位置 + 分段）。
 *
 * @param {string} text
 * @param {number} caret
 * @param {number} width      输入框可见列数
 * @param {number} [scrollCol] 上一次的滚动起点（显示列）
 * @returns {{
 *   scrollCol:number, caretCol:number, before:string, at:string, after:string,
 *   atCols:number, totalCols:number
 * }}
 *   before/at/after：可见区域里光标前 / 光标处字符（可能为 ''）/ 光标后的文本。
 *   caretCol：光标相对可见区左边的列（0..width-1）。
 */
function inputView(text, caret, width, scrollCol) {
  width = Math.max(1, width | 0);
  const { idx, cols } = boundaryCols(text);
  // 光标所在边界 k
  let k = 0;
  for (let j = 0; j < idx.length; j++) {
    if (idx[j] <= caret) k = j; else break;
  }
  const caretCol = cols[k];
  const totalCols = cols[cols.length - 1];

  let start = Math.max(0, Math.floor(Number(scrollCol) || 0));
  // 保证光标落在 [start, start + width - 1] 内（末尾光标也要占一格）
  if (caretCol < start) start = caretCol;
  if (caretCol >= start + width) start = caretCol - width + 1;
  // 文本比可见区窄时回到 0；否则不超过 max(0, totalCols - width)（末尾光标除外）
  if (totalCols <= width) start = 0;
  else start = Math.max(0, Math.min(start, totalCols - width + 1));

  // 可见文本切分：只取完整落在 [start, start+width) 里的码点。
  // 光标处那个字符单独放进 at（渲染时整块反色高亮）；光标前的进 before，之后的进 after。
  const endCol = start + width;
  const caretIdx = idx[k];
  let before = '';
  let at = '';
  let after = '';
  let atCols = 1;
  let j = 0;
  for (const ch of text) {
    const cw = codepointCols(ch.codePointAt(0));
    const cStart = cols[j];
    const cEnd = cols[j + 1];
    const visible = cStart >= start && cEnd <= endCol;
    if (idx[j] === caretIdx && caretIdx < text.length) {
      if (visible) { at = ch; atCols = Math.max(1, cw); }
    } else if (visible) {
      if (idx[j] < caretIdx) before += ch;
      else after += ch;
    }
    j++;
  }

  return {
    scrollCol: start,
    caretCol: caretCol - start,
    before,
    at,
    after,
    atCols: at ? Math.max(1, charCols(at)) : 1,
    totalCols
  };
}

module.exports = {
  InputModel,
  prevIndex,
  nextIndex,
  boundaryCols,
  caretVisual,
  caretFromVisual,
  inputView
};

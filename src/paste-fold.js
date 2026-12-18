/**
 * 一次性粘贴超过 50 字时，输入框里折叠成 `[Past text for N lines]` 占位符，
 * 发送时再展开为完整内容（发送的永远是完整粘贴文本）。
 *
 * PasteStore 记录「占位符 → 完整文本队列」：相同行数的多次粘贴共享同一个占位符文本，
 * 展开时按出现顺序依次取出；占位符被用户删掉也不影响其他粘贴。
 */

const PASTE_FOLD_THRESHOLD = 50;

function foldPlaceholder(text) {
  const s = String(text == null ? '' : text);
  const lines = Math.max(1, s.replace(/\r\n?/g, '\n').split('\n').length);
  return `[Past text for ${lines} lines]`;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PLACEHOLDER_RE = /\[Past text for \d+ lines\]/g;

class PasteStore {
  constructor() {
    this.map = new Map();   // placeholder -> [fullText, ...]
  }

  /**
   * 处理一次粘贴：超过阈值时返回占位符并记住全文，否则原样返回。
   * @returns {{folded:boolean, text:string, placeholder?:string}}
   */
  add(rawText, threshold) {
    const limit = Number.isFinite(Number(threshold)) && Number(threshold) > 0 ? Number(threshold) : PASTE_FOLD_THRESHOLD;
    const text = String(rawText == null ? '' : rawText);
    if (text.length <= limit) return { folded: false, text };
    const ph = foldPlaceholder(text);
    if (!this.map.has(ph)) this.map.set(ph, []);
    this.map.get(ph).push(text);
    return { folded: true, text: ph, placeholder: ph };
  }

  /** 按出现顺序把占位符展开回完整文本；找不到记录的占位符原样保留 */
  expand(input) {
    const s = String(input == null ? '' : input);
    if (!s || !this.map.size) return s;
    return s.replace(PLACEHOLDER_RE, (m) => {
      const q = this.map.get(m);
      if (!q || !q.length) return m;
      return q.shift();
    });
  }

  has(placeholder) {
    const q = this.map.get(placeholder);
    return !!(q && q.length);
  }

  clear() {
    this.map.clear();
  }
}

module.exports = {
  PASTE_FOLD_THRESHOLD,
  foldPlaceholder,
  PasteStore,
  PLACEHOLDER_RE,
  escapeRegExp
};

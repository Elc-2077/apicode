// @ts-check
/**
 * 编辑匹配：精确匹配 → 空白模糊匹配（保留缩进偏移）→ 按行号替换 回退。
 *
 * 模型给的 old_string 经常在缩进 / 空行 / 行尾空白 / CRLF 上与文件有细微差异；
 * exact 失败时做「空白归一化」模糊匹配（只要求非空白字符序列一致，且首尾不切断标识符），
 * 命中后按文件里的实际缩进重排 new_string；再不行且给了行号范围时按行替换。
 * 所有替换都在 LF 归一化后的文本上进行，写回时恢复原文件的换行符，避免 CRLF 文件匹配到却替换不到。
 */

/** 统计子串出现次数（不重叠） */
function countOccurrences(content, sub) {
  if (!sub) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = content.indexOf(sub, idx)) >= 0) { count++; idx += sub.length; }
  return count;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toLF(text) {
  return String(text == null ? '' : text).replace(/\r\n/g, '\n');
}

function detectEol(text) {
  return /\r\n/.test(String(text || '')) ? '\r\n' : '\n';
}

function restoreEol(text, eol) {
  return eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text;
}

/** 把 oldStr 转成「空白可伸缩」的正则；首尾是标识符字符时加边界，避免在更长标识符内部误匹配 */
function fuzzyRegExp(oldStr) {
  const trimmed = toLF(oldStr).replace(/^\s+|\s+$/g, '');
  if (!trimmed) return null;
  const tokens = trimmed.split(/\s+/).map(escapeRe);
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  const head = /^[\w$]/.test(first) ? '(?<![\\w$])' : '';
  const tail = /[\w$]$/.test(last) ? '(?![\\w$])' : '';
  return new RegExp(head + tokens.join('\\s+') + tail, 'g');
}

/**
 * 查找 old_string 在 content 中的位置（CRLF 归一化后匹配）。
 * @returns {{index:number, length:number, strategy:'exact'|'fuzzy'}|null}
 */
function findExactOrFuzzy(content, oldStr) {
  const s = toLF(oldStr);
  const hay = toLF(content);
  if (!s) return null;
  const idx = hay.indexOf(s);
  if (idx >= 0) return { index: idx, length: s.length, strategy: 'exact' };
  const re = fuzzyRegExp(s);
  if (!re) return null;
  const m = re.exec(hay);
  if (!m) return null;
  return { index: m.index, length: m[0].length, strategy: 'fuzzy' };
}

/** 统计精确/模糊匹配次数（用于唯一性校验） */
function countMatches(content, oldStr) {
  const hay = toLF(content);
  const s = toLF(oldStr);
  if (!s) return { exact: 0, fuzzy: 0 };
  const exact = countOccurrences(hay, s);
  if (exact > 0) return { exact, fuzzy: 0 };
  try {
    const re = fuzzyRegExp(s);
    if (!re) return { exact: 0, fuzzy: 0 };
    let n = 0;
    let m;
    while ((m = re.exec(hay)) !== null) { n++; if (m.index === re.lastIndex) re.lastIndex++; }
    return { exact: 0, fuzzy: n };
  } catch (e) {
    return { exact: 0, fuzzy: 0 };
  }
}

function leadingIndent(line) {
  const m = /^[ \t]*/.exec(String(line || ''));
  return m ? m[0] : '';
}

/**
 * 把 newStr 的缩进对齐到文件里实际匹配到的片段：逐行比较 oldStr 与命中片段的缩进差，
 * 把同样的差值应用到 newStr 对应行（保留 newStr 自身的相对缩进）。
 * 首行命中片段不含行首缩进（正则从首个非空白字符开始），因此首行只按 oldStr 首行缩进做裁剪；
 * 首行缩进由替换位置之前的原文保留。
 * @param {string} [baseIndent] 命中位置所在文件行的行首缩进（用于 oldStr 只有单行、newStr 展开成多行时给后续行补缩进）
 */
function reindent(matched, oldStr, newStr, baseIndent = '') {
  const m = toLF(matched).split('\n').filter(l => l.trim());
  const o = toLF(oldStr).split('\n').filter(l => l.trim());
  const n = toLF(newStr).split('\n');
  const out = [];
  const base = String(baseIndent || '');
  const oFirst = leadingIndent(o[0] || '');
  let k = -1;
  for (const line of n) {
    if (!line.trim()) { out.push(line); continue; }
    k++;
    // oldStr 只有单行（或命中片段没有对应行）而 newStr 多出后续行时，命中片段里没有这些行的缩进参照，
    // 需要补上文件里该行的行首缩进 baseIndent（newStr 自身相对 oldStr 首行缩进的部分保留）
    if (k >= o.length && k >= m.length) {
      const rel = leadingIndent(line).startsWith(oFirst) ? line.slice(oFirst.length) : line;
      out.push(base + rel);
      continue;
    }
    const oInd = leadingIndent(o[Math.min(k, o.length - 1)] || '');
    const mInd = leadingIndent(m[Math.min(k, m.length - 1)] || '');
    if (mInd.startsWith(oInd)) {
      out.push(mInd.slice(oInd.length) + line);
    } else if (oInd.startsWith(mInd)) {
      const drop = oInd.slice(mInd.length);
      out.push(leadingIndent(line).startsWith(drop) ? line.slice(drop.length) : line);
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

/** 取 hay 中 index 所在行的行首缩进 */
function lineIndentAt(hay, index) {
  const lineStart = hay.lastIndexOf('\n', index - 1) + 1;
  const prefix = hay.slice(lineStart, index);
  const m = /^[ \t]*/.exec(prefix);
  return m ? m[0] : '';
}

function findAll(re, hay) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(hay)) !== null) {
    out.push({ index: m.index, length: m[0].length, text: m[0] });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

/**
 * 应用一次编辑（edit_file / batch_edit 共用）。
 * @param {string} content 原文件内容
 * @param {string} oldStr 要替换的原文
 * @param {string} newStr 替换后的新文本
 * @param {{ replaceAll?: boolean }} [opts]
 * @returns {{ ok: true, content: string, strategy: 'exact'|'fuzzy', count: number } | { ok: false, reason: 'empty-old'|'not-found'|'ambiguous', count: number, strategy?: 'exact'|'fuzzy' }}
 */
function applyEdit(content, oldStr, newStr, opts = {}) {
  const original = String(content == null ? '' : content);
  const eol = detectEol(original);
  const hay = toLF(original);
  const s = toLF(oldStr);
  const n = toLF(newStr);
  if (!s) return { ok: false, reason: 'empty-old', count: 0 };

  const exact = countOccurrences(hay, s);
  if (exact > 0) {
    if (!opts.replaceAll && exact > 1) return { ok: false, reason: 'ambiguous', count: exact, strategy: 'exact' };
    const out = opts.replaceAll ? hay.split(s).join(n) : hay.slice(0, hay.indexOf(s)) + n + hay.slice(hay.indexOf(s) + s.length);
    return { ok: true, content: restoreEol(out, eol), strategy: 'exact', count: exact };
  }

  const re = fuzzyRegExp(s);
  if (!re) return { ok: false, reason: 'not-found', count: 0 };
  let matches = [];
  try { matches = findAll(re, hay); } catch (e) { matches = []; }
  if (!matches.length) return { ok: false, reason: 'not-found', count: 0 };
  if (!opts.replaceAll && matches.length > 1) return { ok: false, reason: 'ambiguous', count: matches.length, strategy: 'fuzzy' };

  if (opts.replaceAll) {
    let out = '';
    let last = 0;
    for (const m of matches) {
      out += hay.slice(last, m.index) + reindent(m.text, s, n, lineIndentAt(hay, m.index));
      last = m.index + m.length;
    }
    out += hay.slice(last);
    return { ok: true, content: restoreEol(out, eol), strategy: 'fuzzy', count: matches.length };
  }
  const m = matches[0];
  const out = hay.slice(0, m.index) + reindent(m.text, s, n, lineIndentAt(hay, m.index)) + hay.slice(m.index + m.length);
  return { ok: true, content: restoreEol(out, eol), strategy: 'fuzzy', count: matches.length };
}

/** 按 1-based 行号范围替换（startLine..endLine 含两端） */
function replaceLines(content, startLine, endLine, newText) {
  const text = String(content);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const trailing = text.endsWith('\n') || text.endsWith('\r\n');
  const lines = text.split(/\r?\n/);
  if (trailing) lines.pop();
  const rawStart = Number(startLine);
  const rawEnd = Number(endLine == null ? startLine : endLine);
  if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd)) return null;
  if (rawStart < 1 || rawEnd < rawStart) return null;
  const start = rawStart;
  const end = Math.min(rawEnd, lines.length);
  if (start > lines.length) return null;
  // 空字符串 / null 表示删除这些行，不能 split 成 [''] 变成插入空行
  const rawIns = String(newText == null ? '' : newText).replace(/\r\n/g, '\n');
  const ins = rawIns === '' ? [] : rawIns.split('\n');
  const next = lines.slice(0, start - 1).concat(ins, lines.slice(Math.min(end, lines.length)));
  return next.join(eol) + (trailing ? eol : '');
}

module.exports = { findExactOrFuzzy, countMatches, replaceLines, countOccurrences, fuzzyRegExp, applyEdit, reindent, detectEol };

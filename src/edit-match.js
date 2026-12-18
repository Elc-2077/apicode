/**
 * 编辑匹配：精确匹配 → 空白模糊匹配 → 按行号替换 回退。
 *
 * 模型给的 old_string 经常在缩进/空行/行尾空白上与文件有细微差异；
 * exact 失败时先做「空白归一化」模糊匹配（只要求非空白字符序列一致），
 * 再不行且给了行号范围时按行替换。
 */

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

/** 把 oldStr 转成「空白可伸缩」的正则 */
function fuzzyRegExp(oldStr) {
  const trimmed = String(oldStr).replace(/\r\n/g, '\n').replace(/^\s+|\s+$/g, '');
  if (!trimmed) return null;
  const tokens = trimmed.split(/\s+/).map(escapeRe);
  return new RegExp(tokens.join('\\s+'), 'g');
}

/**
 * 查找 old_string 在 content 中的位置。
 * @returns {{index:number, length:number, strategy:'exact'|'fuzzy'}|null}
 */
function findExactOrFuzzy(content, oldStr) {
  const s = String(oldStr == null ? '' : oldStr).replace(/\r\n/g, '\n');
  const hay = String(content).replace(/\r\n/g, '\n');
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
  const hay = String(content).replace(/\r\n/g, '\n');
  let exact = 0;
  const s = String(oldStr == null ? '' : oldStr).replace(/\r\n/g, '\n');
  if (!s) return { exact: 0, fuzzy: 0 };
  let idx = 0;
  while ((idx = hay.indexOf(s, idx)) >= 0) { exact++; idx += s.length; }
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
  const ins = String(newText == null ? '' : newText).replace(/\r\n/g, '\n').split('\n');
  const next = lines.slice(0, start - 1).concat(ins, lines.slice(Math.min(end, lines.length)));
  return next.join(eol) + (trailing ? eol : '');
}

module.exports = { findExactOrFuzzy, countMatches, replaceLines, countOccurrences, fuzzyRegExp };

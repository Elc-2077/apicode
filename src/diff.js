/**
 * 轻量 diff 工具：行级 unified diff 生成 + 终端着色，用于确认框 diff 预览与 apply_patch。
 */

/** 简单 LCS 行级 diff：返回 [{type:' '|'-'|'+', line}] */
function diffLines(oldText, newText) {
  const a = String(oldText == null ? '' : oldText).split('\n');
  const b = String(newText == null ? '' : newText).split('\n');
  const n = a.length, m = b.length;
  // 对超大文件退化为整体替换，避免 O(n*m) 内存爆炸
  if (n * m > 4e6) {
    const out = [];
    for (const l of a) out.push({ type: '-', line: l });
    for (const l of b) out.push({ type: '+', line: l });
    return out;
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: ' ', line: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: '-', line: a[i] }); i++; }
    else { out.push({ type: '+', line: b[j] }); j++; }
  }
  while (i < n) out.push({ type: '-', line: a[i++] });
  while (j < m) out.push({ type: '+', line: b[j++] });
  return out;
}

/** 生成带上下文的 unified diff 文本（标准 @@ hunk 头，最多 maxLines 行） */
function unifiedDiff(oldText, newText, opts = {}) {
  const label = opts.label || 'file';
  const ctx = Number.isFinite(opts.context) ? opts.context : 3;
  const maxLines = opts.maxLines || 400;
  const all = diffLines(oldText, newText);
  const keep = new Array(all.length).fill(false);
  for (let i = 0; i < all.length; i++) {
    if (all[i].type !== ' ') {
      for (let k = Math.max(0, i - ctx); k <= Math.min(all.length - 1, i + ctx); k++) keep[k] = true;
    }
  }
  if (!keep.some(Boolean)) return '';
  const entries = [];
  let oldNo = 1, newNo = 1;
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    entries.push({ type: e.type, line: e.line, oldNo, newNo });
    if (e.type !== '+') oldNo++;
    if (e.type !== '-') newNo++;
  }
  const lines = [`--- a/${label}`, `+++ b/${label}`];
  let i = 0;
  while (i < entries.length) {
    if (!keep[i]) { i++; continue; }
    let j = i;
    while (j < entries.length && keep[j]) j++;
    const chunk = entries.slice(i, j);
    const oldStart = chunk[0].oldNo, newStart = chunk[0].newNo;
    const oldCount = chunk.filter(c => c.type !== '+').length;
    const newCount = chunk.filter(c => c.type !== '-').length;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const c of chunk) lines.push(c.type + c.line);
    if (lines.length > maxLines) { lines.push('... (diff 过长，已截断)'); break; }
    i = j;
  }
  return lines.join('\n');
}

/** 给 unified diff 文本上色（chalk v4 可用时） */
function colorDiff(text) {
  const s = String(text || '');
  let chalk;
  try { chalk = require('chalk'); } catch (e) { chalk = null; }
  return s.split('\n').map(line => {
    if (line.startsWith('+++') || line.startsWith('---')) return chalk ? chalk.bold(line) : line;
    if (line.startsWith('+')) return chalk ? chalk.green(line) : line;
    if (line.startsWith('-')) return chalk ? chalk.red(line) : line;
    if (line.startsWith('@@')) return chalk ? chalk.cyan(line) : line;
    return line;
  }).join('\n');
}

/**
 * 解析标准 unified diff（可含多文件），返回补丁块：
 * [{ oldPath, newPath, hunks: [{ oldStart, oldLines, newStart, newLines, lines:[{type, text}] }] }]
 */
function parseUnifiedDiff(patchText) {
  const lines = String(patchText || '').replace(/\r\n/g, '\n').split('\n');
  const files = [];
  let cur = null, hunk = null;
  for (const line of lines) {
    if (line.startsWith('--- ')) {
      cur = { oldPath: cleanPath(line.slice(4)), newPath: null, hunks: [] };
      files.push(cur); hunk = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (!cur) { cur = { oldPath: null, newPath: null, hunks: [] }; files.push(cur); }
      cur.newPath = cleanPath(line.slice(4));
      continue;
    }
    if (line.startsWith('diff --git') || line.startsWith('index ')) continue;
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      if (!cur) { cur = { oldPath: null, newPath: null, hunks: [] }; files.push(cur); }
      hunk = { oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), lines: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('+')) hunk.lines.push({ type: '+', text: line.slice(1) });
    else if (line.startsWith('-')) hunk.lines.push({ type: '-', text: line.slice(1) });
    else if (line.startsWith(' ')) hunk.lines.push({ type: ' ', text: line.slice(1) });
    else if (line === '' && hunk.lines.length === 0) continue;
    // 其他行（\ No newline 等）忽略
  }
  return files;
}

function cleanPath(p) {
  let s = String(p || '').trim().split('\t')[0];
  if (s.startsWith('a/') || s.startsWith('b/')) s = s.slice(2);
  return s;
}

/**
 * 把 unified diff 应用到文件内容。失败返回 { ok:false, error }，成功返回 { ok:true, content }。
 * 采用「精确匹配 + 忽略首尾空白的模糊匹配」两级策略。
 */
function applyUnifiedDiff(oldText, patchText) {
  const files = parseUnifiedDiff(patchText);
  if (!files.length) return { ok: false, error: '未解析到任何补丁块（需要标准 unified diff 格式：--- / +++ / @@）' };
  let content = String(oldText == null ? '' : oldText).replace(/\r\n/g, '\n');
  let offset = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      const src = h.lines.filter(l => l.type !== '+').map(l => l.text);
      const dst = h.lines.filter(l => l.type !== '-').map(l => l.text);
      const srcLines = content.split('\n');
      let at = Math.max(0, h.oldStart - 1 + offset);
      let found = -1;
      const matches = (idx) => {
        if (idx < 0 || idx + src.length > srcLines.length) return false;
        for (let k = 0; k < src.length; k++) if (srcLines[idx + k] !== src[k]) return false;
        return true;
      };
      if (matches(at)) found = at;
      else if (matches(h.oldStart - 1)) found = h.oldStart - 1;
      else {
        // 模糊：忽略行首尾空白，在附近搜索
        const norm = (s) => s.trim();
        for (let idx = Math.max(0, at - 200); idx <= Math.min(srcLines.length - src.length, at + 200); idx++) {
          let ok = true;
          for (let k = 0; k < src.length; k++) if (norm(srcLines[idx + k]) !== norm(src[k])) { ok = false; break; }
          if (ok) { found = idx; break; }
        }
      }
      if (found < 0) return { ok: false, error: `补丁上下文不匹配（@@ -${h.oldStart},${h.oldLines}）` };
      srcLines.splice(found, src.length, ...dst);
      content = srcLines.join('\n');
      offset += dst.length - src.length;
    }
  }
  return { ok: true, content };
}

module.exports = { diffLines, unifiedDiff, colorDiff, parseUnifiedDiff, applyUnifiedDiff };

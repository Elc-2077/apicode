/**
 * 输入框 `@` 文件补全：解析光标处的 @token，并在项目内按路径/文件名匹配文件。
 */
const fs = require('fs');
const path = require('path');

const IGNORE_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.nuxt', '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.idea', '.vscode']);

/**
 * 找到光标前最近的 @token。
 * @returns {{start:number, end:number, query:string}|null} start/end 为 @ 与 token 在文本中的下标
 */
function atQuery(text, caret) {
  text = String(text || '');
  caret = typeof caret === 'number' ? Math.max(0, Math.min(text.length, caret)) : text.length;
  // 只在当前行内查找
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1;
  const before = text.slice(lineStart, caret);
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  const start = lineStart + m.index + m[1].length;
  return { start, end: caret, query: m[2] };
}

/**
 * 在 rootDir 下按 query 匹配文件（路径片段或文件名片段，不区分大小写）。
 * @returns {Array<{type:'file', path:string, rel:string, name:string, isDir:boolean}>}
 */
function listFiles(rootDir, query, opts = {}) {
  const root = path.resolve(rootDir || '.');
  const q = String(query || '').replace(/\\/g, '/').toLowerCase();
  const limit = Math.max(1, Math.min(200, opts.limit || 30));
  const maxScan = opts.maxScan || 8000;
  const scored = [];
  const stack = [root];
  let scanned = 0;
  while (stack.length && scanned < maxScan) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      scanned++;
      const rel = path.relative(root, full).replace(/\\/g, '/');
      const lowRel = rel.toLowerCase();
      const lowName = ent.name.toLowerCase();
      let score = -1;
      if (!q) score = 0;
      else if (lowName === q) score = 100;
      else if (lowName.startsWith(q)) score = 80;
      else if (lowRel.startsWith(q)) score = 70;
      else if (lowRel.includes('/' + q)) score = 60;
      else if (lowName.includes(q)) score = 50;
      else if (lowRel.includes(q)) score = 30;
      if (score >= 0) scored.push({ score, type: 'file', path: full, rel, name: ent.name, isDir: false });
      if (scored.length >= limit * 8) break;
    }
  }
  scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
  return scored.slice(0, limit).map(({ score, ...rest }) => rest);
}

module.exports = { atQuery, listFiles };

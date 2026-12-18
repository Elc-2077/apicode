/**
 * 拖拽文件的文本规范化（纯函数 + 本地文件系统校验）。
 *
 * 终端里把文件从资源管理器拖进输入框，本质上是终端往 stdin 粘贴一段文本：
 *   Windows Terminal： "C:\Users\me\a b.txt" 或 "C:\a.txt" "C:\b.txt"
 *   VS Code / PowerShell： & 'C:\Users\me\a b.txt'
 *   部分终端 / iTerm2：   file:///C:/Users/me/a%20b.txt
 * 这里把文本里「确实存在于本地」的路径 token 统一成可读的绝对路径（含空格时加双引号），
 * 其余内容原样保留；不存在的路径不动（避免误伤普通文本）。
 */

const fs = require('fs');
const path = require('path');

function fileUriToPath(raw) {
  let s = String(raw || '').trim();
  if (!/^file:\/\//i.test(s)) return null;
  try {
    s = s.replace(/^file:\/\//i, '');
    // file:///C:/xxx → C:/xxx；file://localhost/C:/xxx → C:/xxx
    s = s.replace(/^localhost(?=\/)/i, '');
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    return decodeURIComponent(s);
  } catch (e) {
    return null;
  }
}

function stripQuotes(s) {
  const t = String(s || '').trim();
  if (t.length >= 2) {
    const a = t[0], b = t[t.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'") || (a === '`' && b === '`')) {
      return t.slice(1, -1);
    }
  }
  return t;
}

function resolveExisting(candidate, cwd) {
  let p = stripQuotes(candidate);
  const uri = fileUriToPath(p);
  if (uri != null) p = uri;
  p = p.trim();
  if (!p) return null;
  // PowerShell 的 & '...' 形式
  p = p.replace(/^&\s+/, '');
  p = stripQuotes(p);
  if (!p) return null;
  try {
    const abs = path.resolve(cwd || process.cwd(), p);
    if (fs.existsSync(abs)) return abs;
  } catch (e) { /* 非法路径 */ }
  return null;
}

/** 含空白或引号时加双引号，方便直接交给模型/工具当路径参数 */
function quotePath(p) {
  if (/[\s"'`]/.test(p)) return '"' + String(p).replace(/"/g, '\\"') + '"';
  return p;
}

/**
 * 把粘贴/拖入文本里的本地路径 token 规范化为绝对路径。
 * @param {string} text
 * @param {{cwd?:string}} [opts]
 * @returns {{ text: string, paths: string[] }} text = 规范化后的整段文本；paths = 命中并替换的路径（绝对路径）
 */
function normalizeDroppedText(text, opts = {}) {
  const src = String(text == null ? '' : text);
  const cwd = opts.cwd || process.cwd();
  if (!src.trim()) return { text: src, paths: [] };

  // 整段就是一个路径（可能未加引号且含空格）：优先按整体判断
  const whole = resolveExisting(src.trim(), cwd);
  if (whole) {
    return { text: quotePath(whole), paths: [whole] };
  }

  // 逐 token 处理：file:// 链接 / 带引号 / PowerShell & '...' / 普通非空白串
  const tokenRe = /file:\/\/[^\s"'<>]+|&\s*(?:"[^"]*"|'[^']*')|"[^"]*"|'[^']*'|`[^`]*`|[^\s]+/g;
  const paths = [];
  const out = src.replace(tokenRe, (tok) => {
    const abs = resolveExisting(tok, cwd);
    if (!abs) return tok;
    // 只把真正的本地路径算作拖入文件：纯相对单词（如 README.md）若在当前目录存在也算，合理
    paths.push(abs);
    return quotePath(abs);
  });
  return { text: out, paths };
}

module.exports = {
  normalizeDroppedText,
  resolveExisting,
  quotePath,
  fileUriToPath
};

/**
 * 改动影响面提示：模型修改函数签名、接口或导出名时，自动用 code-index / findReferences
 * 把其他文件的调用点列表精简附在编辑工具返回值里，防止改了定义漏改调用方。
 *
 * 做法：对比编辑前后的文本，提取导出符号（ESM export / CommonJS module.exports / exports.x）及其签名；
 * 签名变化 / 删除 / 新增的符号，用代码索引找其他文件的引用（调用点），按文件聚合输出精简列表。
 * 配置：config.autoImpact === false 可关闭；结果最多列出 20 处引用、6 个文件。
 */

const path = require('path');

const MAX_SYMBOLS = 8;
const MAX_REFS = 20;
const MAX_FILES = 6;

function normalizeText(s) { return String(s == null ? '' : s).replace(/\r\n/g, '\n'); }

function cleanSig(line) {
  return String(line || '')
    .replace(/\r?\n.*$/, '')
    .replace(/\s+/g, ' ')
    .replace(/\{\s*$/, '')
    .trim()
    .slice(0, 160);
}

/** 在源码里找本地声明的签名（只取函数名 + 参数 / 类名 / 常量首行，不包含函数体，避免只改函数体也误报） */
function findLocalSig(src, name) {
  const esc = String(name).replace(/\$/g, '\\$');
  let m = new RegExp(`^\\s*(?:async\\s+)?function\\*?\\s+${esc}\\s*(\\([^)]*\\))`, 'm').exec(src);
  if (m) return `function ${name}${m[1].replace(/\s+/g, ' ')}`;
  m = new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+${esc}\\b`, 'm').exec(src);
  if (m) return `class ${name}`;
  m = new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*([^\\n]*)`, 'm').exec(src);
  if (m) {
    const rhs = m[1].trim();
    const fn = /^(?:async\s+)?(?:function\s*[A-Za-z_$]*\s*)?(\([^)]*\))\s*(?:=>)?\s*\{?/.exec(rhs);
    if (fn) return `${name}${fn[1].replace(/\s+/g, ' ')}`;
    return `${name} = ${cleanSig(rhs)}`;
  }
  return '';
}

function addSym(map, name, sig, kind) {
  const n = String(name || '').trim();
  if (!n || n === 'default') return;
  if (!/^[A-Za-z_$][\w$]*$/.test(n)) return;
  map.set(n, { name: n, sig: sig || '', kind: kind || 'value' });
}

/** 按顶层逗号拆分（忽略括号 / 花括号 / 字符串里的逗号），用于解析单行对象字面量 */
function splitTopLevel(text) {
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { if (i + 1 < text.length) { cur += text[++i]; } continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '{' || ch === '[') { depth++; cur += ch; continue; }
    if (ch === ')' || ch === '}' || ch === ']') { depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * 提取一个源码文本里的导出符号及其签名。
 * @param {string} text
 * @returns {Map<string, {name:string, sig:string, kind:string}>}
 */
function extractExports(text) {
  const src = normalizeText(text);
  const map = new Map();
  const lines = src.split('\n');

  // ESM：export [default] [async] function/class/const/let/var name ...
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = /^\s*export\s+(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*(\([^)]*\))/.exec(line);
    if (m) { addSym(map, m[1], `function ${m[1]}${m[2].replace(/\s+/g, ' ')}`, 'function'); continue; }
    m = /^\s*export\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) { addSym(map, m[1], `class ${m[1]}`, 'class'); continue; }
    m = /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(=)?/.exec(line);
    if (m) {
      // 取声明首行（含箭头函数参数列表 / 类型标注）作为签名
      let sig = cleanSig(line.replace(/^\s*export\s+/, ''));
      if (!m[2]) {
        // 类型 / 接口声明：export interface Foo { / export type Foo = ...
        const t = /^\s*export\s+(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
        if (t) { addSym(map, t[2], `${t[1]} ${t[2]}`, t[1]); continue; }
      }
      addSym(map, m[1], sig, 'value');
      continue;
    }
    m = /^\s*export\s+(?:declare\s+)?(interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) { addSym(map, m[2], `${m[1]} ${m[2]}`, m[1]); continue; }
    // export { a, b as c }
    m = /^\s*export\s*\{([^}]*)\}/.exec(line);
    if (m) {
      for (const part of m[1].split(',')) {
        const seg = part.trim().split(/\s+as\s+/);
        const local = (seg[0] || '').trim();
        const exported = (seg[seg.length - 1] || '').trim();
        if (!exported || exported === 'default') continue;
        // 签名取本地声明的首行（若能在同文件里找到）
        let sig = '';
        const re = new RegExp(`^\\s*(?:async\\s+)?(?:function|class|const|let|var)\\s+${local.replace(/\$/g, '\\$')}\\b.*$`, 'm');
        const hit = re.exec(src);
        if (hit) sig = cleanSig(hit[0]);
        addSym(map, exported, sig || `export { ${local} }`, 'value');
      }
      continue;
    }
    // export default function name(...) / export default name
    m = /^\s*export\s+default\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (m) { addSym(map, m[1], cleanSig(line.replace(/^\s*export\s+default\s+/, '')), 'default'); continue; }
  }

  // CommonJS：exports.name = / module.exports.name =
  const reCjs = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=\s*(.*)$/gm;
  let m;
  while ((m = reCjs.exec(src)) !== null) {
    const name = m[1];
    const rhs = m[2] || '';
    let sig = `${name} = ${cleanSig(rhs)}`;
    const fn = /^(?:async\s+)?function\s*[A-Za-z_$]*\s*(\([^)]*\))/.exec(rhs);
    if (fn) sig = `${name}${fn[1].replace(/\s+/g, ' ')}`;
    addSym(map, name, sig, 'value');
  }
  // module.exports = { a, b: c, d: function(...) {} }（单行或多行浅层对象）
  const reObj = /module\.exports\s*=\s*\{([\s\S]*?)\}\s*;?/g;
  while ((m = reObj.exec(src)) !== null) {
    const body = m[1];
    // 单行对象（{ greet, other }）按顶层逗号拆分；多行对象逐行解析
    const parts = body.includes('\n') ? body.split('\n') : splitTopLevel(body);
    for (const rawLine of parts) {
      const line = rawLine.trim().replace(/,$/, '');
      if (!line || line.startsWith('//') || line.startsWith('*')) continue;
      // 只取顶层浅层键：name / name: value / name(params) { / 'name': ...
      const kv = /^['"]?([A-Za-z_$][\w$]*)['"]?\s*(?::\s*(.*)|(\([^)]*\)\s*\{?.*))?$/.exec(line);
      if (!kv) continue;
      const name = kv[1];
      if (['if', 'for', 'while', 'return', 'const', 'let', 'var', 'function'].includes(name)) continue;
      const rhs = kv[2] != null ? kv[2] : (kv[3] || '');
      let sig = `${name} = ${cleanSig(rhs)}`;
      const fn = /^(?:async\s+)?(?:function\s*[A-Za-z_$]*\s*)?(\([^)]*\))\s*(?:=>)?\s*\{?/.exec(rhs || '');
      if (fn && rhs) sig = `${name}${fn[1].replace(/\s+/g, ' ')}`;
      // 简写属性（module.exports = { greet }）：签名取同文件里该本地声明的首行，才能感知参数变化
      if (!rhs.trim()) { const local = findLocalSig(src, name); if (local) sig = local; }
      addSym(map, name, sig, 'value');
    }
  }
  // module.exports = function name(...) / module.exports = class Name
  m = /^\s*module\.exports\s*=\s*(?:async\s+)?function\s*([A-Za-z_$][\w$]*)?\s*(\([^)]*\))/m.exec(src);
  if (m) {
    const name = m[1] || path.basename('module');
    addSym(map, name, `function ${name}${m[2].replace(/\s+/g, ' ')}`, 'function');
  }
  return map;
}

/**
 * 对比编辑前后的导出符号，返回新增 / 删除 / 签名变化的符号。
 * @returns {Array<{name:string, kind:'added'|'removed'|'changed', oldSig?:string, newSig?:string}>}
 */
function diffExports(oldText, newText) {
  const before = extractExports(oldText);
  const after = extractExports(newText);
  const out = [];
  for (const [name, a] of after) {
    const b = before.get(name);
    if (!b) out.push({ name, kind: 'added', newSig: a.sig });
    else if (b.sig !== a.sig) out.push({ name, kind: 'changed', oldSig: b.sig, newSig: a.sig });
  }
  for (const [name, b] of before) {
    if (!after.has(name)) out.push({ name, kind: 'removed', oldSig: b.sig });
  }
  return out;
}

/**
 * 分析一组编辑的影响面。
 * @param {Array<{path?:string, absPath?:string, oldText?:string, newText?:string}>} diffs
 * @param {{ rootDir?: string, cacheDir?: string, limit?: number, index?: any }} [opts]
 * @returns {{ symbols: Array<object>, refs: Array<object>, files: string[], text: string } | null}
 */
function analyzeImpact(diffs, opts = {}) {
  const list = Array.isArray(diffs) ? diffs : [];
  const rootDir = path.resolve(opts.rootDir || process.cwd());
  const symbols = [];
  for (const d of list) {
    if (!d || d.oldText == null || d.newText == null) continue;
    if (normalizeText(d.oldText) === normalizeText(d.newText)) continue;
    const rel = String(d.path || (d.absPath ? path.relative(rootDir, d.absPath) : '')).replace(/\\/g, '/');
    const changes = diffExports(d.oldText, d.newText);
    for (const c of changes) symbols.push(Object.assign({ file: rel, absPath: d.absPath || (rel ? path.join(rootDir, rel) : '') }, c));
  }
  if (!symbols.length) return null;
  // 只对可能影响调用方的符号（删除 / 签名变化 / 新增）找引用；新增的一般没有旧调用方，但可能覆盖同名符号，也查一下
  let index = opts.index;
  if (!index) {
    try { index = require('./code-index').buildCodeIndex(rootDir, { cacheDir: opts.cacheDir }); } catch (e) { index = null; }
  }
  const refs = [];
  const files = new Set();
  if (index && typeof index.files !== 'undefined') {
    let codeIndex = null;
    try { codeIndex = require('./code-index'); } catch (e) { codeIndex = null; }
    for (const s of symbols.slice(0, MAX_SYMBOLS)) {
      if (!codeIndex || typeof codeIndex.findReferences !== 'function') break;
      let r = null;
      try { r = codeIndex.findReferences(index, s.name, { limit: 60, skipMembers: s.kind === 'added' ? false : false }); } catch (e) { r = null; }
      if (!r || !r.ok) continue;
      const other = (r.refs || []).filter(x => {
        const rel = String(x.rel || '').replace(/\\/g, '/');
        if (s.file && rel === s.file) return false;
        return x.kind !== 'definition';
      });
      for (const x of other) {
        files.add(x.rel);
        refs.push({ symbol: s.name, change: s.kind, rel: String(x.rel || '').replace(/\\/g, '/'), line: x.line, col: x.col, kind: x.kind, text: x.text || '' });
      }
    }
  }
  const limit = Number(opts.limit) > 0 ? Math.floor(Number(opts.limit)) : MAX_REFS;
  const shownRefs = refs.slice(0, limit);
  const shownFiles = Array.from(files).slice(0, MAX_FILES);
  const text = formatImpact({ symbols, refs, files: Array.from(files) }, { limit, maxFiles: MAX_FILES });
  return { symbols, refs: shownRefs, totalRefs: refs.length, files: shownFiles, text };
}

/**
 * 格式化影响面提示（附在编辑工具返回值末尾）。
 * @param {{symbols:Array<object>, refs:Array<object>, files:string[]}} impact
 * @param {{ limit?: number, maxFiles?: number }} [opts]
 */
function formatImpact(impact, opts = {}) {
  if (!impact || !impact.symbols || !impact.symbols.length) return '';
  const limit = Number(opts.limit) > 0 ? Math.floor(Number(opts.limit)) : MAX_REFS;
  const maxFiles = Number(opts.maxFiles) > 0 ? Math.floor(Number(opts.maxFiles)) : MAX_FILES;
  const lines = [];
  const symText = impact.symbols.slice(0, MAX_SYMBOLS).map(s => {
    const tag = s.kind === 'added' ? '新增导出' : (s.kind === 'removed' ? '删除导出' : '签名变化');
    let detail = '';
    if (s.kind === 'changed') detail = `（${s.oldSig || '?'} → ${s.newSig || '?'}）`;
    else if (s.kind === 'added') detail = `（${s.newSig || ''}）`;
    return `${s.name} [${tag}]${detail}${s.file ? ' @ ' + s.file : ''}`;
  }).join('；');
  lines.push(`【影响面】本次编辑改动了导出符号：${symText}`);
  const refs = impact.refs || [];
  if (!refs.length) {
    lines.push('未在代码索引中发现其他文件的引用（如果该符号被外部项目 / 动态调用使用，仍请自行核对）。');
  } else {
    const byFile = new Map();
    for (const r of refs) {
      if (!byFile.has(r.rel)) byFile.set(r.rel, []);
      byFile.get(r.rel).push(r);
    }
    const total = impact.totalRefs || refs.length;
    lines.push(`其他文件共有 ${total} 处引用，修改后请同步检查调用方${total > refs.length ? `（仅列出前 ${Math.min(limit, refs.length)} 处）` : ''}：`);
    let shown = 0;
    for (const rel of impact.files && impact.files.length ? impact.files : Array.from(byFile.keys())) {
      if (shown >= maxFiles) break;
      const list = byFile.get(rel);
      if (!list || !list.length) continue;
      const locs = list.slice(0, 6).map(r => `${r.line}:${r.col || 1} [${r.symbol} ${r.kind}]`).join('，');
      const more = list.length > 6 ? ` 等 ${list.length} 处` : '';
      lines.push(`  - ${rel}：${locs}${more}`);
      shown++;
    }
    if (byFile.size > maxFiles) lines.push(`  …另有 ${byFile.size - maxFiles} 个文件引用`);
  }
  return lines.join('\n');
}

module.exports = { extractExports, diffExports, analyzeImpact, formatImpact, MAX_REFS, MAX_SYMBOLS };

/**
 * 轻量符号索引：不依赖语言服务器，用正则扫描常见语言源码，
 * 提供「按名称搜索符号（函数 / 类 / 方法 / 接口 / 变量）」的快速定位能力。
 * 支持 .js/.jsx/.mjs/.cjs/.ts/.tsx/.py/.go/.rs/.java/.kt/.cs/.rb/.php/.c/.h/.cpp/.hpp/.swift
 */
const fs = require('fs');
const path = require('path');

const IGNORE_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.nuxt', '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.idea', '.vscode']);
const EXT_LANG = {
  '.js': 'js', '.jsx': 'js', '.mjs': 'js', '.cjs': 'js',
  '.ts': 'ts', '.tsx': 'ts', '.mts': 'ts', '.cts': 'ts',
  '.py': 'py', '.go': 'go', '.rs': 'rs', '.java': 'java', '.kt': 'java',
  '.cs': 'csharp', '.rb': 'ruby', '.php': 'php',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp', '.swift': 'swift'
};

const PATTERNS = {
  js: [
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/, kind: 'function' },
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
    { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/, kind: 'function' },
    { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/, kind: 'variable' },
    { re: /^\s*(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/, kind: 'method' },
    { re: /^\s*(?:export\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)/, kind: 'type' }
  ],
  py: [
    { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: 'function' },
    { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^([A-Za-z_]\w*)\s*(?::[^=]+)?=\s*/, kind: 'variable' }
  ],
  go: [
    { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
    { re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, kind: 'type' },
    { re: /^\s*(?:var|const)\s+([A-Za-z_]\w*)/, kind: 'variable' }
  ],
  rs: [
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type)\s+([A-Za-z_]\w*)/, kind: 'type' },
    { re: /^\s*(?:pub\s+)?(?:const|static)\s+([A-Za-z_]\w*)/, kind: 'variable' }
  ],
  java: [
    { re: /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:[\w<>\[\],.?]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws[^{]+)?\{/, kind: 'method' }
  ],
  csharp: [
    { re: /^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:abstract\s+)?(?:partial\s+)?(?:class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:async\s+)?(?:override\s+)?(?:virtual\s+)?[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: 'method' }
  ],
  ruby: [
    { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!]?)/, kind: 'function' },
    { re: /^\s*(?:class|module)\s+([A-Za-z_]\w*)/, kind: 'class' }
  ],
  php: [
    { re: /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
    { re: /^\s*(?:abstract\s+|final\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' }
  ],
  c: [
    { re: /^\s*(?:static\s+|inline\s+|extern\s+)*[A-Za-z_][\w\s*]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: 'function' },
    { re: /^\s*(?:typedef\s+)?(?:struct|enum|union)\s+([A-Za-z_]\w*)/, kind: 'type' }
  ],
  cpp: [
    { re: /^\s*(?:static\s+|inline\s+|virtual\s+|explicit\s+)*[A-Za-z_][\w:<>*&\s]*\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{/, kind: 'function' },
    { re: /^\s*(?:class|struct|enum|namespace)\s+([A-Za-z_]\w*)/, kind: 'class' }
  ],
  swift: [
    { re: /^\s*(?:public|private|internal|open|fileprivate)?\s*(?:static\s+)?(?:override\s+)?func\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:public|private|internal|open)?\s*(?:final\s+)?(?:class|struct|enum|protocol|extension)\s+([A-Za-z_]\w*)/, kind: 'class' }
  ]
};
PATTERNS.ts = PATTERNS.js;
PATTERNS.tsx = PATTERNS.js;

function langFor(file) {
  return EXT_LANG[path.extname(file).toLowerCase()] || null;
}

/** 从单个文件内容中提取符号 */
function extractSymbolsFromText(text, file, lang) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  const pats = PATTERNS[lang] || [];
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const trimmed = line.trim();
    if (inBlockComment) {
      const end = line.indexOf('*/');
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    if (/^\/\*/.test(trimmed) && !trimmed.includes('*/')) { inBlockComment = true; continue; }
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) continue;
    for (const p of pats) {
      const m = p.re.exec(line);
      if (!m) continue;
      const name = m[1];
      if (!name || name.length > 100) continue;
      // JS 方法匹配容易误命中 if/for/while/switch/catch 等关键字
      if (lang === 'js' || lang === 'ts') {
        if (p.kind === 'method' && /^(if|for|while|switch|catch|function|return|else|do|try|with)$/.test(name)) continue;
        if (p.kind === 'variable' && /^(module|exports|require|const|let|var)$/.test(name)) continue;
      }
      out.push({ name, kind: p.kind, file, line: i + 1, text: trimmed.slice(0, 160) });
      break;
    }
  }
  return out;
}

/** 递归收集源码文件 */
function listSourceFiles(rootDir, opts = {}) {
  const root = path.resolve(rootDir || '.');
  const maxFiles = opts.maxFiles || 20000;
  const files = [];
  const stack = [root];
  while (stack.length && files.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name) || (opts.ignore && opts.ignore.includes(ent.name))) continue;
        stack.push(full);
      } else if (ent.isFile()) {
        if (langFor(ent.name)) files.push(full);
        if (files.length >= maxFiles) break;
      }
    }
  }
  return files;
}

/**
 * 搜索符号。
 * @param {object} opts
 * @param {string} opts.query      符号名关键字（不区分大小写；支持精确匹配优先）
 * @param {string} [opts.rootDir]  搜索根目录
 * @param {string} [opts.path]     限定子目录 / 文件
 * @param {string} [opts.kind]     function / class / method / variable / type
 * @param {number} [opts.limit=50]
 * @param {string} [opts.lang]     限定语言
 * @param {boolean} [opts.exact]   只返回名称完全相同的符号
 * @returns {{ok:boolean, symbols:Array, total:number, scanned:number, error?:string}}
 */
function searchSymbols(opts = {}) {
  const rootDir = path.resolve(opts.rootDir || '.');
  const query = String(opts.query == null ? '' : opts.query).trim();
  if (!query) return { ok: false, error: '缺少 query（要搜索的符号名）', symbols: [], total: 0, scanned: 0 };
  const base = opts.path ? path.resolve(rootDir, opts.path) : rootDir;
  let files;
  try {
    const st = fs.statSync(base);
    files = st.isFile() ? [base] : listSourceFiles(base, opts);
  } catch (e) {
    return { ok: false, error: `路径不存在: ${base}`, symbols: [], total: 0, scanned: 0 };
  }
  const q = query.toLowerCase();
  const kind = opts.kind ? String(opts.kind).toLowerCase() : '';
  const limit = Math.max(1, Math.min(500, opts.limit || 50));
  const matches = [];
  let total = 0;
  let scanned = 0;
  for (const file of files) {
    const lang = langFor(file);
    if (!lang) continue;
    if (opts.lang && lang !== String(opts.lang).toLowerCase()) continue;
    let text;
    try {
      const st = fs.statSync(file);
      if (st.size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(file, 'utf-8');
    } catch (e) { continue; }
    scanned++;
    const syms = extractSymbolsFromText(text, file, lang);
    for (const s of syms) {
      if (kind && s.kind !== kind) continue;
      const low = s.name.toLowerCase();
      if (opts.exact ? low !== q : !low.includes(q)) continue;
      total++;
      if (matches.length < limit) matches.push(s);
    }
  }
  matches.sort((a, b) => {
    const ae = a.name.toLowerCase() === q ? 0 : (a.name.toLowerCase().startsWith(q) ? 1 : 2);
    const be = b.name.toLowerCase() === q ? 0 : (b.name.toLowerCase().startsWith(q) ? 1 : 2);
    if (ae !== be) return ae - be;
    return a.name.localeCompare(b.name) || a.file.localeCompare(b.file) || a.line - b.line;
  });
  return { ok: true, symbols: matches, total, scanned, truncated: total > matches.length };
}

/** 列出单个文件的全部符号 */
function listSymbols(file) {
  const abs = path.resolve(file);
  const lang = langFor(abs);
  if (!lang) return { ok: false, error: `不支持的文件类型: ${path.basename(abs)}`, symbols: [] };
  try {
    return { ok: true, symbols: extractSymbolsFromText(fs.readFileSync(abs, 'utf-8'), abs, lang) };
  } catch (e) {
    return { ok: false, error: e.message, symbols: [] };
  }
}

function formatSymbols(r, rootDir) {
  if (!r.ok) return `❌ ${r.error}`;
  if (!r.symbols.length) return `未找到匹配的符号（扫描了 ${r.scanned || 0} 个文件）。`;
  const rel = (f) => { try { return path.relative(rootDir || process.cwd(), f).replace(/\\/g, '/') || f; } catch (e) { return f; } };
  const lines = r.symbols.map(s => `${rel(s.file)}:${s.line}  [${s.kind}] ${s.name}${s.text ? '  — ' + s.text : ''}`);
  return `找到 ${r.total} 个符号${r.truncated ? `（显示前 ${r.symbols.length} 个）` : ''}：\n` + lines.join('\n');
}

module.exports = { extractSymbolsFromText, listSourceFiles, searchSymbols, listSymbols, formatSymbols, langFor };

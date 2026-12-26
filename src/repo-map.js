/**
 * 仓库地图（Repo Map）+ 代码语义检索（TF-IDF）。
 *
 * 不依赖 tree-sitter / 外部服务：用 symbol-index 的多语言正则提取符号，再补充 import 关系图，
 * 按「符号数量 + 被引用次数 + 文件规模」给文件排序，生成紧凑的仓库结构概览（适合塞进上下文）。
 *
 * 缓存：~/.api-usage-tracker/cache/repo-map/<root-hash>.json
 *   每个文件记录 mtimeMs + size，未变化的文件直接复用上次解析结果，二次构建只扫变更文件。
 *
 * 提供：
 *   buildRepoMap(rootDir, opts)   → { rootDir, files: [...], edges, builtAt, scanned, reused }
 *   renderRepoMap(map, opts)      → 紧凑文本（支持 focus 关键字加权、maxChars 截断）
 *   searchCode(rootDir, query, opts) → 基于 TF-IDF 余弦相似度的文件排序 + 命中行
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const symbolIndex = require('./symbol-index');
const codeIndex = require('./code-index');
const graph = require('./code-graph');

const IGNORE_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.nuxt', '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.apicode']);

const IMPORT_PATTERNS = [
  /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/,
  /^\s*export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/,
  /require\(\s*['"]([^'"]+)['"]\s*\)/,
  /^\s*from\s+([A-Za-z0-9_.]+)\s+import\b/,
  /^\s*import\s+([A-Za-z0-9_.]+)/,
  /^\s*use\s+([A-Za-z0-9_:]+)/,
  /^\s*#include\s+[<"]([^>"]+)[>"]/
];

function extractImports(text, lang) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (lang === 'go') {
      const m = /^\s*(?:import\s+)?(?:[._\w]+\s+)?["\x60]([\w./-]+)["\x60]/.exec(line);
      if (m) out.push(m[1]);
    }
    if (lang === 'js' || lang === 'ts') {
      for (const m of line.matchAll(/(?:from\s*|(?:require|import)\s*\(\s*)['"]([^'"]{1,180})['"]/g)) out.push(m[1]);
    }
    for (const re of IMPORT_PATTERNS) {
      const m = re.exec(line);
      if (!m) continue;
      const spec = String(m[1] || '').trim();
      if (spec && spec.length < 200 && !out.includes(spec)) out.push(spec);
      break;
    }
  }
  return [...new Set(out)].slice(0, 200);
}

function cacheDirFor(opts = {}) {
  return opts.cacheDir || require('./paths').cacheDir('repo-map');
}

function rootHash(rootDir) {
  const abs = path.resolve(rootDir || process.cwd());
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

function readCache(file) {
  try {
    if (!fs.existsSync(file)) return {};
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && data.files && typeof data.files === 'object' ? data.files : {};
  } catch (e) { return {}; }
}

function writeCache(file, files) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ files }), 'utf8');
  } catch (e) { /* 缓存写失败不影响结果 */ }
}

function resolveImport(spec, fromFile, allFiles, root) {
  if (!spec || /^node:|^[a-z]+:/.test(spec)) return null;
  const fromDir = path.dirname(fromFile);
  const candidates = [];
  if (fromFile.endsWith('.py')) {
    const prefix = spec.match(/^\.+/)?.[0].length || 0;
    const suffix = spec.slice(prefix).replace(/\./g,path.sep);
    for (const start of prefix ? [path.resolve(fromDir,'../'.repeat(prefix-1))] : [fromDir,root || fromDir,path.dirname(fromDir)]) {
      const mod = path.resolve(start,suffix);
      candidates.push(mod+'.py',path.join(mod,'__init__.py'));
    }
  } else if (spec.startsWith('.')) {
    const base = path.resolve(fromDir, spec);
    candidates.push(base);
    if (/\.m?js$/.test(base)) candidates.push(base.replace(/\.m?js$/,'.ts'),base.replace(/\.m?js$/,'.tsx'));
    for (const ext of ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.py', '.go', '.rs']) candidates.push(base + ext);
    for (const ext of ['.js', '.ts', '.jsx', '.tsx', '.py']) candidates.push(path.join(base, 'index' + ext));
  } else if (spec.startsWith('@/') && root) {
    const base = path.resolve(root,'src',spec.slice(2));
    for (const ext of ['.js','.jsx','.ts','.tsx','/index.js','/index.ts']) candidates.push(base+ext);
  } else if (spec.startsWith('/')) {
    candidates.push(spec);
  } else {
    // Python 点分模块 / 其他：按相对路径尾部匹配
    const rel = spec.replace(/\./g, path.sep);
    candidates.push(path.resolve(fromDir, rel + '.py'));
    candidates.push(path.resolve(path.dirname(fromDir), rel + '.py'));
  }
  for (const c of candidates) {
    if (allFiles.has(c)) return c;
  }
  return null;
}

/**
 * 构建仓库地图。
 * @param {string} rootDir
 * @param {{maxFiles?:number, cache?:boolean, cacheDir?:string, force?:boolean}} [opts]
 */
function buildRepoMap(rootDir, opts = {}) {
  const root = path.resolve(rootDir || process.cwd());
  const maxFiles = opts.maxFiles || 5000;
  const useCache = opts.cache !== false;
  const cacheFile = path.join(cacheDirFor(opts), 'repo-' + rootHash(root) + '.json');
  const prev = useCache && !opts.force ? readCache(cacheFile) : {};
  const nextCache = {};
  const files = [];
  const absSet = new Set();
  let reused = 0;

  const stack = [root];
  let seen = 0;
  while (stack.length && seen < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      if (seen >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (!IGNORE_DIRS.has(ent.name)) stack.push(full); continue; }
      if (!ent.isFile()) continue;
      const lang = symbolIndex.langFor(ent.name);
      if (!lang) continue;
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (st.size > 2 * 1024 * 1024) continue;
      seen++;
      const rel = path.relative(root, full).replace(/\\/g, '/');
      const relKey = path.resolve(full);
      absSet.add(relKey);
      const cached = prev[relKey];
      if (cached && cached.freq && cached.calls && cached.ctimeMs === st.ctimeMs && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        reused++;
        files.push(Object.assign({}, cached, { file: full, rel }));
        nextCache[relKey] = cached;
        continue;
      }
      let text = '';
      try { text = fs.readFileSync(full, 'utf8'); } catch (e) { continue; }
      let symbols, ast;
      if ((lang === 'js' || lang === 'ts') && codeIndex.hasTypeScript()) {
        // JS/TS 用真正的 AST 提取定义（排除函数内局部变量），比正则更准
        const seenSym = new Set();
        symbols = [];
        ast = codeIndex.parseFile(text, full, lang);
        for (const d of ast.defs) {
          if (d.local || d.kind === 'property') continue;
          const key = d.kind + '|' + d.name + '|' + (d.container || '');
          if (seenSym.has(key)) continue;
          seenSym.add(key);
          symbols.push({ name: d.container && d.kind === 'method' ? d.container + '.' + d.name : d.name, kind: d.kind, line: d.line });
        }
      } else {
        symbols = symbolIndex.extractSymbolsFromText(text, full, lang).map(s => ({ name: s.name, kind: s.kind, line: s.line }));
      }
      const imports = extractImports(text, lang);
      const rec = { ...graph.metadata(text,ast), ctimeMs: st.ctimeMs, ino:st.ino, mtimeMs: st.mtimeMs, size: st.size, lang, lines: text.split(/\r?\n/).length, symbols, imports, endpoints: require('./architecture').endpoints(text) };
      nextCache[relKey] = rec;
      files.push(Object.assign({}, rec, { file: full, rel }));
    }
  }
  if (useCache && (reused !== files.length || Object.keys(prev).length !== files.length)) writeCache(cacheFile, nextCache);

  // 解析 import → 文件边
  const edges = [];
  const incoming = new Map();
  const byAbs = new Map(files.map(f => [path.resolve(f.file), f]));
  for (const f of files) {
    for (const spec of f.imports || []) {
      const target = resolveImport(spec, path.resolve(f.file), absSet, root);
      if (!target || target === path.resolve(f.file)) continue;
      const to = byAbs.get(target);
      if (!to) continue;
      edges.push({ from: f.rel, to: to.rel, spec });
      incoming.set(to.rel, (incoming.get(to.rel) || 0) + 1);
    }
  }
  for (const f of files) {
    f.incoming = incoming.get(f.rel) || 0;
    f.score = f.symbols.length * 2 + f.incoming * 4 + Math.log2(1 + (f.lines || 0));
  }
  files.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const calls = graph.edges(files, edges);
  return { rootDir: root, files, edges, calls, builtAt: Date.now(), scanned: files.length, reused };
}

/** 渲染紧凑仓库地图文本 */
function renderRepoMap(map, opts = {}) {
  if (!map || !Array.isArray(map.files)) return '';
  const maxChars = opts.maxChars || 6000;
  const focus = String(opts.focus || '').toLowerCase().trim();
  const focusTerms = focus ? focus.split(/\s+/).filter(Boolean) : [];
  let list = map.files.slice();
  if (focusTerms.length) {
    const scored = list.map((f, i) => {
      const hay = (f.rel + ' ' + (f.symbols || []).map(s => s.name).join(' ')).toLowerCase();
      let hit = 0;
      for (const t of focusTerms) if (hay.includes(t)) hit++;
      return { f, s: hit * 50 + (hit ? 0 : 0), i };
    });
    const anyHit = scored.some(x => x.s > 0);
    if (anyHit) list = scored.filter(x => x.s > 0).sort((a, b) => b.s - a.s || a.i - b.i).map(x => x.f).concat(scored.filter(x => x.s === 0).map(x => x.f));
  }
  const header = `仓库地图：${map.scanned} 个源码文件，${map.edges.length} 条内部依赖边（按重要性排序）`;
  const lines = [header];
  let used = header.length + 1;
  for (const f of list) {
    const syms = (f.symbols || []).slice(0, 14).map(s => s.name).join(', ');
    const more = (f.symbols || []).length > 14 ? ` …+${f.symbols.length - 14}` : '';
    const line = `${f.rel} (${f.lines} 行${f.incoming ? `, 被 ${f.incoming} 处引用` : ''})${syms ? ' — ' + syms + more : ''}`;
    if (used + line.length + 1 > maxChars) { lines.push(`…（还有 ${list.length - (lines.length - 1)} 个文件未显示，可传 focus 缩小范围）`); break; }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/** 读取文本文件并做 TF-IDF 语义检索（返回最相关的文件与命中行） */
function searchCode(rootDir, query, opts = {}) {
  const root = path.resolve(rootDir || process.cwd());
  const q = String(query == null ? '' : query).trim();
  if (!q) return { ok: false, error: '缺少 query', results: [] };
  const map = opts.map || buildRepoMap(root, { cacheDir: opts.cacheDir, force: opts.refresh, maxFiles: opts.maxFiles || 3000 });
  return graph.search(map,q,opts);
}

function formatSearchCode(r, maxChars = 6000) {
  if (!r.ok) return `❌ ${r.error}`;
  if (!r.results.length) return `未找到与「${r.query}」相关的代码。`;
  return r.results.map((x, i) => {
    const head = `${i + 1}. ${x.file}  (相关度 ${x.score})`;
    const hits = x.hits.map(h => `     ${h.line}: ${h.text}`).join('\n');
    const related = x.impact ? [...x.impact.tests.slice(0,3), ...x.impact.callers.slice(0,3)] : [];
    return [head + (x.why ? ' · ' + x.why : ''), hits, related.length ? '     相关测试与引用方 · ' + related.join(', ') : ''].filter(Boolean).join('\n');
  }).join('\n').slice(0,Math.max(200,Math.min(20000,Number(maxChars)||6000)));
}

module.exports = { buildRepoMap, renderRepoMap, searchCode, formatSearchCode, extractImports, resolveImport, rootHash, cacheDirFor };

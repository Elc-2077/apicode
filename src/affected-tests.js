/**
 * 分层自动验证 —— 受影响单测：
 *   单文件改动后，按依赖映射（require / import 反向图）只跑受影响的相关单测（秒级反馈）；
 *   全部收尾再跑全量构建与测试（由 run_tests --full / run_build 与验收闸门负责）。
 * 做法：
 *   1. 扫描项目源码（js/ts/jsx/tsx/mjs/cjs），解析相对路径的 require / import / export from 建立反向依赖图；
 *   2. 从改动文件出发沿反向边做 BFS，收集所有（传递）依赖它的测试文件（*.test.* / *.spec.* / test|tests|__tests__ 目录下）；
 *   3. 按项目测试框架（jest / vitest / node:test）只跑这些测试文件，带超时。
 */

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor', '.next', '.cache', 'coverage', '.apicode', '.apicode-worktrees', '__pycache__']);
const CODE_EXTS = ['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];
const RESOLVE_EXTS = ['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.json', '/index.js', '/index.ts', '/index.tsx', '/index.jsx'];

function isTestFile(file) {
  const p = String(file || '').replace(/\\/g, '/');
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(p)) return true;
  if (/(^|\/)(__tests__|tests?)\/[^/]+\.[cm]?[jt]sx?$/.test(p)) return true;
  return false;
}

function extractSpecifiers(text) {
  const src = String(text || '');
  const specs = new Set();
  const patterns = [
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(src)) !== null) specs.add(m[1]);
  }
  return Array.from(specs);
}

function resolveSpecifier(fromFile, spec, rootDir) {
  const s = String(spec || '');
  if (!s || !(s.startsWith('./') || s.startsWith('../'))) return null;
  const base = path.resolve(path.dirname(fromFile), s);
  const candidates = [base].concat(RESOLVE_EXTS.map(ext => base + ext));
  for (const c of candidates) {
    try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch (e) { /* ignore */ }
  }
  // TS 里 import './x.js' 实际指向 x.ts
  if (/\.(js|mjs|cjs)$/.test(base)) {
    const stem = base.replace(/\.(js|mjs|cjs)$/, '');
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
      try { if (fs.existsSync(stem + ext)) return stem + ext; } catch (e) { /* ignore */ }
    }
  }
  return null;
}

/**
 * 建立反向依赖图。
 * @returns {{ rootDir:string, files:Map<string,{imports:string[]}>, dependents:Map<string,Set<string>>, tests:string[] }}
 */
function buildDependencyGraph(rootDir, opts = {}) {
  const root = path.resolve(rootDir || process.cwd());
  const maxFiles = opts.maxFiles || 4000;
  const all = [];
  const stack = [root];
  while (stack.length && all.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      if (all.length >= maxFiles) break;
      if (ent.isDirectory()) { if (!IGNORE_DIRS.has(ent.name)) stack.push(path.join(dir, ent.name)); continue; }
      if (!ent.isFile()) continue;
      if (CODE_EXTS.includes(path.extname(ent.name).toLowerCase())) all.push(path.join(dir, ent.name));
    }
  }
  const files = new Map();
  const dependents = new Map();
  const tests = [];
  for (const f of all) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf-8'); } catch (e) { continue; }
    const imports = [];
    for (const spec of extractSpecifiers(text)) {
      const target = resolveSpecifier(f, spec, root);
      if (!target) continue;
      imports.push(target);
      if (!dependents.has(target)) dependents.set(target, new Set());
      dependents.get(target).add(f);
    }
    files.set(f, { imports });
    if (isTestFile(f)) tests.push(f);
  }
  return { rootDir: root, files, dependents, tests };
}

/**
 * 给定改动文件列表，返回受影响的测试文件（绝对路径）。
 * @param {string[]} changedFiles 相对或绝对路径
 * @param {{ rootDir:string, dependents:Map<string,Set<string>>, tests?:string[] }} graph
 */
function affectedTestFiles(changedFiles, graph) {
  const root = graph.rootDir;
  const out = new Set();
  const seen = new Set();
  const queue = [];
  for (const f of changedFiles || []) {
    const abs = path.isAbsolute(f) ? path.resolve(f) : path.resolve(root, f);
    if (!seen.has(abs)) { seen.add(abs); queue.push(abs); }
  }
  while (queue.length) {
    const cur = queue.shift();
    if (isTestFile(cur) && (graph.tests ? graph.tests.includes(cur) || true : true)) out.add(cur);
    const deps = graph.dependents.get(cur);
    if (!deps) continue;
    for (const d of deps) {
      if (seen.has(d)) continue;
      seen.add(d);
      queue.push(d);
    }
  }
  return Array.from(out).sort();
}

function detectRunner(rootDir) {
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8')); } catch (e) { pkg = {}; }
  const deps = Object.assign({}, pkg.dependencies || {}, pkg.devDependencies || {});
  if (deps.vitest) return 'vitest';
  if (deps.jest) return 'jest';
  return 'node';
}

function quoteArg(s) { return /[\s"']/.test(s) ? '"' + String(s).replace(/"/g, '\\"') + '"' : s; }

function buildRunnerCommand(runner, relFiles) {
  const files = relFiles.map(quoteArg).join(' ');
  if (runner === 'vitest') return `npx vitest run ${files}`;
  if (runner === 'jest') return `npx jest ${files}`;
  return `node --test ${files}`;
}

function summarizeOutput(text) {
  const s = String(text || '');
  const lines = s.split(/\r?\n/).filter(l => /(^|\s)(ℹ|#)\s*(tests|pass|fail|suites)\b|Tests:|Test Suites:|passed|failed/i.test(l));
  if (lines.length) return lines.slice(-4).map(l => l.trim()).join('；').slice(0, 300);
  return s.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 300);
}

/**
 * 运行受影响的单测。
 * @param {{ rootDir:string, changedFiles:string[], timeoutMs?:number, graph?:object, run?:Function }} opts
 * @returns {Promise<{ ran:boolean, ok:boolean, files:string[], cmd:string, output:string, summary:string, text:string }>}
 */
async function runAffectedTests(opts = {}) {
  const root = path.resolve(opts.rootDir || process.cwd());
  const changed = (Array.isArray(opts.changedFiles) ? opts.changedFiles : []).filter(Boolean);
  if (!changed.length) return { ran: false, ok: true, files: [], cmd: '', output: '', summary: '', text: '' };
  // 只对代码文件做依赖映射（改 README / 配置不触发单测）
  const codeChanged = changed.filter(f => CODE_EXTS.includes(path.extname(String(f)).toLowerCase()));
  if (!codeChanged.length) return { ran: false, ok: true, files: [], cmd: '', output: '', summary: '', text: '' };
  const graph = opts.graph || buildDependencyGraph(root);
  const tests = affectedTestFiles(codeChanged, graph);
  if (!tests.length) return { ran: false, ok: true, files: [], cmd: '', output: '', summary: '', text: '' };
  const runner = opts.runner || detectRunner(root);
  const relFiles = tests.map(f => path.relative(root, f).replace(/\\/g, '/'));
  const cmd = buildRunnerCommand(runner, relFiles);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000;
  const run = opts.run || ((c, o) => new Promise((resolve) => {
    exec(c, { cwd: root, timeout: o.timeoutMs, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), timedOut: !!(error && error.killed) });
    });
  }));
  const res = await run(cmd, { timeoutMs });
  const output = ((res.stdout || '') + (res.stderr || '')).trim();
  const ok = res.code === 0 && !res.timedOut;
  const summary = summarizeOutput(output);
  const head = ok
    ? `✅ 受影响单测通过（${relFiles.length} 个测试文件：${relFiles.slice(0, 6).join(', ')}${relFiles.length > 6 ? ' …' : ''}）`
    : `❌ 受影响单测失败（${relFiles.length} 个测试文件${res.timedOut ? '，超时' : ''}，退出码 ${res.code}）`;
  const text = `【受影响单测】${head}\n$ ${cmd}${summary ? '\n' + summary : ''}${!ok && output ? '\n' + output.slice(-1500) : ''}\n（全部收尾前仍需运行全量测试 / 构建）`;
  return { ran: true, ok, files: relFiles, cmd, output, summary, text };
}

module.exports = { isTestFile, extractSpecifiers, resolveSpecifier, buildDependencyGraph, affectedTestFiles, detectRunner, buildRunnerCommand, runAffectedTests, CODE_EXTS };

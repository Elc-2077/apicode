/**
 * 质量闸门：
 *   1. 编辑后自动运行项目已配置的 lint / format 检查（eslint / prettier / ruff / flake8 / black / gofmt）
 *   2. 测试 / 构建失败时从输出中提取「失败摘要」，让模型更快定位问题
 *   3. 代码评审辅助：静态扫描（冲突标记、调试输出）+ 构造只读评审子 Agent 的提示词
 *
 * 所有检查命令都是只读的（--check / -l），不会改写文件；仅当 autoFormat=true 时才会调用格式化写入。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const JS_TS_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const PY_EXT = new Set(['.py', '.pyi']);
const CHECKABLE_EXT = new Set([...JS_TS_EXT, ...PY_EXT, '.go']);

// 代码评审子 Agent 只允许使用的只读工具
const REVIEW_TOOLS = [
  'read_file', 'list_dir', 'glob', 'grep', 'search_symbols', 'find_definition', 'find_references',
  'file_outline', 'call_graph', 'repo_map', 'search_code', 'diagnostics',
  'git_status', 'git_diff', 'git_log', 'git_blame'
];

function fileExists(p) {
  try { return fs.existsSync(p); } catch (e) { return false; }
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) { return null; }
}

function hasAny(root, names) {
  return names.some(n => fileExists(path.join(root, n)));
}

/** 优先使用项目本地 node_modules/.bin 里的可执行文件，避免 npx 联网下载 */
function localBin(root, name) {
  const dir = path.join(root, 'node_modules', '.bin');
  const names = process.platform === 'win32' ? [name + '.cmd', name] : [name];
  for (const n of names) {
    const p = path.join(dir, n);
    if (fileExists(p)) return `"${p.replace(/"/g, '\\"')}"`;
  }
  return null;
}

function quoteArg(s) {
  return '"' + String(s).replace(/"/g, '\\"') + '"';
}

/**
 * 检测项目里已配置的 lint / format 工具，返回针对单个文件的命令列表。
 * 返回 [{ name, kind: 'lint'|'format', cmd, writeCmd }]
 */
function buildQualityCommands(rootDir, filePath, opts = {}) {
  const root = path.resolve(rootDir || '.');
  const abs = path.resolve(root, filePath || '');
  const ext = path.extname(abs).toLowerCase();
  if (!CHECKABLE_EXT.has(ext)) return [];
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..')) return [];
  const q = quoteArg(rel);
  const out = [];
  const pkg = readJson(path.join(root, 'package.json')) || {};

  if (JS_TS_EXT.has(ext)) {
    const eslintCfg = hasAny(root, [
      'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts',
      '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml'
    ]) || !!(pkg && pkg.eslintConfig);
    if (eslintCfg) {
      const bin = localBin(root, 'eslint') || 'npx --no-install eslint';
      out.push({ name: 'eslint', kind: 'lint', cmd: `${bin} --no-color ${q}` });
    }
    const prettierCfg = hasAny(root, [
      '.prettierrc', '.prettierrc.json', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs',
      '.prettierrc.yml', '.prettierrc.yaml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs'
    ]) || !!(pkg && pkg.prettier);
    if (prettierCfg) {
      const bin = localBin(root, 'prettier') || 'npx --no-install prettier';
      out.push({ name: 'prettier', kind: 'format', cmd: `${bin} --check ${q}`, writeCmd: `${bin} --write ${q}` });
    }
  }

  if (PY_EXT.has(ext)) {
    let pyText = '';
    try { if (fileExists(path.join(root, 'pyproject.toml'))) pyText = fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf-8'); } catch (e) { /* ignore */ }
    const ruffCfg = hasAny(root, ['ruff.toml', '.ruff.toml']) || /\[tool\.ruff/.test(pyText);
    if (ruffCfg) {
      out.push({ name: 'ruff', kind: 'lint', cmd: `ruff check ${q}` });
      out.push({ name: 'ruff-format', kind: 'format', cmd: `ruff format --check ${q}`, writeCmd: `ruff format ${q}` });
    } else {
      const flakeCfg = hasAny(root, ['.flake8', 'setup.cfg', 'tox.ini']);
      if (flakeCfg) out.push({ name: 'flake8', kind: 'lint', cmd: `flake8 ${q}` });
      if (/\[tool\.black\]/.test(pyText)) {
        out.push({ name: 'black', kind: 'format', cmd: `black --check ${q}`, writeCmd: `black ${q}` });
      }
    }
  }

  if (ext === '.go') {
    out.push({ name: 'gofmt', kind: 'format', cmd: `gofmt -l ${q}`, writeCmd: `gofmt -w ${q}` });
  }

  return out;
}

/** 执行一条检查命令（固定命令，不来自模型输入），返回 { code, stdout, stderr, missing } */
function runCheckCommand(cmd, cwd, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', missing: true });
      return;
    }
    let stdout = '', stderr = '', done = false;
    const finish = (r) => { if (done) return; done = true; resolve(r); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* ignore */ }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (c) => { if (stdout.length < 200000) stdout += c.toString('utf-8'); });
    child.stderr.on('data', (c) => { if (stderr.length < 200000) stderr += c.toString('utf-8'); });
    child.on('error', () => { clearTimeout(timer); finish({ code: null, stdout, stderr, missing: true }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ code, stdout, stderr }); });
  });
}

/** 命令不存在（未安装工具）时静默跳过，不打扰模型 */
function looksMissing(res) {
  if (!res || res.missing) return true;
  const s = String((res.stderr || '') + (res.stdout || ''));
  if (res.code === 127) return true;
  if (/is not recognized as an internal or external command|command not found|No such file or directory|不是内部或外部命令/i.test(s)) return true;
  return false;
}

function clipText(s, max = 1800) {
  const t = String(s == null ? '' : s).replace(/\r\n?/g, '\n').trim();
  if (t.length <= max) return t;
  return t.slice(0, max) + `\n...（已截断，原长 ${t.length} 字符）`;
}

/**
 * 编辑后自动质量检查：对本次改动的文件运行项目已配置的 lint / format 检查。
 * 返回给模型追加的文本（无检测结果时返回 ''）。
 */
async function runQualityCheck(rootDir, files, opts = {}) {
  const root = path.resolve(rootDir || '.');
  const autoLint = opts.autoLint !== false;
  const autoFormat = opts.autoFormat === true;
  if (!autoLint && !autoFormat) return '';
  const list = Array.from(new Set((files || []).filter(Boolean))).slice(0, 5);
  if (!list.length) return '';

  const failed = [];
  const passed = [];
  const formatted = [];
  for (const f of list) {
    const abs = path.resolve(root, f);
    if (!fileExists(abs)) continue;
    const cmds = buildQualityCommands(root, abs);
    for (const c of cmds) {
      if (c.kind === 'format' && autoFormat && c.writeCmd) {
        const wr = await runCheckCommand(c.writeCmd, root, opts.timeoutMs || 30000);
        if (!looksMissing(wr) && wr.code === 0) { formatted.push(c.name); continue; }
      }
      const res = await runCheckCommand(c.cmd, root, opts.timeoutMs || 30000);
      if (looksMissing(res)) continue;
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (res.code === 0) {
        // gofmt -l 通过时无输出；有输出表示文件未格式化
        if (c.name === 'gofmt' && String(res.stdout || '').trim()) {
          failed.push({ name: c.name, file: rel, output: `文件未格式化：${String(res.stdout).trim()}` });
        } else {
          passed.push(`${c.name}(${rel})`);
        }
      } else {
        const out = clipText((res.stdout || '') + (res.stderr || '') || (res.timedOut ? '检查超时' : ''));
        failed.push({ name: c.name, file: rel, output: out || `退出码 ${res.code}` });
      }
    }
  }

  const lines = [];
  if (failed.length) {
    lines.push(`⚠️ 自动检查发现问题（${failed.length} 项），请修复后重新验证：`);
    for (const f of failed) lines.push(`- ${f.name} · ${f.file}\n${f.output}`);
  }
  if (formatted.length) lines.push(`✅ 已自动格式化（${Array.from(new Set(formatted)).join('、')}）`);
  if (passed.length && !failed.length) lines.push(`✅ 自动检查通过：${passed.join('、')}`);
  return lines.join('\n');
}

/** 去掉 ANSI 颜色码 */
function stripAnsi(s) {
  return String(s == null ? '' : s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * 从测试 / 构建输出中提取失败摘要。
 * 覆盖 node:test（✖ / not ok）、Jest / Vitest（FAIL / ●）、pytest（FAILED / ERROR）、Go（--- FAIL）、
 * Mocha、Cargo 以及常见 Error / 断言 / TypeScript 错误行。没有失败时返回 ''。
 */
function summarizeTestOutput(text, opts = {}) {
  const maxLines = opts.maxLines || 24;
  const maxChars = opts.maxChars || 2400;
  const src = stripAnsi(text).replace(/\r\n?/g, '\n');
  if (!src.trim()) return '';
  const lines = src.split('\n');

  const isFailHead = (l) => (
    /^\s*(✖|✗)\s/.test(l) ||
    /^\s*not ok\b/.test(l) ||
    /^\s*FAIL\b/.test(l) ||
    /^\s*●\s/.test(l) ||
    /^(FAILED|ERROR)\s+\S/.test(l) ||
    /^\s*--- FAIL:/.test(l) ||
    /^\s*test .* FAILED/.test(l) ||
    /^\s*\d+\)\s+\S/.test(l)
  );
  const isErrLine = (l) => (
    /^\s*(AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error|Exception)\b/.test(l) ||
    /\berror TS\d+/.test(l) ||
    /^\s*Expected\b|^\s*Received\b|^\s*expected\b|^\s*actual\b|^\s*AssertionError/.test(l)
  );
  const isSummary = (l) => (
    /^ℹ\s*(tests|pass|fail|cancelled|skipped)\b/.test(l) ||
    /^\s*Tests:.*\bfailed\b/.test(l) ||
    /^\s*Test Suites:.*\bfailed\b/.test(l) ||
    /^=+.*\b(failed|errors?)\b.*=+$/.test(l) ||
    /^\s*\d+\s+failing\b/.test(l) ||
    /^\s*\d+\s+failed\b/.test(l) ||
    /^fail\s+\d+/.test(l)
  );

  const picked = [];
  const seen = new Set();
  const add = (l) => {
    const t = l.trim();
    if (!t || t.length > 240) return;
    if (seen.has(t)) return;
    seen.add(t);
    picked.push(t);
  };

  let hasFailureSignal = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (isFailHead(l)) {
      hasFailureSignal = true;
      add(l);
      // 失败标题后通常紧跟错误原因（最多看 3 行）
      for (let k = 1; k <= 3 && i + k < lines.length; k++) {
        const nx = lines[i + k];
        if (isErrLine(nx)) add(nx);
      }
    } else if (isErrLine(l)) {
      hasFailureSignal = true;
      add(l);
    } else if (isSummary(l)) {
      // 只有汇总里明确出现失败数量才算失败信号（"ℹ pass 3" 这种不算）
      if (/(^|\s)fail\s+[1-9]\d*\b/i.test(l) || /\b[1-9]\d*\s+(failed|failing|errors?)\b/i.test(l)) hasFailureSignal = true;
      add(l);
    }
  }
  // 汇总行里明确有失败也算（例如只输出 "ℹ fail 2"）
  if (!hasFailureSignal) return '';
  if (!picked.length) return '';

  const out = [];
  let chars = 0;
  for (const t of picked) {
    if (out.length >= maxLines) { out.push(`...（还有更多失败，已省略）`); break; }
    if (chars + t.length > maxChars) { out.push(`...（失败摘要过长，已截断）`); break; }
    out.push(t);
    chars += t.length + 1;
  }
  return '【失败摘要】\n' + out.join('\n');
}

/** 静态扫描改动文件：冲突标记、调试语句等明显问题 */
function scanChangedFiles(rootDir, files) {
  const root = path.resolve(rootDir || '.');
  const findings = [];
  for (const f of (files || []).slice(0, 20)) {
    const abs = path.resolve(root, f);
    let text;
    try {
      if (!fileExists(abs) || fs.statSync(abs).size > 512 * 1024) continue;
      text = fs.readFileSync(abs, 'utf-8');
    } catch (e) { continue; }
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const ln = i + 1;
      if (/^(<<<<<<<|=======|>>>>>>>)(\s|$)/.test(l)) findings.push(`${rel}:${ln}: 残留冲突标记`);
      else if (/\bdebugger\s*;?/.test(l)) findings.push(`${rel}:${ln}: 残留 debugger 语句`);
      else if (/\bconsole\.log\s*\(/.test(l) && !/\/\/\s*eslint-disable/.test(l)) findings.push(`${rel}:${ln}: 调试输出 console.log`);
      else if (/^\s*print\s*\(/.test(l) && /\.py$/.test(rel)) findings.push(`${rel}:${ln}: 调试输出 print()`);
      if (findings.length >= 60) return findings;
    }
  }
  return findings;
}

/** 构造只读代码评审子 Agent 的提示词 */
function buildReviewPrompt(opts = {}) {
  const files = Array.isArray(opts.files) ? opts.files : [];
  const diff = String(opts.diff || '').trim();
  const findings = Array.isArray(opts.findings) ? opts.findings : [];
  const focus = opts.focus ? String(opts.focus) : '';
  const parts = [];
  parts.push('你是只读的代码评审 Agent。请评审下面这次改动，不要修改任何文件。');
  parts.push('重点检查：正确性与边界条件、错误处理、安全隐患（注入 / 越权 / 密钥泄漏）、性能与资源泄漏、可维护性与一致性（命名 / 重复代码 / 是否遵循项目 AGENTS.md）。');
  if (focus) parts.push(`本次评审额外关注：${focus}`);
  if (files.length) parts.push('改动文件：\n' + files.map(f => `- ${f}`).join('\n'));
  if (findings.length) parts.push('静态扫描发现的疑似问题：\n' + findings.map(f => `- ${f}`).join('\n'));
  if (diff) parts.push('改动 diff（可能已截断）：\n```diff\n' + diff + '\n```');
  else parts.push('没有可用的 diff，请用 read_file / grep 等只读工具查看上面列出的文件并评审。');
  parts.push('输出格式：按严重程度（高 / 中 / 低）列出问题，每条给出 `文件:行号`、问题说明与修改建议；最后一行给出结论（「未发现明显问题」或「需要修改」）。只报告真实存在的问题，不要凑数。');
  return parts.join('\n\n');
}

module.exports = {
  JS_TS_EXT,
  PY_EXT,
  CHECKABLE_EXT,
  REVIEW_TOOLS,
  buildQualityCommands,
  runQualityCheck,
  summarizeTestOutput,
  scanChangedFiles,
  buildReviewPrompt,
  stripAnsi,
  clipText
};

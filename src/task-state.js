/**
 * 长任务结构化状态交接（防漂移）：
 *   把「原始目标、已改文件、已过 / 未过测试、待办清单、当前阶段」写成独立结构化状态块，
 *   每次自动压缩 / 跨阶段时强制保留（而不是全押在自由文本摘要上），并在任务结束前作为客观验收闸门：
 *   构建 / 测试未过、或改动后没有重新验证时，不允许宣布完成（先注入提醒，多次后附加警告）。
 * 持久化：状态库 kv（scope = 'task-state'，key = 项目根 hash）；状态库不可用时退回进程内 Map。
 */

const crypto = require('crypto');
const path = require('path');

const SCOPE = 'task-state';
const memStates = new Map();

function rootKey(rootDir) {
  const abs = path.resolve(rootDir || process.cwd());
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

function store(create) {
  try { return require('./state-store').open(create === false ? { create: false } : undefined); } catch (e) { return null; }
}

function createTaskState(goal) {
  return {
    goal: String(goal || '').trim().slice(0, 1000),
    phase: '',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    changedFiles: [],
    tests: { passed: [], failed: [] },
    builds: { passed: [], failed: [] },
    todos: [],
    notes: [],
    lastEditAt: 0,
    revision: 0,
    lastPassAt: 0
  };
}

function normalizeState(raw) {
  const s = Object.assign(createTaskState(''), raw || {});
  s.changedFiles = Array.isArray(s.changedFiles) ? s.changedFiles : [];
  s.todos = Array.isArray(s.todos) ? s.todos : [];
  s.notes = Array.isArray(s.notes) ? s.notes : [];
  s.tests = Object.assign({ passed: [], failed: [] }, s.tests || {});
  s.builds = Object.assign({ passed: [], failed: [] }, s.builds || {});
  return s;
}

function loadTaskState(rootDir) {
  const key = rootKey(rootDir);
  const st = store(false);
  if (st) {
    try {
      const v = st.getKv(SCOPE, key);
      if (v) return normalizeState(v);
    } catch (e) { /* 回退内存 */ }
  }
  const m = memStates.get(key);
  return m ? normalizeState(m) : null;
}

function saveTaskState(rootDir, state) {
  if (!state) return;
  state.updatedAt = Date.now();
  const key = rootKey(rootDir);
  memStates.set(key, state);
  const st = store();
  if (st) { try { st.setKv(SCOPE, key, state); } catch (e) { /* 内存里已有 */ } }
}

function clearTaskState(rootDir) {
  const key = rootKey(rootDir);
  memStates.delete(key);
  const st = store();
  if (st) { try { st.delKv(SCOPE, key); } catch (e) { /* ignore */ } }
}

/** 记录一次编辑：更新已改文件列表与 lastEditAt */
function recordEdit(state, files) {
  if (!state) return;
  const list = Array.isArray(files) ? files : [files];
  let changed = false;
  for (const f of list) {
    const rel = String(f || '').replace(/\\/g, '/').trim();
    if (!rel) continue;
    if (!state.changedFiles.includes(rel)) { state.changedFiles.push(rel); changed = true; }
  }
  if (!list.some(Boolean)) return;
  state.lastEditedFile = path.basename(String(list.filter(Boolean).at(-1)).replace(/\\/g,'/'));
  state.revision = (state.revision || 0) + 1;
  // 保证编辑时间严格晚于上一次测试通过时间（同一毫秒内先测试通过再编辑也能被闸门识别）
  state.lastEditAt = Math.max(Date.now(), (Number(state.lastPassAt) || 0) + 1);
  if (changed) state.changedFiles = state.changedFiles.slice(-200);
}

/**
 * 记录一次测试 / 构建结果。
 * @param {object} state
 * @param {{ kind?: 'test'|'build', ok: boolean, cmd?: string, summary?: string, at?: number }} r
 */
function recordTestResult(state, r) {
  if (!state || !r) return;
  const bucket = r.kind === 'build' ? state.builds : state.tests;
  const at = Number(r.at) || Date.now();
  // Only the same check in the same directory can clear an outstanding failure.
  const entry = {
    cmd: String(r.cmd || ''), cwd: String(r.cwd || ''), at,
    revision: r.revision ?? state.revision, automatic: !!r.automatic,
    evidence: r.evidence !== false,
    summary: String(r.summary || '').slice(0, 500)
  };
  const other = item => item.cmd !== entry.cmd || (item.cwd || '') !== entry.cwd;
  if (entry.revision !== state.revision) return;
  if (r.ok && !entry.evidence) return;
  bucket.passed = bucket.passed.filter(other);
  bucket.failed = bucket.failed.filter(other);
  if (r.ok) {
    bucket.passed.push(entry);
    bucket.passed = bucket.passed.slice(-20);
    if (r.kind !== 'build' && entry.evidence) state.lastPassAt = Math.max(at, Number(state.lastEditAt) || 0);
  } else {
    bucket.failed.push(entry);
  }
}

/** 同步待办清单（来自 todo_write） */
function syncTodos(state, todos) {
  if (!state || !Array.isArray(todos)) return;
  state.todos = todos.filter(t => t && String(t.content == null ? '' : t.content).trim())
    .map(t => ({ content: String(t.content).trim(), status: t.status || 'pending' }));
}

/**
 * 结构化状态块：压缩时强制保留，跨阶段时可直接交给下一阶段。
 * @param {object} state
 * @param {'zh'|'en'} [lang]
 */
function formatStateBlock(state, lang) {
  if (!state) return '';
  const en = lang === 'en';
  const lines = [en ? '【Structured task state (auto-maintained; MUST be preserved across compaction)】' : '【结构化任务状态（自动维护，压缩 / 跨阶段时必须保留）】'];
  lines.push((en ? '### Original goal' : '### 原始目标'));
  lines.push(state.goal || (en ? '(not recorded)' : '（未记录）'));
  if (state.phase) lines.push((en ? '### Current phase' : '### 当前阶段'), state.phase);
  lines.push((en ? '### Files modified' : '### 已修改文件'));
  if (state.changedFiles.length) for (const f of state.changedFiles.slice(-60)) lines.push(`- ${f}`);
  else lines.push(en ? '(none)' : '（暂无）');
  if (state.plan?.stages?.length) lines.push(en ? '### Plan' : '### 执行计划',
    ...state.plan.stages.map(t => '- ' + t), ...state.plan.adjustments.map(t => '- ' + t));
  if (state.evidence?.items?.length) {
    lines.push(en ? '### Requirement evidence' : '### 需求证据');
    for (const r of (state.closed && state.assessment || require('./task-evidence').assess(state).rows).slice(0,24))
      lines.push((r.ok ? '[x] ' : '[ ] ') + r.requirement + ' — ' + [...r.evidence, ...r.missing].slice(0,6).join(', '));
  }
  const fmt = (list) => list.map(x => `- ${x.cmd ? '`' + x.cmd + '`' : ''}${x.summary ? ' — ' + x.summary : ''}`).join('\n');
  lines.push((en ? '### Tests / builds passed' : '### 已通过的测试 / 构建'));
  const passed = [...state.tests.passed, ...state.builds.passed];
  lines.push(passed.length ? fmt(passed) : (en ? '(none yet)' : '（尚未运行或尚未通过）'));
  const failed = [...state.tests.failed, ...state.builds.failed];
  if (failed.length) {
    lines.push(en ? '### Tests / builds FAILED (must fix before finishing)' : '### 未通过的测试 / 构建（完成前必须修复）');
    lines.push(fmt(failed));
  }
  lines.push((en ? '### Todo list' : '### 待办清单'));
  if (state.todos.length) {
    for (const t of state.todos) lines.push(`- ${t.status === 'completed' ? '[x]' : (t.status === 'in_progress' ? '[~]' : '[ ]')} ${t.content}`);
  } else lines.push(en ? '(none)' : '（暂无）');
  if (state.notes.length) lines.push((en ? '### Notes' : '### 备注'), state.notes.slice(-10).map(n => '- ' + n).join('\n'));
  return lines.join('\n');
}

/**
 * 客观验收闸门：在模型准备宣布完成时检查。
 * @param {object} state
 * @param {{ attempts?: number, maxNudges?: number }} [opts]
 * @returns {{ ok: boolean, nudge?: string, warning?: string, reasons?: string[] } | null}  null = 没有需要检查的客观条件
 */
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kts?|c|cc|cpp|cxx|h|hh|hpp|cs|rb|php|swift|scala|dart|ex|exs|erl|hs|lua|r|jl|sh|bash|ps1|sql|html?|css|scss|sass|less)$/i;

// Recognize only simple test/build invocations. Compound commands are not evidence.
function shellCheckKind(command) {
  const s = String(command || '').trim().replace(/^(npm|pnpm|yarn)\.cmd\s+/i, (_, tool) => tool.toLowerCase() + ' ');
  if (!s || /[^\w ./@:\\-]/.test(s) || /(?:--help|--version|--listTests|--collect-only)\b/.test(s)) return null;
  if (/^(?:(?:npm|pnpm|yarn) (?:test|run test(?:[:\-][\w-]+)?)|node --test|pytest|python -m pytest|go test|cargo test)(?: |$)/.test(s)) return 'test';
  if (/^(?:(?:npm|pnpm|yarn) (?:run )?(?:build|typecheck)(?:[:\-][\w-]+)?|cargo build|go build|tsc --noEmit)(?: |$)/.test(s)) return 'build';
  return null;
}

function isCodeFile(f) {
  return CODE_EXT_RE.test(String(f || '').replace(/[?#].*$/, ''));
}

function evaluateAcceptance(state, opts = {}) {
  if (!state) return null;
  const maxNudges = Number.isFinite(Number(opts.maxNudges)) ? Math.max(0, Math.floor(Number(opts.maxNudges))) : 2;
  const attempts = Math.max(0, Number(opts.attempts) || 0);
  const review = require('./task-evidence').assess(state, opts.answer);
  const reasons = [...review.reasons];
  const pendingNotice = require('./task-reliability').pendingNotice(state);
  const failed = [...state.tests.failed, ...state.builds.failed];
  const lastEditAt = Number(state.lastEditAt) || 0;
  const lastPassAt = Number(state.lastPassAt) || 0;
  for (const item of failed) {
    reasons.push('验证失败，需重跑 ' + (item.cmd || '测试 / 构建').slice(0, 300)
      + (item.cwd ? ' (' + item.cwd + ')' : '') + (item.summary ? '：' + item.summary : ''));
  }
  for (const item of state.tests.passed) {
    if (!item.automatic && item.revision != null && item.revision < state.revision)
      reasons.push('又修改了文件，请重新测试：' + item.cmd.slice(0, 300));
  }
  for (const item of state.builds.passed) {
    if (item.revision != null && item.revision < state.revision && item.cmd !== 'frontend-check' && !item.automatic)
      reasons.push('又修改了文件，请重新构建：' + item.cmd.slice(0, 300));
  }
  const staticPage = state.changedFiles.every(f => /\.(html?|css)$/i.test(f));
  const verifiedBuild = state.builds.passed.some(x => x.evidence !== false && x.revision === state.revision &&
    (staticPage || (x.cmd !== 'frontend-check' && !x.cmd.startsWith('browser_review '))));
  if (state.changedFiles.length && lastEditAt > lastPassAt && !verifiedBuild) {
    if (lastPassAt > 0) {
      reasons.push('最近一次测试通过之后又修改了文件，改动尚未经过测试 / 构建验证');
    } else if (!failed.length && state.changedFiles.some(isCodeFile)) {
      // 仅改非代码文件（文档 / 数据等）且从未跑过测试时不打扰；有测试 / 构建失败记录时上面的分支仍会拦截
      reasons.push('文件有改动，尚无有效的测试或构建通过记录，请用 run_tests / run_build 验证');
    }
  }
  if (opts.pendingReviews?.length)
    reasons.push('子任务改动待审查，请用 worktree 查看并处理：' + opts.pendingReviews.join(', '));
  const pending = state.todos.filter(t => ['pending', 'in_progress'].includes(t.status));
  if (pending.length) reasons.push('未完成待办：' + pending.slice(0, 6).map(t => t.content.slice(0, 100)).join('、'));
  const report = review.rows.length ? { requirements: review.rows } : {};
  if (!reasons.length && !pendingNotice) return { ok: true, reasons: [], ...report };
  const cannotRetry = state.declined || state.uncertain?.length || /未(?:能|运行|执行|进行|做|跑).{0,8}测试|无法(?:运行|执行|测试)|(?:tests? (?:were )?not run|could not (?:run|test)|unable to (?:run|test))/i.test(opts.answer || '');
  const consultation = state.evidence?.query && !state.changedFiles.length && !state.evidence.items.length;
  if (attempts < maxNudges && !cannotRetry && !consultation) {
    return {
      ok: false, reasons, ...report,
      nudge: `【验收闸门】${attempts ? '上次验证未解决，请先检查失败日志和相关改动，换一种修复策略，禁止原样重复无效操作。' : ''}还不能宣布完成：${reasons.join('；')}。这是内部检查。仅在原任务范围内补做缺失的操作并验证，不得重复被拒绝的操作。直接回复原问题，不要复述此提醒或生成验收报告。若无法继续，简述实际障碍。`
    };
  }
  // 保留完整的机器可读原因和重放保护，终端只显示与本次状态有关的提示。
  const status = failed.length || review.unsupported ? 'failed' : pendingNotice ? 'pending' : 'unverified';
  const messages = [];
  if (review.unsupported) messages.push('⚠️ 未通过验收 · ' + review.explanations.join('\n'));
  if (failed.length) {
    const kind = state.tests.failed.length ? (state.builds.failed.length ? '测试和构建' : '测试') : '构建';
    messages.push('⚠️ ' + kind + '失败 · ' + failed.length + ' 项检查未通过。' + (pendingNotice ? '' : '输入 /progress 查看详情。'));
  }
  if (pendingNotice) {
    reasons.push(require('./task-reliability').describe(state));
    messages.push(pendingNotice);
  }
  if (status === 'unverified' && !(state.declined && /拒绝|取消|denied|declined|cancelled/i.test(opts.answer || ''))) {
    const detail = reasons[0].replace(/。+$/, '');
    messages.push('待验证 · ' + detail + '。' + (reasons.length > 1 ? '输入 /progress 查看详情。' : ''));
  }
  return { ok: false, status, reasons, ...report, unsupported: review.unsupported, warning: messages.join('\n') };
}

module.exports = {
  shellCheckKind,
  rootKey, createTaskState, normalizeState, loadTaskState, saveTaskState, clearTaskState,
  recordEdit, recordTestResult, syncTodos, formatStateBlock, evaluateAcceptance, isCodeFile
};

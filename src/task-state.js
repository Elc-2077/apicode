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
  const entry = { cmd: String(r.cmd || '').slice(0, 300), summary: String(r.summary || '').slice(0, 500), at };
  if (r.ok) {
    bucket.passed.push(entry);
    bucket.passed = bucket.passed.slice(-10);
    bucket.failed = [];
    if (r.kind !== 'build') state.lastPassAt = Math.max(at, Number(state.lastEditAt) || 0);
  } else {
    bucket.failed.push(entry);
    bucket.failed = bucket.failed.slice(-10);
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

function isCodeFile(f) {
  return CODE_EXT_RE.test(String(f || '').replace(/[?#].*$/, ''));
}

function evaluateAcceptance(state, opts = {}) {
  if (!state) return null;
  const maxNudges = Number.isFinite(Number(opts.maxNudges)) ? Math.max(0, Math.floor(Number(opts.maxNudges))) : 2;
  const attempts = Math.max(0, Number(opts.attempts) || 0);
  const reasons = [];
  const failed = [...state.tests.failed, ...state.builds.failed];
  const lastEditAt = Number(state.lastEditAt) || 0;
  const lastPassAt = Number(state.lastPassAt) || 0;
  if (failed.length) {
    const lastFail = failed[failed.length - 1];
    if ((Number(lastFail.at) || 0) >= lastPassAt) {
      reasons.push(`最近一次${lastFail.cmd ? ' `' + lastFail.cmd + '`' : '测试 / 构建'} 失败，尚未通过`);
    }
  }
  if (state.changedFiles.length && lastEditAt > lastPassAt) {
    if (lastPassAt > 0) {
      reasons.push('最近一次测试通过之后又修改了文件，改动尚未经过测试 / 构建验证');
    } else if (state.changedFiles.some(isCodeFile)) {
      // 仅改非代码文件（文档 / 数据等）且从未跑过测试时不打扰；有测试 / 构建失败记录时上面的分支仍会拦截
      reasons.push('本次会话修改了文件，但还没有运行过 run_tests / run_build 验证');
    }
  }
  if (!reasons.length) return { ok: true, reasons: [] };
  if (attempts < maxNudges) {
    return {
      ok: false, reasons,
      nudge: `【验收闸门】还不能宣布完成：${reasons.join('；')}。请先修复问题并重新运行相关测试 / 构建（run_tests / run_build），确认通过后再给出最终结论；如果确实无法运行测试，请如实说明原因和未验证的风险。`
    };
  }
  return { ok: false, reasons, warning: `⚠️ 验收闸门：以下客观验收条件仍未满足——${reasons.join('；')}。以上结论未经测试 / 构建验证，请谨慎采信。` };
}

module.exports = {
  rootKey, createTaskState, normalizeState, loadTaskState, saveTaskState, clearTaskState,
  recordEdit, recordTestResult, syncTodos, formatStateBlock, evaluateAcceptance, isCodeFile
};

/**
 * 复杂任务编排（DAG）：
 *   把一个大目标拆成带依赖关系的步骤（steps），按拓扑顺序调度：
 *     - 无依赖的步骤并行执行（受 concurrency 限制）
 *     - 依赖步骤完成后，把上游结论注入下游 prompt
 *     - 失败按 retries 重试；on_failure = 'stop'（默认）或 'continue'（跳过依赖它的步骤）
 *     - 每一步可选 worktree 隔离（由调用方注入）
 *   状态可持久化到 .apicode/orchestrations/<id>.json，便于中断后查看。
 *
 * 纯逻辑模块：不直接调用模型，runStep 由调用方注入（Agent 工具 / CLI / 测试）。
 */

const fs = require('fs');
const path = require('path');

function normalizeDeps(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  return String(v).split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
}

/**
 * 规范化并校验编排规格。
 * spec: { goal?, concurrency?, retries?, steps: [{ id?, description?, prompt|task, depends_on|dependsOn|needs?, subagent_type?, worktree?, retries?, on_failure? }] }
 * 返回 { ok, error?, goal, concurrency, retries, steps: [{ id, description, prompt, dependsOn, subagent_type, worktree, retries, on_failure }] }
 */
function normalizeSpec(spec) {
  const s = Array.isArray(spec) ? { steps: spec } : (spec && typeof spec === 'object' ? spec : {});
  const rawSteps = Array.isArray(s.steps) ? s.steps : (Array.isArray(s.tasks) ? s.tasks : []);
  if (!rawSteps.length) return { ok: false, error: 'steps 不能为空：至少提供一个带 prompt 的步骤' };
  const steps = [];
  const ids = new Set();
  let dupError = '';
  rawSteps.forEach((raw, i) => {
    if (dupError || !raw || typeof raw !== 'object') return;
    const explicitId = raw.id != null || raw.name != null;
    let id = String(raw.id || raw.name || ('s' + (i + 1))).trim().replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!id) id = 's' + (i + 1);
    if (ids.has(id)) {
      if (explicitId) { dupError = `步骤 id 重复：${id}`; return; }
      id = id + '-' + (i + 1);
    }
    ids.add(id);
    const prompt = String(raw.prompt != null ? raw.prompt : (raw.task != null ? raw.task : '')).trim();
    steps.push({
      id,
      description: String(raw.description || raw.title || id),
      prompt,
      dependsOn: normalizeDeps(raw.depends_on != null ? raw.depends_on : (raw.dependsOn != null ? raw.dependsOn : raw.needs)),
      subagent_type: raw.subagent_type ? String(raw.subagent_type) : undefined,
      worktree: raw.worktree === true,
      retries: Number.isFinite(Number(raw.retries)) ? Math.max(0, Math.floor(Number(raw.retries))) : null,
      on_failure: raw.on_failure === 'continue' ? 'continue' : null
    });
  });
  if (dupError) return { ok: false, error: dupError };
  if (!steps.length) return { ok: false, error: 'steps 里没有有效步骤' };
  for (const st of steps) {
    if (!st.prompt) return { ok: false, error: `步骤 ${st.id} 缺少 prompt` };
    for (const d of st.dependsOn) {
      if (d === st.id) return { ok: false, error: `步骤 ${st.id} 不能依赖自己` };
      if (!ids.has(d)) return { ok: false, error: `步骤 ${st.id} 依赖了不存在的步骤 ${d}` };
    }
  }
  const cyc = detectCycle(steps);
  if (cyc) return { ok: false, error: '步骤依赖存在循环：' + cyc.join(' → ') };
  const concurrency = Number.isFinite(Number(s.concurrency)) ? Math.max(1, Math.floor(Number(s.concurrency))) : 0;
  const retries = Number.isFinite(Number(s.retries)) ? Math.max(0, Math.floor(Number(s.retries))) : 0;
  return { ok: true, goal: String(s.goal || ''), concurrency, retries, steps };
}

function detectCycle(steps) {
  const byId = new Map(steps.map(s => [s.id, s]));
  const state = new Map(); // 0 unvisited, 1 visiting, 2 done
  const stack = [];
  let found = null;
  const visit = (id) => {
    if (found) return;
    const st = state.get(id) || 0;
    if (st === 2) return;
    if (st === 1) { const i = stack.indexOf(id); found = stack.slice(i).concat(id); return; }
    state.set(id, 1);
    stack.push(id);
    for (const d of (byId.get(id) || { dependsOn: [] }).dependsOn) visit(d);
    stack.pop();
    state.set(id, 2);
  };
  for (const s of steps) { visit(s.id); if (found) break; }
  return found;
}

/** 拓扑分层：第 0 层无依赖，第 k 层依赖全在第 <k 层。返回 [{id},...] 层数组 */
function topoLevels(steps) {
  const byId = new Map(steps.map(s => [s.id, s]));
  const depth = new Map();
  const calc = (id) => {
    if (depth.has(id)) return depth.get(id);
    const st = byId.get(id);
    if (!st || !st.dependsOn.length) { depth.set(id, 0); return 0; }
    let d = 0;
    for (const dep of st.dependsOn) d = Math.max(d, calc(dep) + 1);
    depth.set(id, d);
    return d;
  };
  for (const s of steps) calc(s.id);
  const levels = [];
  for (const s of steps) {
    const d = depth.get(s.id);
    (levels[d] = levels[d] || []).push(s);
  }
  return levels.filter(Boolean);
}

/** 给某一步生成最终 prompt：原始 prompt + 上游结论 + 目标 */
function buildStepPrompt(goal, step, results, maxUpstreamChars = 12000) {
  const parts = [];
  if (goal) parts.push(`总目标：${goal}`);
  if (step.description && step.description !== step.id) parts.push(`当前步骤：${step.description}`);
  parts.push(step.prompt);
  const ups = step.dependsOn.map(id => ({ id, text: String((results && results[id]) || '（无输出）') }));
  if (ups.length) {
    let budget = maxUpstreamChars;
    const chunks = [];
    for (const u of ups) {
      if (budget <= 0) { chunks.push(`### 上游步骤 ${u.id}（已省略，超出长度预算）`); continue; }
      const t = u.text.length > budget ? u.text.slice(0, budget) + '\n…（截断）' : u.text;
      budget -= Math.min(t.length, budget);
      chunks.push(`### 上游步骤 ${u.id} 的结论\n${t}`);
    }
    parts.push('以下是上游依赖步骤的结论，请在此基础上继续：\n\n' + chunks.join('\n\n'));
  }
  return parts.join('\n\n');
}

function formatOrchestrationReport(state) {
  const lines = [];
  const icon = { pending: '·', running: '◐', done: '✅', failed: '❌', skipped: '⏭', retrying: '↻' };
  lines.push(`编排${state.goal ? '「' + state.goal + '」' : ''}：${state.status}（${state.steps.filter(s => s.status === 'done').length}/${state.steps.length} 步完成，共 ${state.rounds || state.attempts || 0} 次执行）`);
  for (const st of state.steps) {
    const tail = st.error ? ` — ${st.error}` : '';
    lines.push(`  ${icon[st.status] || '·'} ${st.id} ${st.description || ''} [${st.status}${st.attempts > 1 ? '，尝试 ' + st.attempts + ' 次' : ''}]${tail}`);
  }
  const failed = state.steps.filter(s => s.status === 'failed');
  if (failed.length) {
    lines.push('');
    lines.push('失败步骤：' + failed.map(s => s.id).join(', '));
  }
  const done = state.steps.filter(s => s.status === 'done' && s.output);
  if (done.length) {
    lines.push('');
    lines.push('各步骤结论：');
    for (const st of done) {
      const out = String(st.output || '');
      const clipped = out.length > 4000 ? out.slice(0, 4000) + '\n…（已截断）' : out;
      lines.push(`\n### ${st.id} · ${st.description}\n${clipped}`);
    }
  }
  return lines.join('\n');
}

function stateFile(rootDir, id) {
  return path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'orchestrations', String(id) + '.json');
}

/**
 * 执行编排。
 * @param {object|Array} spec 规格（见 normalizeSpec）
 * @param {{
 *   runStep?: (step, ctx: {results, upstream, goal, id}) => Promise<{ok?:boolean, output?:string, error?:string}|string>,
 *   withWorktree?: (step, run: (workdir:string)=>Promise<any>, info:{id:string}) => Promise<any>,
 *   concurrency?: number, retries?: number, onEvent?: Function, persistDir?: string, id?: string, signal?: AbortSignal, maxStepChars?: number
 * }} deps
 */
async function runOrchestration(spec, deps = {}) {
  const norm = normalizeSpec(spec);
  if (!norm.ok) return { ok: false, status: 'invalid', error: norm.error, steps: [], results: {}, report: '❌ 编排规格无效：' + norm.error };
  const runStep = deps.runStep;
  if (typeof runStep !== 'function') return { ok: false, status: 'invalid', error: '缺少 runStep', steps: [], results: {}, report: '❌ 缺少 runStep 实现' };
  const maxConc = Math.max(1, Number(deps.concurrency) > 0 ? Math.floor(Number(deps.concurrency)) : (norm.concurrency || 4));
  const defaultRetries = Number.isFinite(Number(deps.retries)) ? Math.max(0, Math.floor(Number(deps.retries))) : norm.retries;
  const id = String(deps.id || ('orch-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)));
  const state = {
    id, goal: norm.goal, status: 'running', startedAt: Date.now(), finishedAt: null, attempts: 0, rounds: 0,
    steps: norm.steps.map(s => ({
      id: s.id, description: s.description, dependsOn: s.dependsOn.slice(), subagent_type: s.subagent_type || null,
      worktree: !!s.worktree, status: 'pending', attempts: 0, output: '', error: '', workdir: '', startedAt: null, finishedAt: null
    }))
  };
  const byId = new Map(state.steps.map(s => [s.id, s]));
  const specById = new Map(norm.steps.map(s => [s.id, s]));
  const results = {};
  const emit = (ev) => { try { if (typeof deps.onEvent === 'function') deps.onEvent(Object.assign({ id, goal: state.goal }, ev)); } catch (e) { /* ignore */ } };
  const persist = () => {
    if (!deps.persistDir) return;
    try {
      const file = stateFile(deps.persistDir, id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ spec: { goal: norm.goal, steps: norm.steps }, state }, null, 2), 'utf8');
    } catch (e) { /* ignore */ }
  };
  persist();

  const running = new Map();
  let stopScheduling = false;
  let aborted = false;
  const onAbort = () => { aborted = true; stopScheduling = true; };
  if (deps.signal && typeof deps.signal.addEventListener === 'function') {
    if (deps.signal.aborted) onAbort(); else deps.signal.addEventListener('abort', onAbort, { once: true });
  }

  const markSkipped = (why) => {
    for (const s of state.steps) {
      if (s.status !== 'pending') continue;
      if (why === 'abort' || why === 'stop' || s.dependsOn.some(d => { const u = byId.get(d); return u && (u.status === 'failed' || u.status === 'skipped'); })) {
        s.status = 'skipped';
        s.error = why === 'abort' ? '已中断' : '上游步骤失败';
      }
    }
  };

  const execStep = async (st) => {
    const sp = specById.get(st.id);
    const attempts = sp.retries != null ? sp.retries : defaultRetries;
    const maxAttempts = 1 + attempts;
    st.status = 'running';
    st.startedAt = Date.now();
    st.error = '';
    emit({ type: 'step_start', step: st.id, description: st.description });
    persist();
    let lastErr = '';
    for (let a = 1; a <= maxAttempts; a++) {
      st.attempts = a;
      state.attempts++;
      if (a > 1) { st.status = 'retrying'; emit({ type: 'step_retry', step: st.id, attempt: a }); }
      try {
        const prompt = buildStepPrompt(norm.goal, sp, results, deps.maxStepChars);
        const ctx = { id, goal: norm.goal, results: Object.assign({}, results), upstream: sp.dependsOn.map(d => ({ id: d, output: results[d] || '' })), prompt, step: st };
        let r;
        const invoke = (workdir) => {
          if (workdir) { ctx.workdir = workdir; ctx.prompt = `工作目录（独立 git worktree）：${workdir}\n请在 ${workdir} 中完成以下任务。\n\n` + prompt; }
          return runStep(sp, ctx);
        };
        if (sp.worktree && typeof deps.withWorktree === 'function') {
          r = await deps.withWorktree(sp, invoke, { id });
        } else {
          r = await invoke('');
        }
        let ok, output, error;
        if (typeof r === 'string') { ok = true; output = r; error = ''; }
        else if (r && typeof r === 'object') {
          ok = r.ok !== false && !r.error;
          output = r.output != null ? String(r.output) : (r.result != null ? String(r.result) : '');
          error = r.error ? String(r.error) : '';
          if (r.workdir) st.workdir = String(r.workdir);
          if (r.branch) st.branch = String(r.branch);
        } else { ok = true; output = r == null ? '' : String(r); error = ''; }
        if (ok) {
          st.status = 'done';
          st.output = output;
          st.error = '';
          st.finishedAt = Date.now();
          results[st.id] = output;
          emit({ type: 'step_done', step: st.id, description: st.description });
          persist();
          return true;
        }
        lastErr = error || '步骤返回失败';
      } catch (e) {
        lastErr = String(e && e.message || e);
      }
      if (aborted) break;
      if (a < maxAttempts) emit({ type: 'step_error', step: st.id, attempt: a, error: lastErr });
    }
    st.status = aborted ? 'failed' : 'failed';
    st.error = aborted ? '已中断' : lastErr;
    st.finishedAt = Date.now();
    emit({ type: 'step_failed', step: st.id, description: st.description, error: st.error });
    persist();
    const cont = (sp.on_failure || 'stop') === 'continue';
    if (!cont) stopScheduling = true;
    else {
      // 标记直接 / 间接依赖它的步骤为 skipped
      for (const s of state.steps) {
        if (s.status === 'pending' && s.dependsOn.includes(st.id)) { s.status = 'skipped'; s.error = '上游步骤失败'; }
      }
    }
    return false;
  };

  const pump = () => {
    if (stopScheduling || aborted) return;
    for (const st of state.steps) {
      if (running.size >= maxConc) break;
      if (st.status !== 'pending') continue;
      if (st.dependsOn.some(d => { const u = byId.get(d); return u && (u.status === 'failed' || u.status === 'skipped'); })) {
        st.status = 'skipped'; st.error = '上游步骤失败'; continue;
      }
      if (!st.dependsOn.every(d => { const u = byId.get(d); return u && u.status === 'done'; })) continue;
      running.set(st.id, execStep(st).finally(() => { running.delete(st.id); pump(); }));
    }
  };

  pump();
  while (running.size) await Promise.race(Array.from(running.values()));
  if (aborted) { stopScheduling = true; markSkipped('abort'); }
  if (stopScheduling) markSkipped(aborted ? 'abort' : 'stop');
  // 仍有 pending（被 stop 卡住的）标为 skipped
  for (const s of state.steps) if (s.status === 'pending') { s.status = 'skipped'; s.error = s.error || '未执行'; }

  const failed = state.steps.filter(s => s.status === 'failed');
  const skipped = state.steps.filter(s => s.status === 'skipped');
  const done = state.steps.filter(s => s.status === 'done');
  state.status = aborted ? 'aborted' : failed.length ? (done.length ? 'partial' : 'failed') : (skipped.length ? 'partial' : 'done');
  state.finishedAt = Date.now();
  state.rounds = state.attempts;
  if (deps.signal && typeof deps.signal.removeEventListener === 'function') { try { deps.signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ } }
  persist();
  emit({ type: 'done', status: state.status });
  return {
    ok: failed.length === 0 && !aborted,
    status: state.status,
    error: failed.length ? `步骤失败：${failed.map(s => s.id).join(', ')}` : (aborted ? '已中断' : ''),
    id,
    steps: state.steps,
    results,
    attempts: state.attempts,
    rounds: state.rounds,
    state,
    report: formatOrchestrationReport(state)
  };
}

module.exports = { normalizeSpec, detectCycle, topoLevels, buildStepPrompt, formatOrchestrationReport, runOrchestration, stateFile };

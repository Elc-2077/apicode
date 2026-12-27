const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const state = require('./task-state');
const evidence = require('./task-evidence');

const edit = new Set(['write_file','edit_file','batch_edit','ast_edit','apply_patch','notebook_edit']);
const checks = new Set(['run_tests','run_build','visual_check','browser_review','browser_flow']);
const planner = require('./task-plan');
const makePlan = planner.create;

function instructions(s) {
  const rows = s.evidence?.items || [];
  return '执行计划（按实际仓库核对，箭头指向前置步骤）\n' + s.plan.stages.join('\n') +
    (rows.length > 1 ? '\n验收需求\n' + rows.map((r,i) => (i+1) + '. ' + r.text).join('\n') +
    '\n用 todo_write 跟踪进度，完成项可用 requirement 序号和 files 关联实际改动。' : '') +
    '\n如实说明未运行的测试、未验证的部分和风险。';
}

function describe(s) {
  if (!s) return '当前没有任务';
  const p = s.plan;
  const lines = ['目标 ' + s.goal];
  if (p) lines.push('阶段 ' + p.phase + ' · 已执行 ' + p.steps + ' 次工具调用',
    ...p.stages.map((v,i) => (i+1) + '. ' + v), ...p.adjustments.map(t => '调整 · ' + t));
  if (s.todos.length) lines.push(...s.todos.map(t => '[' + t.status + '] ' + t.content));
  if (s.changedFiles.length) lines.push('已改 ' + s.changedFiles.slice(-16).join(', '));
  if (s.failures?.length) {
    const f = s.failures.at(-1);
    lines.push('最近故障 · ' + f.tool + ' · ' + f.category + ' × ' + f.count + ' · ' + f.detail, '调整建议 · ' + f.strategy);
  }
  const gate = state.evaluateAcceptance(s);
  for (const row of s.closed && s.assessment ? s.assessment : gate.requirements || []) {
    lines.push((row.ok ? '已核对' : '待核对') + ' · ' + row.requirement + ' · ' +
      [...row.evidence, ...row.missing].slice(0,5).join('、'));
  }
  const detail = require('./task-reliability').describe(s);
  if (!gate.ok && !s.closed) lines.push(...gate.reasons.filter(r => r !== detail).map(r => '待处理 · ' + r));
  if (detail) lines.push(detail);
  return lines.join('\n');
}

function start(agent, text, hooks) {
  agent._planNote = null;
  agent._planMessage = null;
  agent._consultationRevision = null;
  const s = agent.taskState;
  if (typeof text !== 'string' || s?.plan?.phase === '恢复核对') return;
  if (!s || agent.mode === 'plan') return;
  s.declined = false;
  const request = evidence.requirements(text);
  // 未完成任务中间的提问不继承上一轮的验收要求，也不能把旧任务标为完成。
  if (request.query && s.evidence && !s.closed && !s.uncertain?.length) {
    agent._consultationRevision = s.revision;
    return;
  }
  if (!s.evidence || s.closed || (s.evidence.query && !request.query && request.items.length)) s.evidence = request;
  if (agent.depth || agent.config.autoPlan === false) return;
  if (!s.plan || s.plan.phase === '完成') {
    s.plan = makePlan(text, agent.rootDir, s.evidence);
    if (!s.plan) return;
    s.goal = String(text).slice(0, 1000);
    s.phase = s.plan.phase;
    if (typeof agent._searchTools === 'function' && agent._lazyEnabled()) {
      const names = ['repo_map', 'search_code', 'run_tests', 'run_build'];
      if (s.plan.visual) names.push('browser_review');
      if (s.plan.visual && /表单|交互|登录流程|端到端|e2e|form|login flow/i.test(text)) names.push('browser_flow');
      if (hooks.askUser) names.push('ask_user');
      agent._searchTools({ names });
    }
    const allowed = name => !agent._toolAllowed || agent._toolAllowed(name);
    agent._planNote = instructions(s) +
      (allowed('repo_map') && allowed('search_code') ? '\n先用 repo_map 或 search_code 查找受影响的入口、依赖与测试。' : '') +
      (s.plan.visual && allowed('browser_review') ? '前端使用 browser_review 检查布局，修复后复测。' : '');
    hooks.onNotice?.('\n' + describe(s) + '\n');
  }
}

function observe(agent, name, result, args, shell) {
  const s = agent.taskState, p = s?.plan;
  if (s) {
    evidence.observe(s, name, result, args);
    evidence.observeCheck(s, name, args, result, shell);
    if ((!shell && /^(?:⛔.*(?:拒绝|取消|禁止)|❌ 用户拒绝)/.test(String(result))) || shell?.aborted) s.declined = true;
  }
  if (!p) return '';
  p.steps++;
  let note = '';
  const failed = shell ? (!shell.complete || shell.code !== 0) : /^(❌|⛔|⏱|命令退出码)/.test(String(result)) ||
    (checks.has(name) && /❌/.test(String(result)));
  if (name === 'todo_write' && !failed && s.todos.length) {
    const pending = s.todos.find(t => t.status === 'in_progress') || s.todos.find(t => t.status === 'pending');
    p.phase = pending ? '实施 · ' + pending.content.slice(0,80) : '核对';
    if (!p.nodes) p.stages = s.todos.map(t => t.content);
  } else if (failed) {
    p.phase = '纠错';
    note = name + ' 未成功，先核对错误和前置条件，调整方案后重新验证。';
    if (name === 'browser_review' || name === 'browser_flow') note = '检查反馈的视口与元素，针对根因修改样式，再复查三个视口。';
    if (name === 'edit_file') note = '编辑未命中，重新读取目标文件并核对匹配范围，再做最小修改。';
    if (name === 'run_tests' || name === 'run_build') note = '定位第一处失败及相关调用方，修复后重跑原命令。';
    if (shell && !shell.complete) note = shell.started ? '先核实命令的实际结果，避免重复执行。' : '命令尚未启动，请检查工作目录和沙箱环境。';
    if (shell?.aborted || (!shell && /⛔|用户拒绝/.test(String(result)))) note = '操作已被拒绝或暂停，遵守权限范围，不重复被拒绝的操作。';
    if (!shell && String(result).startsWith('⛔ 路径越界')) note = '核对项目根目录，优先使用项目内路径。';
    if (p.adjustments.at(-1) !== note) p.adjustments.push(note);
    p.adjustments = p.adjustments.slice(-8);
  } else if (edit.has(name)) {
    p.phase = String(result).includes('【前端检查】❌') ? '布局修复' : (s.tests.failed.length || s.builds.failed.length ? '纠错' : '验证');
  } else if (checks.has(name) || (name === 'run_shell' && state.shellCheckKind(args.command))) {
    p.phase = state.evaluateAcceptance(s).ok ? '核对' : '验证';
  } else if (p.phase === '定位') p.phase = '实施';
  planner.update(s, name, !failed, args);
  s.phase = p.phase;
  return note && !String(result).startsWith('⛔ 路径越界') ? '\n【计划调整】' + note : '';
}

// Store only at complete request boundaries. Never replay an incomplete tool call.
function beforeRequest(agent, hooks) {
  if (agent._planNote && !agent._planMessage) agent._planMessage = agent.messages.at(-1);
  steer(agent, hooks);
  hooks.checkpoint?.();
}

// Keep generated planning text out of history, /retry and the editable user message.
function requestMessages(agent) {
  const original = agent._planMessage;
  if (!agent._planNote || !original || original.role !== 'user') return agent.messages;
  const note = agent._planNote;
  const content = typeof original.content === 'string' ? original.content + '\n\n' + note :
    [...original.content, { type: 'text', text: note }];
  return agent.messages.map(m => m === original ? { ...m, content } : m);
}

function steer(agent, hooks) {
  if (!hooks.takeSteering || hooks.signal?.aborted) return false;
  const input = hooks.takeSteering();
  if (!input?.length) return false;
  agent._consultationRevision = null;
  const s = agent.taskState;
  for (const text of input) {
    if (s?.evidence) {
      if (evidence.readOnly.test(text)) {
        s.evidence.items = s.evidence.items.filter(it => it.kind !== 'edit');
        s.evidence.readonly = true;
      }
      if (evidence.skipTests.test(text)) {
        s.evidence.items = s.evidence.items.filter(it => it.kind !== 'test');
        s.evidence.omitTests = true;
      }
      s.evidence.items.push(...evidence.requirements(text).items);
    }
    if (s?.plan) {
      planner.steer(s, text, agent.rootDir);
      if (s.evidence && s.plan.excluded?.length) {
        const excluded=s.plan.excluded.map(k=>k==='data'?'db':k);
        s.evidence.items=s.evidence.items.filter(it=>!it.requiredScope || !excluded.includes(it.requiredScope));
      }
      agent._planNote = instructions(s);
      s.plan.phase = s.phase = '重新规划';
      s.plan.adjustments.push('用户追加 ' + text.slice(0, 400));
      s.plan.adjustments = s.plan.adjustments.slice(-8);
    }
    if (s) s.notes = [...s.notes, text.slice(0, 1000)].slice(-8);
    agent.messages.push({ role: 'user', content: '用户追加要求，请先调整计划再继续：\n' + text });
    if (agent._planNote) agent._planMessage = agent.messages.at(-1);
  }
  hooks.onNotice?.('\n已纳入 ' + input.length + ' 条追加要求\n');
  return true;
}

function fingerprint(root, rel) {
  const file = path.resolve(root, rel);
  const within = (base, p) => {
    const r = path.relative(base, p);
    return !r.startsWith('..') && !path.isAbsolute(r);
  };
  try {
    if (!within(root, file)) return 'unknown';
    // 项目目录自身可能经过符号链接（如 macOS 的 /var），真实路径要成对比较。
    const realFile = fs.realpathSync(file);
    if (!within(fs.realpathSync(root), realFile)) return 'unknown';
    const st = fs.statSync(realFile);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return 'unknown';
    return crypto.createHash('sha256').update(fs.readFileSync(realFile)).digest('hex');
  } catch (e) { return e.code === 'ENOENT' ? 'missing' : 'unknown'; }
}
function protocol(agent) {
  return agent.protocol === 'responses' ? 'responses' : agent.type;
}
function compatible(agent, session) {
  const p = session?.progress;
  return !!(p?.version === 1 && p.state && session.cwd &&
    path.resolve(session.cwd) === path.resolve(agent.rootDir) && p.protocol === protocol(agent));
}
function snapshot(agent, extras = {}) {
  const s = agent.taskState;
  if (!s) return null;
  const files = Object.fromEntries(s.changedFiles.map(f => [f, fingerprint(agent.rootDir, f)]));
  return { version: 1, state: structuredClone(s), files, protocol: protocol(agent),
    reviews: [...agent.pendingReviews], unlocked: [...agent.sessionState.unlockedTools], ...extras };
}
function restore(agent, session) {
  const saved = session?.progress;
  if (!compatible(agent, session))
    throw new Error('无法恢复，请确认项目目录、接口协议及任务存档。');
  const s = state.normalizeState(structuredClone(saved.state));
  require('./task-reliability').restore(s,saved);
  const changed = s.changedFiles.filter(f => !saved.files?.[f] || saved.files[f] === 'unknown' ||
    fingerprint(agent.rootDir, f) !== saved.files[f]);
  if (changed.length) state.recordEdit(s, changed);
  if (changed.length || saved.interrupted || s.uncertain?.length) s.closed = false;
  agent.taskState = s;
  agent.readFiles.clear();
  agent.todos.splice(0, agent.todos.length, ...s.todos);
  agent.sessionState.todos = agent.todos;
  agent.pendingReviews = new Set((saved.reviews || []).filter(id =>
    require('./subagent-worktree').getPendingWorktree(id)?.rootDir === agent.rootDir));
  agent.sessionState.unlockedTools = (saved.unlocked || []).filter(t => !agent._unlockBlockedReason(t));
  if (s.plan && (saved.interrupted || changed.length || s.plan.phase !== '完成')) s.plan.phase = s.phase = '恢复核对';
  return ['继续上次任务，先重新检查工作区和未完成事项，不要重复已执行的外部操作。', describe(s),
    changed.length ? '存档后文件已变化，必须重新验证：' + changed.join(', ') : '',
    saved.inFlight?.length ? '中断时状态未知，请先核实结果：' + saved.inFlight.join(', ') : '',
    ...(saved.steering || []).map(v => '用户追加：' + v)].filter(Boolean).join('\n');
}
module.exports = { makePlan, start, observe, describe, beforeRequest, requestMessages, steer, snapshot, compatible, restore };

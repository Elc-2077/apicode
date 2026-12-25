const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const state = require('./task-state');

const edit = new Set(['write_file','edit_file','batch_edit','ast_edit','apply_patch','notebook_edit']);
const checks = new Set(['run_tests','run_build','visual_check','browser_review']);
const work = /实现|新增|开发|改造|重构|修复|优化|调整|修改|搭建|完成|编写|设计|检查并|implement|refactor|build|create|fix|update|migrate/i;
const ui = /页面|前端|布局|响应式|移动端|网页|网站|界面|样式|浏览器|frontend|webpage|layout|\b(css|html|ui|responsive)\b/i;
function makePlan(text) {
  const goal = String(text || '').trim();
  if (!work.test(goal)) return null;
  const requirements = goal.split(/[\n；;。]+|(?:然后|接着|并且|以及|同时)/)
    .map(t => t.trim()).filter(Boolean).slice(0, 10).map(t => t.slice(0, 180));
  const visual = ui.test(goal);
  return {
    phase: '定位', requirements, visual, adjustments: [], steps: 0,
    stages: ['定位入口与依赖', ...requirements.map(s => '实施 ' + s),
      ...(visual ? ['检查手机、平板和桌面布局'] : []), '运行相关验证', '核对需求与剩余风险']
  };
}

function describe(s) {
  if (!s) return '当前没有任务';
  const p = s.plan;
  const lines = ['目标 ' + s.goal];
  if (p) lines.push('阶段 ' + p.phase + ' · 已执行 ' + p.steps + ' 次工具调用',
    ...p.stages.map((v,i) => (i+1) + '. ' + v), ...p.adjustments.map(t => '调整 · ' + t));
  if (s.todos.length) lines.push(...s.todos.map(t => '[' + t.status + '] ' + t.content));
  if (s.changedFiles.length) lines.push('已改 ' + s.changedFiles.slice(-16).join(', '));
  const gate = state.evaluateAcceptance(s);
  if (!gate.ok) lines.push(...gate.reasons.map(r => '待处理 · ' + r));
  return lines.join('\n');
}

function start(agent, text, hooks) {
  agent._planNote = null;
  agent._planMessage = null;
  const s = agent.taskState;
  if (typeof text !== 'string' || s?.plan?.phase === '恢复核对') return;
  if (!s || agent.depth || agent.mode === 'plan' || agent.config.autoPlan === false) return;
  if (!s.plan || s.plan.phase === '完成') {
    s.plan = makePlan(text);
    if (!s.plan) return;
    s.goal = String(text).slice(0, 1000);
    s.phase = s.plan.phase;
    if (typeof agent._searchTools === 'function' && agent._lazyEnabled()) {
      const names = ['repo_map', 'search_code', 'run_tests', 'run_build'];
      if (s.plan.visual) names.push('browser_review');
      if (hooks.askUser) names.push('ask_user');
      agent._searchTools({ names });
    }
    const allowed = name => !agent._toolAllowed || agent._toolAllowed(name);
    agent._planNote = '执行计划（按实际项目修订，复杂工作用 todo_write 跟踪各项）\n' +
      s.plan.stages.join('\n') +
      (allowed('repo_map') && allowed('search_code') ? '\n先用 repo_map 或 search_code 查找受影响的入口、依赖与测试。' : '') +
      (s.plan.visual && allowed('browser_review') ? '前端使用 browser_review 检查布局，修复后复测。' : '');
    if (s.plan.requirements.length > 1) {
      agent._planNote += '\n按用户各项要求维护 todo_write。任何未完成项必须说明原因。';
    }
    hooks.onNotice?.('\n' + describe(s) + '\n');
  }
}

function observe(agent, name, result, args) {
  const s = agent.taskState, p = s?.plan;
  if (!p) return '';
  p.steps++;
  let note = '';
  const failed = /^(❌|⛔|⏱|命令退出码)/.test(String(result)) ||
    (checks.has(name) && /❌/.test(String(result)));
  if (name === 'todo_write' && !failed && s.todos.length) {
    const pending = s.todos.find(t => t.status === 'in_progress') || s.todos.find(t => t.status === 'pending');
    p.phase = pending ? '实施 · ' + pending.content.slice(0,80) : '核对';
    p.stages = s.todos.map(t => t.content);
  } else if (failed) {
    p.phase = '纠错';
    note = name + ' 未成功，先核对错误和前置条件，调整方案后重新验证。';
    if (name === 'browser_review') note = '检查反馈的视口与元素，针对根因修改样式，再复查三个视口。';
    if (name === 'edit_file') note = '编辑未命中，重新读取目标文件并核对匹配范围，再做最小修改。';
    if (name === 'run_tests' || name === 'run_build') note = '定位第一处失败及相关调用方，修复后重跑原命令。';
    if (/⛔|用户拒绝/.test(String(result))) note = '操作已被拒绝或暂停，遵守权限范围，不重复被拒绝的操作。';
    if (p.adjustments.at(-1) !== note) p.adjustments.push(note);
    p.adjustments = p.adjustments.slice(-8);
  } else if (edit.has(name)) {
    p.phase = String(result).includes('【前端检查】❌') ? '布局修复' : (s.tests.failed.length || s.builds.failed.length ? '纠错' : '验证');
  } else if (checks.has(name) || (name === 'run_shell' && state.shellCheckKind(args.command))) {
    p.phase = state.evaluateAcceptance(s).ok ? '核对' : '验证';
  } else if (p.phase === '定位') p.phase = '实施';
  s.phase = p.phase;
  return note ? '\n【计划调整】' + note : '';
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
  const s = agent.taskState;
  for (const text of input) {
    if (s?.plan) {
      const item = '追加 ' + text.slice(0,180);
      s.plan.stages.splice(Math.max(0, s.plan.stages.length - 1), 0, item);
      s.plan.stages = s.plan.stages.slice(-24);
      s.plan.phase = s.phase = '重新规划';
      s.plan.adjustments.push('用户追加 ' + text.slice(0, 400));
      s.plan.adjustments = s.plan.adjustments.slice(-8);
    }
    if (s) s.notes = [...s.notes, text.slice(0, 1000)].slice(-8);
    agent.messages.push({ role: 'user', content: '用户追加要求，请先调整计划再继续：\n' + text });
  }
  hooks.onNotice?.('\n已纳入 ' + input.length + ' 条追加要求\n');
  return true;
}

function fingerprint(root, rel) {
  const file = path.resolve(root, rel);
  const within = p => {
    const r = path.relative(root, p);
    return !r.startsWith('..') && !path.isAbsolute(r);
  };
  try {
    if (!within(file) || !within(fs.realpathSync(file))) return 'unknown';
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return 'unknown';
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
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
  const changed = s.changedFiles.filter(f => !saved.files?.[f] || saved.files[f] === 'unknown' ||
    fingerprint(agent.rootDir, f) !== saved.files[f]);
  if (changed.length) state.recordEdit(s, changed);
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

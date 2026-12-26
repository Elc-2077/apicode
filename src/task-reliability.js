// 长任务的故障记录与恢复保护。记录操作指纹，不把命令、访问令牌和表单内容写入恢复索引。
const crypto = require('node:crypto');
const { stableArgsKey } = require('./model-family');
const { maskSecrets } = require('./secrets');

function key(name, args) {
  return crypto.createHash('sha256').update(name + '\n' + stableArgsKey(args)).digest('hex');
}
function external(name) {
  return /^(?:run_shell|run_workflow|git_(?:commit|push|pull|merge|reset|checkout)|browser_(?:click|click_text|type|eval|flow|network)|computer_(?:click|key|type)|notebook_execute|worktree|task|parallel_tasks)$|^(?:mcp__|custom_)/.test(name);
}
function operation(name,args) {
  if (!external(name)) return null;
  return {name, key:args == null ? '' : key(name,args), at:Date.now()};
}
function remember(s, op) {
  if (!s || !op || !external(op.name)) return;
  s.uncertain ||= [];
  if (!s.uncertain.some(x => x.name === op.name && x.key === op.key))
    s.uncertain.push({name:op.name, key:op.key || '', at:op.at || Date.now()});
}
function restore(s,saved) {
  for (const op of saved.operations || []) remember(s,op);
  for (const name of saved.inFlight || []) {
    if (!saved.operations?.some(op => op.name === name)) remember(s,operation(name));
  }
}
function describe(s) {
  const list = (s?.uncertain || []).map((op,i) =>
    (i+1) + '. ' + op.name + (op.key ? ' #' + op.key.slice(0,8) : '') + ' · ' + new Date(op.at).toLocaleString());
  if (!list.length) return '';
  return '以下外部操作结果未知，先核实。核实前不重新执行。\n' + list.join('\n') +
    '\n核实后在终端输入 /resolve 序号 done（已生效）或 /resolve 序号 retry（确认未生效）。';
}
function reconcile(s,number,decision) {
  const i = Number(number)-1;
  if (!Number.isInteger(i) || !s?.uncertain?.[i] || !['done','retry'].includes(decision))
    throw new Error('请先用 /progress 查看待核实操作，再输入 /resolve 序号 done 或 retry');
  const [op] = s.uncertain.splice(i,1);
  if (decision === 'done') {
    s.confirmedOperations ||= [];
    s.confirmedOperations.push(op);
  }
  const msg = op.name + (decision === 'done' ? ' 已核实生效，禁止重放。' : ' 已确认未生效，下次执行仍遵守原有授权。');
  s.notes = [...(s.notes || []),msg].slice(-12);
  return msg;
}
function guard(s,name,args) {
  if (!s || !external(name)) return '';
  if (s.uncertain?.length) return '⛔ 中断时的外部操作尚未核实，未重新执行。' + describe(s);
  if (s.confirmedOperations?.some(op => op.name === name && (!op.key || op.key === key(name,args))))
    return '⛔ 相同操作已经核实生效，禁止重复执行。请检查现有结果。';
  return '';
}

const categories = [
  ['权限',/用户拒绝|权限|禁止执行|拒绝执行|EACCES|EPERM|permission denied/i,
    '保留用户的限制，不要重复请求同一操作。先用已允许的只读工具核实可行范围。'],
  ['超时',/^⏱|timed out|ETIMEDOUT|超时|deadline exceeded/i,
    '检查进程或外部状态，缩小到单个目标。确认原操作已停止后再分步执行。'],
  ['无改动',/前后内容相同|内容与原文相同/,
    '逐项对照预期输出与当前实现，选取确实不同的最小更改；若已满足需求，给出核验依据。'],
  ['匹配',/未找到匹配|不唯一|先读后写|未命中|文本匹配|does not match/i,
    '重新读取目标行与上下文，缩小替换范围或换用结构化编辑。'],
  ['环境',/ENOENT|not found|找不到|未安装|MODULE_NOT_FOUND|no such file|无法识别/i,
    '检查当前目录、入口文件、依赖和工具版本，再选择项目已有的命令。'],
  ['断言',/AssertionError|assertion|expected|actual|断言|测试失败|\bFAIL\b/i,
    '定位第一处断言，对照预期与实际值，沿调用链检查实现，先重跑单个失败用例，再跑原命令。'],
  ['编译',/SyntaxError|TypeError|TS\d{4}|编译|构建失败/i,
    '读取第一条编译诊断附近的代码和调用方，修复类型或语法后重跑原命令。']
];
function diagnose(name,output) {
  const raw = String(output || '');
  if (!/^(❌|⛔|⏱|命令退出码|未执行)/.test(raw) &&
      !(/^(run_tests|run_build|browser_flow|browser_review)$/.test(name) && /❌/.test(raw))) return null;
  const body = raw.slice(0,12000);
  const [category,pattern,strategy] = categories.find(x=>x[1].test(body)) ||
    ['执行失败', /error|失败|异常/i,'只读核对日志与前置条件，换用更小的可复现步骤，重跑原检查。'];
  const brief = body.split(/\n/).find(l=>pattern.test(l)) || body.split(/\n/)[0];
  const detail = maskSecrets(brief.trim().slice(0,240));
  return {category,detail,strategy};
}
function begin(agent) {
  agent._recovery = { recent:[], blocked:0, stopped:false, failures:new Map() };
}
function blocked(agent,name,args) {
  const s = agent.taskState;
  const unsafe = guard(s,name,args);
  if (unsafe) return unsafe;
  const state = agent._recovery;
  if (!state) return '';
  if (state.stopped) return '⛔ 已暂停无进展的重复操作。';
  const prior = state.failures.get(key(name,args));
  if (prior && prior.count>=3 && prior.revision === s?.revision)
    return '⛔ 未重新执行，连续失败。请先更换方案。' + prior.strategy;
  return '';
}
function observe(agent,name,args,result,skipped) {
  const s = agent.taskState, state = agent._recovery;
  if (!state || !s) return '';
  const id = key(name,args);
  const issue = diagnose(name,result);
  const signature = id + ':' + s.revision + ':' + (issue ? issue.category : key('',String(result).slice(0,2400)));
  state.recent = [...state.recent.slice(-11),signature];
  let note = '';
  if (issue && !skipped) {
    const prev = state.failures.get(id);
    const count = prev?.revision === s.revision ? prev.count+1 : 1;
    const entry = { ...issue, tool:name, revision:s.revision, count };
    state.failures.set(id,entry);
    s.failures = [...(s.failures || []).slice(-7),entry];
    note = '\n【' + issue.category + '】' + issue.detail + '\n' +
      (count>1 ? '相同操作已失败 ' + count + ' 次，切换策略。' : '') + issue.strategy;
    if (issue.category === '超时') remember(s,operation(name,args));
  } else if (!issue) state.failures.delete(id);
  state.blocked = skipped ? state.blocked+1 : 0;
  const recent = state.recent;
  const loop = [1,2,3,4].some(n => recent.length>=n*3 && recent.slice(-3*n,-n).every((v,i)=>v===recent[recent.length-2*n+i]));
  if ((loop && recent.length>=6) || state.blocked>=3) {
    state.stopped = true;
    note += '\n连续操作没有新证据，已暂停并保留进度。';
  }
  return note;
}

// 对外部异步工具设定等待上限。超时后发出取消信号，并对无法确认副作用的调用启用核对保护。
async function invoke(agent,name,args,ctx,execute) {
  const configured = Number(agent.config?.toolTimeoutMs);
  const timeout = Number.isFinite(configured) && configured>0 ? Math.min(3600000,Math.ceil(configured)) : 0;
  if (/^run_(shell|tests|build)$/.test(name)) {
    if (timeout) ctx.toolTimeoutMs = timeout;
    return execute(name,args,ctx);
  }
  if (name === 'ask_user' || /^(task|parallel_tasks|run_workflow)$/.test(name)) return execute(name,args,ctx);
  const ctrl = new AbortController();
  const parent = ctx.signal;
  const limit = timeout || 180000;
  let timer, release;
  const stop = new Promise(resolve=>{release=resolve;});
  const cancel = () => { ctrl.abort(); release('⛔ 已中断 ' + name); };
  if (parent?.aborted) return '⛔ 已中断 ' + name;
  parent?.addEventListener('abort',cancel,{once:true});
  const arm = () => {
    timer = setTimeout(()=>{
      ctrl.abort();
      release('⏱ ' + name + ' 超时（' + limit + 'ms），已请求取消，尚未确认结果。');
    },limit);
  };
  const confirm = ctx.confirm;
  if (confirm) ctx.confirm = async request => {
    clearTimeout(timer);
    try { return await confirm(request); }
    finally { if (!ctrl.signal.aborted) arm(); }
  };
  ctx.signal = ctrl.signal;
  arm();
  try { return await Promise.race([execute(name,args,ctx),stop]); }
  finally { clearTimeout(timer); parent?.removeEventListener('abort',cancel); }
}
module.exports = { operation, remember, restore, describe, reconcile, guard, diagnose, begin, blocked, observe, invoke };

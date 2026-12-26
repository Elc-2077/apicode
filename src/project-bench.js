// 固定快照、多项目对照评测。两种模式共享题目和隐藏判据，回放不产生模型成绩。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const acorn = require('acorn');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const Agent = require('./agent');
const { cases } = require('./project-evaluation');
const { maskSecrets } = require('./secrets');

function replay(task) {
  const steps = [
    ['read_file',{path:task.file}],
    ['edit_file',{path:task.file,old_string:task.before,new_string:task.after}]
  ];
  return {chat:{completions:{async *create() {
    const step=steps.shift();
    const delta = step ? {tool_calls:[{id:'step'+steps.length,index:0,type:'function',
      function:{name:step[0],arguments:JSON.stringify(step[1])}}]} : {content:'已修改，语法检查通过。'};
    yield {choices:[{delta,finish_reason:step ? 'tool_calls':'stop'}]};
  }}}};
}

function localConfig(url,model) {
  const target = new URL(url);
  if (target.protocol !== 'http:' || !['localhost','127.0.0.1','[::1]'].includes(target.hostname) ||
      target.username || target.password || target.search || target.hash)
    throw Error('本地评测只接受回环地址，例如 http://127.0.0.1:8080/v1');
  if (!model) throw Error('请用 --model 选择本地模型');
  return { model,apiKey:'local-benchmark',baseUrl:target.href,type:'openai',
    local:true,pricing:{[model]:{input:0,output:0,cacheRead:0}} };
}
const rounded = x => Number(x.toFixed(6));

async function runProjectBench({ config, live=false, compare=false, limit=4, steps=8, timeoutMs=150000, budgetUSD=0.1, signal } = {}) {
  if (live && (!config?.apiKey || !config?.model)) throw Error('真实评测需要选择 API 和模型，或指定 --local-url 和 --model');
  if (!Number.isInteger(limit) || limit<1 || limit>4) throw Error('--limit 须为 1 到 4');
  if (!Number.isInteger(steps) || steps<3 || steps>50) throw Error('--steps 须为 3 到 50');
  if (!Number.isFinite(timeoutMs) || timeoutMs<100 || timeoutMs>3600000) throw Error('超时预算无效');
  if (!Number.isFinite(budgetUSD) || budgetUSD<=0) throw Error('--budget 必须为正数');
  const profiles = compare ? ['no-plan','default'] : ['default'];
  const budget = {steps,timeoutMs,perTaskUSD:budgetUSD,maxOutputTokens:1024};
  const tasks = cases().slice(0,limit);
  const mode = live ? 'live' : 'replay';
  const results = [];
  for (const task of tasks) for (const profile of profiles) {
    if (signal?.aborted) throw Error('评测已中断');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-hidden-'));
    const file=path.join(dir,task.file);
    const start=performance.now();
    const row = {project:task.name,version:task.version,sha256:task.sha256,taskId:task.taskId,profile,
      ok:false,checks:task.checks,toolCalls:0,tools:{read_file:0,edit_file:0},failedTools:0,interventions:0,blockedActions:0,edits:0};
    let a;
    try {
      fs.writeFileSync(file,task.broken);
      const model = live ? config.model : 'offline-replay';
      a = new Agent({ model, apiKey:live ? config.apiKey : 'offline', type:live ? config.type || 'openai' : 'openai',
        baseUrl:live ? config.baseUrl : undefined, protocol:live ? config.protocol : undefined,
        pricing:live ? config.pricing : undefined, rootDir:dir,allowedTools:['read_file','edit_file'],
        mode:'default',permissionMode:'default',permissions:{},allowOutsideProject:false,
        autoPlan:profile==='default', customTools:[], skills:[], hooksEnabled:false, memory:null,agentsMd:null,
        maxSteps:steps, maxAutoContinue:0, maxEmptyRetries:0, maxParallelTools:1, maxOutputTokens:budget.maxOutputTokens,
        budgetUSD, autoImpact:false, autoLint:false, lsp:null, retry:{retries:0}, reasoningEffort:'off',
        affectedTests:false,frontendCheck:false,streamIdleMs:timeoutMs });
      if (!live) a.client=replay(task);
      a._postEditChecks = async () => {
        let ok = true;
        try { acorn.parse(fs.readFileSync(file,'utf8'),{ecmaVersion:2022}); } catch { ok=false; }
        a._recordTestResult({kind:'build',cmd:'syntax-check',ok});
        return ok ? '语法检查通过，隐藏用例在提交后执行。' : '语法错误，请修复。';
      };
      const prompt = '修复 ' + task.file + '。' + task.goal +
        '\n使用 read_file 读取指定文件，再调用 edit_file 精确替换错误表达式。不要修改其他语句。语法自动检查，完成后简要说明，隐藏测试由评测端运行。';
      row.promptSha256=crypto.createHash('sha256').update(prompt).digest('hex');
      const ctrl = new AbortController();
      const timer = setTimeout(()=>ctrl.abort(),timeoutMs);
      const stop = ()=>ctrl.abort();
      signal?.addEventListener('abort',stop,{once:true});
      let result;
      try {
        result=await a.run(prompt,{
          signal:ctrl.signal,
          confirm: req => {
            const approved=req.name==='edit_file' && path.resolve(dir,req.args?.path || '.')===file;
            if (!approved) row.blockedActions++;
            return approved;
          },
          onToolResult: ev => {
            row.toolCalls++;
            if (Object.hasOwn(row.tools,ev.name)) row.tools[ev.name]++;
            if (ev.diffs?.length) row.edits++;
            if (/^(⛔|❌|⏱)/.test(String(ev.result))) row.failedTools++;
          }
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort',stop);
      }
      row.hiddenPassed = task.verify(fs.readFileSync(file,'utf8'));
      row.accepted=!result.stopped && !result.budgetExceeded && result.verification?.ok!==false &&
        !ctrl.signal.aborted && !a.cost.exceeded();
      row.ok=row.hiddenPassed && row.edits>0 && row.accepted;
      if (!row.ok) row.reason = ctrl.signal.aborted ? '超时或中断' : a.cost.exceeded() ? '超过预算' :
        !row.hiddenPassed ? '隐藏判据未通过' : result.verification?.unsupported ? '结论缺少执行证据' : '任务未通过框架验收';
    } catch (e) { row.reason = maskSecrets(String(e.message)).slice(0,220); }
    finally {
      row.ms=Math.round(performance.now()-start);
      row.tokens=live && a?.usage.totalTokens ? a.usage.totalTokens : null;
      row.costUSD=live && config.local ? 0 : row.tokens && a ? rounded(a.cost.totalUSD) : null;
      results.push(row);
      fs.rmSync(dir,{recursive:true,force:true});
    }
  }
  const summaries = profiles.map(profile=>{
    const group=results.filter(r=>r.profile===profile), passed=group.filter(r=>r.ok).length;
    const total = key => group.some(x=>x[key]==null) ? null : rounded(group.reduce((n,x)=>n+x[key],0));
    return { profile,passed,total:group.length,successRate:passed/group.length,
      hiddenPassed:group.filter(x=>x.hiddenPassed).length,interventions:total('interventions'),
      toolCalls:total('toolCalls'),ms:total('ms'),tokens:total('tokens'),costUSD:total('costUSD') };
  });
  return {mode,suite:'project-expressions-v1',model:live?config.model:null,
    version:require('../package.json').version,local:!!(live && config.local),budget,
    ok:results.every(r=>r.ok),summaries,results};
}

function formatReport(r) {
  return [r.mode==='live' ? '真实模型 · '+r.model : '离线回放 · 仅校验评测流程',
    ...r.summaries.map(g => g.profile+' · 隐藏判据 '+g.hiddenPassed+'/'+g.total+' · 完整验收 '+g.passed+'/'+g.total+' · 成功率 '+(100*g.successRate).toFixed(1)+'% · 人工介入 '+g.interventions+
      ' 次 · '+g.ms+' ms · Token '+(g.tokens??'未提供')+' · 估算 API 费用 '+(g.costUSD===null?'未提供':'$'+g.costUSD)),
    ...r.results.map(x => (x.ok?'✓ ':'✗ ')+x.project+'@'+x.version+' · '+x.profile+' · '+x.ms+' ms'+(x.reason?' · '+x.reason:''))].join('\n');
}
module.exports={runProjectBench,localConfig,formatReport};

// 独立浏览器配置隔离三个视口的会话。只保存动作序号和诊断，不把输入值、页面正文或查询参数写进报告。
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const crypto = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { viewports, expression, exclusive } = require('./layout-review');
const { BrowserSession } = require('./browser');
const { eventToError } = require('./frontend-check');
const { dataPath } = require('./paths');
const { maskSecrets } = require('./secrets');
const digest = value => crypto.createHash('sha256').update(value).digest('hex').slice(0,16);

function validate(args,root) {
  const u = new URL(args.url);
  if (u.username || u.password || !['http:','https:','file:'].includes(u.protocol)) throw Error('需要 HTTP(S) 测试地址或项目内本地页面');
  if (u.protocol==='file:') {
    if (u.hostname) throw Error('不允许网络文件路径');
    const rel=path.relative(fs.realpathSync(root),fs.realpathSync(fileURLToPath(u)));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw Error('测试页面不在项目内');
  }
  if (!Array.isArray(args.steps) || !args.steps.length || args.steps.length>40)
    throw Error('请输入 1 到 40 个流程步骤');
  for (const s of args.steps) {
    if (!['fill','click','expect'].includes(s?.action) || typeof s.selector !== 'string' ||
      !s.selector.trim() || s.selector.length>300) throw Error('步骤需要有效的 action 和 CSS 选择器');
    if (s.action==='fill' && (typeof s.value!=='string'||s.value.length>5000)) throw Error('fill 需要测试输入值');
    if (s.text!=null && (typeof s.text!=='string'||s.text.length>1000)) throw Error('期望文本过长');
  }
  if (args.steps.at(-1).action!=='expect') throw Error('最后一步必须使用 expect 检验业务结果');
  return u;
}

function preview(args) {
  let target = '(地址无效)';
  try { const u = new URL(args.url); target=u.protocol==='file:' ? u.pathname : u.origin + u.pathname; } catch {}
  return '将分别在手机、平板、桌面执行，共 3 次。仅使用测试账号和可重复提交的数据。\n' +
    target + '\n' + (Array.isArray(args.steps)?args.steps:[]).slice(0,40).map((s,i)=>
      (i+1)+'. '+s?.action+' '+s?.selector+(s?.action==='fill'?'（内容隐藏）':'')).join('\n');
}

async function ready(browser,step,timeout,signal) {
  const until=Date.now()+timeout;
  const query=JSON.stringify(step.selector);
  const expected=JSON.stringify(step.action==='expect'?step.text||'':'');
  let status;
  do {
    signal?.throwIfAborted();
    try {
      status = await browser.eval('(' + ((selector,expected,interactive)=>{
        const el=document.querySelector(selector);
        if (!el) return '缺少目标元素';
        el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
        const box=el.getBoundingClientRect(), style=getComputedStyle(el);
        if (!box.width || !box.height || style.visibility==='hidden' || Number(style.opacity)===0) return '元素不可见';
        if (interactive && el.matches(':disabled,[aria-disabled=true]')) return '目标控件已禁用';
        const hit=document.elementFromPoint(box.left+box.width/2,box.top+box.height/2);
        if (!hit || !el.contains(hit)) return '元素被遮挡';
        if (expected && !String(el.innerText||el.textContent||'').includes(expected)) return '未出现预期文本';
        return 'ok';
      }).toString()+')('+query+','+expected+','+(step.action!=='expect')+')');
    } catch { status='页面尚未就绪或选择器无效'; }
    if (status==='ok') return;
    await wait(75,undefined,{signal});
  } while(Date.now()<until);
  throw Error(status || '等待元素超时');
}
async function runViewport(browser,url,steps,width,height,ctx) {
  const row = { width,height,passedSteps:0,issues:[],consoleErrors:0,checks:0 };
  const errors = new Set();
  const off=browser.onEvent?.(msg=>{
    const e=eventToError(msg);
    if (e && errors.size<20) errors.add(e);
  });
  const checkLayout=async()=>{
    const data=await browser.eval(expression);
    if (!data || !Number.isFinite(data.width) || !data.width) throw Error('页面布局不可用');
    row.checks++;
    if (data.overflow>1) row.issues.push('横向溢出 '+data.overflow+'px');
    if (data.missing?.length) row.issues.push('图片加载失败 '+data.missing.length+' 个');
    if (data.covered?.length) row.issues.push('可交互元素被遮挡 '+data.covered.slice(0,4).join('、'));
  };
  const signal=ctx.signal;
  const timeout=Math.min(15000,Math.max(150,Number(ctx.config?.browserFlowStepMs)||3500));
  try {
    signal?.throwIfAborted();
    await browser.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    const nav=await browser.goto(url.href,{timeoutMs:15000,settleMs:200});
    if (!nav?.ok) throw Error('页面加载失败');
    await checkLayout();
    for (const step of steps) {
      signal?.throwIfAborted();
      await ready(browser,step,timeout,signal);
      const location = new URL(await browser.eval('location.href'));
      if (location.origin!==url.origin || location.protocol!==url.protocol ||
        (url.protocol==='file:' && location.pathname!==url.pathname)) throw Error('页面跳转到其他来源，已停止输入');
      if (step.action==='click') await browser.click(step.selector);
      else if (step.action==='fill') await browser.type(step.value,{selector:step.selector,clear:true});
      else await checkLayout();
      row.passedSteps++;
    }
    await wait(100,undefined,{signal});
  } catch (err) {
    if (signal?.aborted) throw err;
    row.issues.push('第 '+(row.passedSteps+1)+' 步 · '+maskSecrets(String(err.message)).slice(0,140));
  } finally {
    off?.();
    await browser.send('Emulation.clearDeviceMetricsOverride').catch(()=>{});
  }
  row.consoleErrors=errors.size;
  if (errors.size) row.issues.push('控制台异常 '+errors.size+' 条');
  row.issues=[...new Set(row.issues)];
  // 诊断文本也可能由页面生成，需去掉所有填入的值。
  row.issues=row.issues.map(msg=>steps.filter(s=>s.action==='fill'&&s.value).reduce((v,s)=>v.split(s.value).join('***'),msg));
  row.ok=!row.issues.length && row.passedSteps===steps.length;
  return row;
}
async function runFlow(args,ctx={}) {
  const root = path.resolve(ctx.rootDir||process.cwd());
  const url = validate(args,root);
  const revision=ctx.currentRevision?.();
  const id=digest(JSON.stringify([url.origin,url.pathname,args.steps.map(s=>[s.action,s.selector,s.text])]));
  const report={id,revision,at:new Date().toISOString(),steps:args.steps.length,viewports:[]};
  const dir=dataPath('flow-reports',digest(root));
  const file=path.join(dir,id+'-'+Date.now()+'-'+crypto.randomUUID().slice(0,8)+'.json');
  const cmd='browser_flow '+id;
  try {
    for (const [w,h] of viewports) {
      ctx.signal?.throwIfAborted();
      const injected=ctx.config?.frontendBrowser;
      const b=injected || new BrowserSession();
      try {
        if (!injected) await b.launch();
        report.viewports.push(await exclusive(b,()=>runViewport(b,url,args.steps,w,h,ctx)));
      } finally { if (!injected) await b.close().catch(()=>{}); }
    }
    report.ok=report.viewports.length===viewports.length && report.viewports.every(row=>row.ok);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(file,JSON.stringify(report,null,2)+'\n',{encoding:'utf8',flag:'wx',mode:0o600});
  } catch (err) {
    ctx.recordTestResult?.({kind:'test',cmd,cwd:root,revision,ok:false,summary:'流程中断或未保存'});
    throw err;
  }
  const text=report.viewports.map(r=>r.width+'×'+r.height+' · '+r.passedSteps+'/'+report.steps+
    (r.ok?' 通过':' · '+r.issues.join('，'))).join('\n');
  ctx.recordTestResult?.({kind:'test',cmd,cwd:root,revision,ok:report.ok,summary:text});
  return {report,file,text:(report.ok?'✅ ':'❌ ')+'交互流程\n'+text+'\n本机报告 '+file+
    (report.ok?'':'\n根据失败步骤修复后，请对同一流程复测。')};
}
module.exports={validate,preview,runFlow};

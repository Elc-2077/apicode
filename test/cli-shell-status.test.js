const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const home = process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-shell-status-'));
const Agent = require('../src/agent');
const { createSandbox, winAppContainerArgs, windowsNodeDir } = require('../src/sandbox');
const { runShellAsync } = require('../src/agent-tools');
const { executeToolBatch } = require('../src/provider-adapters');
const rel = require('../src/task-reliability');
const ts = require('../src/task-state');
const progress = require('../src/task-progress');
const sessions = require('../src/sessions');

function make(opts = {}) {
  const a = new Agent({ rootDir:home, model:'mock', apiKey:'mock', agentsMd:null, memory:null,
    sandbox:'soft', hooksEnabled:false, autoPlan:false, ...opts });
  a.taskState = ts.createTaskState('核实命令');
  rel.begin(a);
  return a;
}
const run = async (a, name, args, hooks={}) => (await executeToolBatch(
  a,[{name,args}],{confirm:()=>true, ...hooks},x=>x))[0].result;

// 模拟沙箱进程，覆盖 Windows 握手而不依赖特定平台或用户目录权限。
function wrapper(source) {
  return { mode:'on', wrap:() => ({ command:process.execPath, args:['-e',source], shell:false, handshake:true }) };
}
function ready(source) {
  return wrapper("process.stderr.write('APICODE_RE');setImmediate(()=>process.stderr.write('ADY\\r\\n'));" +
    "process.stdin.once('data',s=>{if(s.toString().trim()!=='go')process.exit(41);" + source + '});');
}

test('主目录、盘根及运行时目录不传播项目权限，普通项目仍隔离，Code.exe 不是 Node', () => {
  const args = rootDir => winAppContainerArgs('echo ok',{rootDir});
  for (const dir of [os.homedir(), path.dirname(os.homedir()), path.parse(home).root, os.tmpdir(), path.dirname(process.execPath)])
    assert.ok(args(dir).includes('-NoProjectGrant'),dir);
  assert.ok(!args(home).includes('-NoProjectGrant'));
  assert.equal(windowsNodeDir('C:\\apps\\Code.exe', ''),'');
  assert.equal(windowsNodeDir('C:\\apps\\node.exe','42.0'),'');
  assert.equal(windowsNodeDir('C:\\node\\node.exe',''),'C:\\node');
  const sandbox=createSandbox({mode:'on',platform:'win32',hasWinAppContainer:true,rootDir:os.homedir()});
  const direct=sandbox.wrap('echo ok');
  assert.ok(!direct.args.includes('-WaitForStart'));
  const timed=sandbox.wrap('echo ok',undefined,{handshake:true,timeoutMs:350});
  assert.ok(timed.handshake && timed.args.includes('-WaitForStart'));
  assert.equal(timed.args[timed.args.indexOf('-TimeoutMs')+1],'350');
});

test('准备阶段超时或取消，命令没有获得运行许可', async () => {
  const sandbox=wrapper('setTimeout(()=>{},10000)');
  let started=0;
  const opts={sandbox,setupTimeoutMs:60,onStart:()=>started++};
  const r=await runShellAsync('echo ok',home,opts);
  assert.ok(r.timedOut && !r.started && !r.complete);
  const ctrl=new AbortController();
  ctrl.abort();
  const cancelled=await runShellAsync('echo ok',home,{...opts,signal:ctrl.signal});
  assert.ok(cancelled.aborted && !cancelled.started);
  assert.equal(started,0);
});

test('沙箱启动失败不会留下待核实记录、假测试失败或通过记录', async () => {
  for (const name of ['run_shell','run_tests','run_build']) {
    const a=make();
    a._sandbox=wrapper('process.stderr.write("setup error\\n");process.exitCode=1');
    const out=await run(a,name,{command:'npm test'},{onOperationStart:()=>assert.fail('未允许执行')});
    assert.match(out,/命令尚未启动/);
    assert.match(out,/setup error/);
    assert.equal(a.taskState.failures[0].category,'未启动');
    assert.equal(a.taskState.uncertain?.length||0,0);
    for (const bucket of [a.taskState.tests,a.taskState.builds]) assert.deepEqual(bucket,{passed:[],failed:[]});
    assert.equal(rel.guard(a.taskState,name,{command:'npm test'}),'');
  }
});

test('命令输出超时字样、伪控制标记或主动退出 124 均不触发核实保护', async () => {
  const a=make();
  let started=0,ended=0;
  const hooks={onOperationStart:()=>started++,onOperationEnd:()=>ended++};
  a._sandbox=ready("process.stderr.write('APICODE_EXIT\\nAPICODE_TIMEOUT\\n');process.stdout.write('⏱ 超时只是文本');");
  const ok=await run(a,'run_shell',{command:'echo ok'},hooks);
  assert.match(ok,/⏱ 超时只是文本/);
  assert.match(ok,/APICODE_TIMEOUT/);
  assert.equal(a.taskState.failures,undefined);
  a._sandbox=ready("process.stderr.write('APICODE_EXIT\\n超时');process.exitCode=124;");
  assert.match(await run(a,'run_shell',{command:'npm test'},hooks),/命令退出码 124/);
  assert.equal(a.taskState.tests.failed.length,1);
  assert.equal(a.taskState.uncertain?.length||0,0);
  assert.equal(started,2);
  assert.equal(ended,2);
  assert.match(ts.evaluateAcceptance(a.taskState,{maxNudges:0}).warning,/测试失败/);
});

test('执行中超时、异常退出或中断保留防重放保护，既不计作测试失败也不伪报通过', async () => {
  for (const name of ['run_shell','run_tests','run_build']) {
    const a=make({toolTimeoutMs:125});
    const ctrl=new AbortController();
    a._sandbox=ready(name==='run_shell' ? "process.stderr.write('APICODE_TIMEOUT\\n');process.exitCode=124;" :
      name==='run_build' ? 'process.exit(8)' : 'setTimeout(()=>{},10000)');
    const args={command:'npm test'};
    const hooks={signal:ctrl.signal,onOperationStart:()=>{
      if(name==='run_tests')setTimeout(()=>ctrl.abort(),50);
    }};
    const result=await run(a,name,args,hooks);
    assert.match(result,/核实执行结果/);
    assert.equal(a.taskState.uncertain.length,1);
    assert.match(await run(a,name,args),/未重新执行/);
    assert.equal(a.taskState.tests.failed.length+a.taskState.builds.failed.length,0);
    assert.equal(ts.evaluateAcceptance(a.taskState).status,'pending');
    assert.equal(sessions.historyStatus(progress.snapshot(a,{interrupted:true})),'待核实');
    assert.match(progress.describe(a.taskState),/\/resolve 1 done.*\/resolve 1 retry/);
    rel.reconcile(a.taskState,1,'retry');
    assert.equal(rel.guard(a.taskState,name,args),'');
  }
});

test('等待确认、拒绝、权限拦截和解析错误不会被当作已经执行', async () => {
  const a=make();
  let starts=0;
  const hooks={onOperationStart:()=>starts++,confirm:()=>false};
  assert.match(await run(a,'run_shell',{command:'echo ok'},hooks),/拒绝/);
  a.mode='plan';
  assert.match(await run(a,'run_shell',{command:'echo ok'},hooks),/禁止/);
  a.mode='default';
  const ctrl=new AbortController();
  assert.match(await run(a,'run_shell',{command:'echo ok'},{
    ...hooks,signal:ctrl.signal,confirm:async()=>{ ctrl.abort(); return true; }
  }),/取消/);
  await executeToolBatch(a,[{name:'run_shell',parseError:new Error('bad JSON')}],hooks,x=>x);
  assert.equal(starts,0);
  assert.equal(a.taskState.uncertain,undefined);
});

test('并发同名操作分别出入存档，先返回的和被拒绝的不会影响恢复', async () => {
  const a=make({maxParallelTools:3});
  const pending=new Set();
  let release,entered;
  const both=new Promise(resolve=>{entered=resolve;});
  const slow=new Promise(resolve=>{release=resolve;});
  const name='mcp__mock__apply';
  a.mcp={call:async(_,args)=>{
    if (args.i===2) { entered(); return slow; }
    await both;
    return 'ok';
  }};
  let snapshot;
  const calls=[1,2,3].map(i=>({id:String(i),name,args:{i}}));
  const hooks={confirm:({args})=>args.i!==3,onOperationStart:op=>pending.add(op),onOperationEnd:op=>{
    assert.ok(pending.delete(op));
    if (op.key===rel.operation(name,{i:1}).key) {
      snapshot=progress.snapshot(a,{operations:[...pending],interrupted:true});
      release('ok');
    }
  }};
  await executeToolBatch(a,calls,hooks,x=>x);
  assert.equal(pending.size,0);
  const restored=make();
  progress.restore(restored,{cwd:home,progress:snapshot});
  assert.deepEqual(restored.taskState.uncertain.map(x=>x.key),[rel.operation(name,{i:2}).key]);
});

test('孤立的未知命令只显示短提示，完整指纹说明限于进度，真实失败仍明确显示', async () => {
  const a=make();
  const op=rel.operation('run_shell',{command:'do not store this private sample'});
  rel.remember(a.taskState,op);
  const notices=[];
  a.client={chat:{completions:{async *create() {
    yield {choices:[{delta:{content:'已保留现有进度。'},finish_reason:'stop'}]};
  }}}};
  const res=await a.run('查看进度',{onNotice:(s,meta)=>notices.push([s,meta])});
  assert.equal(res.verification.ok,false);
  assert.equal(res.verification.status,'pending');
  assert.equal(a.taskState.closed,false);
  assert.equal(notices.filter(([,m])=>m?.verification).length,1);
  assert.equal(res.content.split('待核实 · ').length,2);
  assert.doesNotMatch(res.content,/验收闸门|未通过验收|尚未完成|\/resolve|run_shell|private sample/);
  assert.match(res.content,/1 条命令.*未自动重试.*\/progress/);
  const detail=progress.describe(a.taskState);
  assert.equal(detail.split(op.key.slice(0,8)).length,2);
  assert.doesNotMatch(detail,/private sample/);
  ts.recordTestResult(a.taskState,{kind:'test',cmd:'npm test',ok:false});
  const failed=ts.evaluateAcceptance(a.taskState);
  assert.equal(failed.status,'failed');
  assert.match(failed.warning,/测试失败[\s\S]*待核实/);
});

function checking() {
  const a = make();
  progress.start(a, '运行测试', {});
  return a;
}
const report = (a,answer='测试已通过') => ts.evaluateAcceptance(a.taskState,{answer,maxNudges:0});

test('越界的测试工作目录只解释一次，不当作用户拒绝或其他无关命令',async()=>{
  const a = checking();
  const msg = await run(a,'run_shell',{command:'npm.cmd test',cwd:'..'});
  assert.equal(msg.split('路径越界').length,2);
  assert.match(msg,/省略 cwd/);
  assert.doesNotMatch(msg,/用户拒绝|保留用户|allowOutsideProject/);
  assert.equal(a.taskState.declined,false);
  assert.match(report(a).warning,/未通过验收.*run_shell.*工作目录.*未启动.*省略 cwd/);
  const b = checking();
  await run(b,'run_shell',{command:'git status',cwd:'..'});
  assert.doesNotMatch(report(b).warning,/超出项目|拦截/);
  assert.match(report(b).warning,/没有可核实.*run_tests/);
});

test('交互终端项目外命令须明确单次授权，自动模式、全同意、计划模式和 deny 均不会越权',async()=>{
  const {executeTool}=require('../src/agent-tools');
  const rootDir=fs.mkdtempSync(path.join(home,'boundary-'));
  const args={command:'node --version',cwd:'..',outsideReason:'核对父目录环境'};
  let asked=0;
  const opts={mode:'auto',rootDir,interactiveOutside:true,confirm:async r=>{
    asked++;
    assert.equal(r.outsideOnce,true);
    assert.match(r.preview,/核对父目录环境.*\n.*node --version/);
    return 'allow_once';
  }};
  const exec=ctx=>executeTool('run_shell',args,{...opts,...ctx});
  assert.match(await exec({interactiveOutside:false}),/路径越界/);
  assert.match(await exec({mode:'plan'}),/路径越界|计划模式/);
  assert.match(await exec({permissions:{deny:['run_shell']}}),/权限规则拒绝/);
  assert.match(await exec({confirm:async()=>true}),/拒绝/);
  assert.match(await exec({confirm:async()=>({approved:true,remember:true})}),/拒绝/);
  assert.equal(asked,0);
  assert.match(await exec({}),/^v\d+\./);
  assert.match(await exec({mode:'default'}),/^v\d+\./);
  assert.equal(asked,2);
});

test('单次确认默认拒绝，忽略全部同意和永久授权快捷键',async()=>{
  const Dock = require('../src/repl-dock-ui');
  const ui=Object.create(Dock.prototype);
  ui._hidePanel=ui._renderNow=()=>{};
  const confirm=ui.confirm({outsideOnce:true,preview:'test'});
  for (const key of ['a','s']) ui._handleConfirmKey('',key,true);
  assert.ok(ui.confirmState);
  ui._handleConfirmKey('ENTER','',false);
  assert.equal(await confirm,'n');
  const next=ui.confirm({outsideOnce:true});
  ui._handleConfirmKey('LEFT','',false);
  ui._handleConfirmKey('ENTER','',false);
  assert.equal(await next,'y');
});

test('验收说明拒绝、零用例、超时、测试失败、旧版本和仅构建，并在复验后清除',async()=>{
  const a=checking();
  await run(a,'run_tests',{command:'npm test'},{confirm:()=>false});
  assert.match(report(a).warning,/用户拒绝.*未执行/);
  const b=checking();
  await run(b,'run_tests',{command:"node -e \"console.log('tests 0')\""});
  assert.match(report(b).warning,/没有用例通过/);
  progress.observe(b,'run_tests','',{}, {started:true,complete:false,timedOut:true});
  assert.match(report(b).warning,/超时.*进程状态/);
  await run(b,'run_tests',{command:'node -e "process.exit(7)"'});
  assert.match(report(b).warning,/退出码 7/);
  const c=checking(), s=c.taskState;
  ts.recordTestResult(s,{kind:'build',cmd:'npm run build',ok:true});
  assert.match(report(c).warning,/只记录到构建/);
  ts.recordTestResult(s,{cmd:'npm.cmd test',ok:true});
  assert.ok(report(c).ok);
  ts.recordEdit(s,'src/file.js');
  assert.match(report(c).warning,/上次通过后又修改了 file\.js.*重新测试/);
  ts.recordTestResult(s,{cmd:'npm.cmd test',ok:true});
  ts.recordTestResult(s,{kind:'build',cmd:'npm run build',ok:true});
  assert.ok(report(c).ok);
});

test('识别 Windows 脚本，复合命令不算通过，否定、条件和如实汇报失败不触发虚报',()=>{
  for (const cmd of ['npm.cmd test','npm.cmd run test:vscode','pnpm.cmd run test:unit']) assert.equal(ts.shellCheckKind(cmd),'test');
  assert.equal(ts.shellCheckKind('npm.cmd run build'),'build');
  assert.equal(ts.shellCheckKind('npm.cmd test || echo ok'),null);
  const a=checking();
  progress.observe(a,'run_shell','ok',{command:'npm.cmd test && npm run build'},{started:true,complete:true,code:0});
  assert.match(report(a).warning,/复合命令/);
  for (const text of ['无法确认测试通过','已运行测试，但失败','如果测试通过再发布','不代表已测试']) {
    assert.equal(report(a,text).unsupported,false,text);
  }
  assert.equal(report(a,'无法确认测试通过。现已测试。').unsupported,true);
});

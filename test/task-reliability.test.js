const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const dir = process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-recovery-'));
const Agent = require('../src/agent');
const progress = require('../src/task-progress');
const rel = require('../src/task-reliability');
const ts = require('../src/task-state');
const {executeToolBatch} = require('../src/provider-adapters');
const agent = (options={}) => new Agent({ rootDir:dir, model:'mock', apiKey:'mock', memory:null, agentsMd:null,
  sandbox:'soft', hooksEnabled:false, ...options });
const run = async (a,name,args,hooks={}) => (await executeToolBatch(a,[{name,args}],hooks,c=>c))[0].result;

test('从目录别名恢复时，未变化的文件保留测试证据，外部链接仍不可用', t => {
  const base = fs.mkdtempSync(path.join(dir, 'alias-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const actual = path.join(base, 'workspace');
  const alias = path.join(base, 'link');
  const other = path.join(base, 'outside');
  fs.mkdirSync(actual);
  fs.mkdirSync(other);
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(actual, alias, type);
  fs.symlinkSync(other, path.join(actual, 'out'), type);
  const task = path.join(actual, 'task.js');
  fs.writeFileSync(task, 'old');
  fs.writeFileSync(path.join(other, 'external.js'), 'outside');
  const a = agent({ rootDir: alias });
  a.taskState = ts.createTaskState('修复 task.js');
  ts.recordEdit(a.taskState, ['task.js']);
  ts.recordTestResult(a.taskState, { cmd: 'npm test', ok: true });
  const saved = { cwd: alias, progress: progress.snapshot(a) };
  assert.match(saved.progress.files['task.js'], /^[a-f0-9]{64}$/);
  const b = agent({ rootDir: alias });
  progress.restore(b, saved);
  assert.equal(ts.evaluateAcceptance(b.taskState).ok, true);
  fs.writeFileSync(task, 'new');
  assert.match(progress.restore(b, saved), /必须重新验证/);
  assert.equal(ts.evaluateAcceptance(b.taskState).ok, false);
  ts.recordEdit(a.taskState, ['out/external.js', '../outside/external.js']);
  const { files } = progress.snapshot(a);
  assert.equal(files['out/external.js'], 'unknown');
  assert.equal(files['../outside/external.js'], 'unknown');
});

test('退出后从磁盘恢复，不泄露参数、不能自动重放，核实后遵守原权限', async () => {
  const script = [
    "const fs = require('node:fs'),path=require('node:path');",
    "const rel=require('./src/task-reliability'), state=require('./src/task-state');",
    "const cwd = process.env.APICODE_HOME;",
    "const a = { rootDir:cwd, type:'openai', taskState:state.createTaskState('同步'), pendingReviews:[], sessionState:{unlockedTools:[]} };",
    "const op = rel.operation('mcp__demo__submit',{value:'private sample'});",
    "const progress=require('./src/task-progress').snapshot(a,{interrupted:true,operations:[op],inFlight:[op.name]});",
    "fs.writeFileSync(path.join(cwd,'saved.json'),JSON.stringify({cwd,progress}));",
    "fs.appendFileSync(path.join(cwd,'log.txt'),'one');process.exit(23);"
  ].join('\n');
  const p = spawnSync(process.execPath,['-e',script],{cwd:path.join(__dirname,'..'),windowsHide:true});
  assert.equal(p.status,23,String(p.stderr));
  const raw = fs.readFileSync(path.join(dir,'saved.json'),'utf8');
  assert.ok(!raw.includes('private sample'));
  let asked = 0;
  const a = agent();
  a.mcp = { call:async()=>{ fs.appendFileSync(path.join(dir,'log.txt'),'two'); return 'ok'; } };
  const saved = JSON.parse(raw);
  const call = value => run(a,'mcp__demo__submit',{value},{confirm:()=>{asked++;return true;}});
  assert.match(progress.restore(a,saved),/结果未知|状态未知/);
  assert.match(await call('private sample'),/尚未核实/);
  assert.equal(asked,0);
  rel.reconcile(a.taskState,1,'done');
  assert.match(await call('private sample'),/禁止重复/);
  assert.equal(fs.readFileSync(path.join(dir,'log.txt'),'utf8'),'one');
  assert.throws(()=>rel.reconcile(a.taskState,2,'retry'),/核实/);
  progress.restore(a,saved);
  rel.reconcile(a.taskState,1,'retry');
  assert.equal(await call('private sample'),'ok');
  assert.equal(asked,1);
});

test('异步工具超时不会耗尽步数或在恢复前再次调用，绝不记为成功', async () => {
  let calls = 0;
  const a = agent({toolTimeoutMs:30});
  a.taskState=ts.createTaskState('执行操作');
  a.mcp = {call:()=>{calls++;return new Promise(()=>{});}};
  rel.begin(a);
  const text = await run(a,'mcp__demo__apply',{}, {confirm:()=>true});
  assert.match(text,/超时/);
  assert.equal(a.taskState.failures[0].category,'超时');
  assert.equal(ts.evaluateAcceptance(a.taskState).ok,false);
  assert.match(await run(a,'mcp__demo__apply',{}),/未重新执行/);
  assert.equal(calls,1);
});

test('诊断首个断言，重复失败切换策略，版本变化解除拦截，交替卡死也能停止', () => {
  const a = agent();
  a.taskState=ts.createTaskState('运行测试');
  rel.begin(a);
  const failure='❌ 测试失败\nAssertionError: expected 4, actual 2';
  for (let i=0;i<3;i++) {
    const diagnosis = rel.observe(a,'run_tests',{},failure,false);
    assert.match(diagnosis,/断言/);
    if (i) assert.match(diagnosis,/切换策略/);
  }
  assert.match(rel.blocked(a,'run_tests',{}),/未重新执行/);
  ts.recordEdit(a.taskState,'fix.js');
  assert.equal(rel.blocked(a,'run_tests',{}),'');
  rel.begin(a);
  for(let i=0;i<6;i++) rel.observe(a,'read_file',{path:i%2?'x':'y'},'ok',false);
  assert.equal(a._recovery.stopped,true);
});

test('即使不限制步数，长时间重复相同查询也会停止，保留可恢复状态',async () => {
  const a = agent({maxSteps:Infinity});
  fs.writeFileSync(path.join(dir,'same.txt'),'unchanged');
  let calls = 0;
  a.client = {chat:{completions:{async *create(){
    if (++calls>9) throw new Error('死循环');
    const call = {id:String(calls),index:0,type:'function',function:{name:'read_file',arguments:'{"path":"same.txt"}'}};
    yield {choices:[{delta:{tool_calls:[call]},finish_reason:'tool_calls'}]};
  }}}};
  const res=await a.run('检查并修改 same.txt');
  assert.equal(res.stopped,true);
  assert.equal(res.verification.ok,false);
  assert.match(res.verification.reasons[0],/没有进展/);
  assert.equal(a.taskState.phase,'待恢复');
});

test('无变化的编辑不能返回已编辑或触发备份，批量操作跳过相同文件',async t=>{
  const fs=require('node:fs'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'apicode-noop-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'a.js'),'a');
  let backups=0;
  const ctx={mode:'auto',rootDir:dir,_diffs:[],checkpoints:{snapshotFile(){backups++;}}};
  const {executeTool}=require('../src/agent-tools');
  const edit={path:'a.js',old_string:'a',new_string:'a'};
  const same={path:'a.js',content:'a'};
  for (const [name,args] of [['edit_file',edit],['write_file',same],['batch_edit',{edits:[edit]}]]) {
    const result=await executeTool(name,args,ctx);
    assert.match(result,/^❌.*未改动/);
    assert.equal(require('../src/task-reliability').diagnose(name,result).category,'无改动');
  }
  assert.equal(backups,0);
  assert.equal(ctx._diffs.length,0);
  const result=await executeTool('batch_edit',{writes:[same,{path:'b.js',content:'b'}]},ctx);
  assert.match(result,/涉及 1 个文件/);
  assert.equal(backups,1);
  assert.deepEqual(ctx._diffs.map(d=>d.path),['b.js']);
});

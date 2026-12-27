const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const home = process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-evidence-'));
const Agent = require('../src/agent');
const progress = require('../src/task-progress');
const state = require('../src/task-state');
const evidence = require('../src/task-evidence');
const plan = require('../src/task-plan');
const make = (cfg={}) => new Agent({ rootDir:fs.mkdtempSync(path.join(home,'sample-')), type:'openai',
  model:'mock', apiKey:'mock', agentsMd:null, memory:null, hooksEnabled:false, ...cfg });

function fake(a, answer, t) {
  let requests = 0;
  if (a.type === 'anthropic') a.client = { messages: { create:async () => {
    requests++;
    return { content:[{type:'text',text:answer}],stop_reason:'end_turn' };
  } } };
  else if (a.protocol === 'responses') {
    const restore = global.fetch;
    t.after(() => { global.fetch = restore; });
    a.client = {};
    global.fetch = async () => {
      requests++;
      return { ok:true, text:async ()=>'data: '+JSON.stringify({type:'response.output_text.delta',delta:answer})+'\n\n' };
    };
  } else a.client = { chat: { completions: { async *create() {
    requests++;
    yield { choices:[{delta:{content:answer},finish_reason:'stop'}] };
  } } } };
  return () => requests;
}
for (const cfg of [{type:'openai'},{protocol:'responses'},{type:'anthropic'},{autoPlan:false}]) {
  test('零调用不能误报修复和通过测试 ' + JSON.stringify(cfg), async t => {
    const a = make(cfg);
    const count = fake(a,'已修复登录接口，所有测试已通过。',t);
    const goal = '修复登录接口的错误，然后运行测试。';
    let streamed='';
    const r = await a.run(goal,{ onText:s=>{streamed+=s;}, onToolStart(){assert.fail('不应调用工具');} });
    assert.doesNotMatch(streamed,/已修复|所有测试已通过/);
    assert.equal(count(),3);
    assert.equal(r.verification.ok,false);
    assert.deepEqual(r.verification.requirements.map(x => x.kind),['edit','test']);
    assert.match(r.content,/未通过验收/);
    assert.doesNotMatch(r.content,/所有测试已通过/);
    assert.equal(a.taskState.closed,false);
    if (cfg.autoPlan !== false) assert.equal(a.taskState.phase,'待恢复');
    assert.equal(a.lastUserText(),goal);
  });
}

test('咨询、只读计划、已检查无需修改允许结束，未测须明确列明', async t => {
  for (const goal of ['解释如何修复登录异常','请问怎么修改 a.js？','只分析，不要修改代码','How do I fix this?']) {
    const a = make();
    const count = fake(a,'建议先检查权限。',t);
    const r = await a.run(goal);
    assert.equal(r.verification,undefined);
    assert.equal(count(),1);
  }
  const s = state.createTaskState('修复登录');
  s.evidence = evidence.requirements(s.goal);
  evidence.observe(s,'read_file','已有登录模块',{path:'auth.js'});
  const ok = state.evaluateAcceptance(s,{answer:'检查完 auth.js，已有这个分支，无需修改。'});
  assert.ok(ok.ok);
  const a = make();
  const count = fake(a,'未运行测试，因为缺少运行环境。',t);
  const r = await a.run('运行测试');
  assert.equal(r.verification.ok,false);
  assert.equal(count(),1);
  assert.match(r.content,/缺少运行环境/);
});

test('逐项验证文件、未写进清单的要求、勾选无证据、构建和过期测试', () => {
  const s = state.createTaskState('修改 src/a.js 和 src/b.js，添加单测，并运行测试');
  s.evidence = evidence.requirements(s.goal);
  state.syncTodos(s,[{content:'已完成全部',status:'completed'}]);
  state.recordEdit(s,'src/a.js');
  state.recordTestResult(s,{ok:true,cmd:'npm run build',kind:'build'});
  const missing = state.evaluateAcceptance(s).reasons.join('\n');
  assert.match(missing,/src\/b\.js/);
  assert.match(missing,/单测/);
  assert.match(missing,/本次测试/);
  state.recordEdit(s,['src/b.js','test/a.test.js']);
  state.recordTestResult(s,{ok:true,cmd:'npm run build',kind:'build'});
  state.recordTestResult(s,{ok:true,cmd:'npm test'});
  assert.ok(state.evaluateAcceptance(s).ok);
  state.recordEdit(s,'src/c.js');
  assert.equal(state.evaluateAcceptance(s).ok,false);
  state.recordTestResult(s,{ok:true,cmd:'echo pass',evidence:false});
  assert.match(state.evaluateAcceptance(s).reasons.join(' '),/本次测试/);
});

test('多需求同一文件允许有依据的关联，空勾选与虚假文件不通过', () => {
  const s = state.createTaskState('添加运费规则；修改优惠逻辑');
  s.evidence = evidence.requirements(s.goal);
  state.recordEdit(s,'cart.js');
  state.recordTestResult(s,{ok:true,cmd:'npm test'});
  const bind = files => evidence.observe(s,'todo_write','ok',{todos:[1,2].map(requirement => ({requirement,files,status:'completed'}))});
  bind(['other.js']);
  assert.equal(state.evaluateAcceptance(s).ok,false);
  bind(['cart.js']);
  assert.ok(state.evaluateAcceptance(s).ok);
});

test('商城依赖按真实仓库定位，追加前端优先后拓扑重排，已完成数据层保持不变', () => {
  const a=make(),goal='开发商城，包含数据库、接口、前端页面，然后运行测试';
  for (const f of ['schema.sql','api/order.ts','web/cart.vue','test/cart.test.ts','node_modules/example.js']) {
    fs.mkdirSync(path.dirname(path.join(a.rootDir,f)),{recursive:true});
    fs.writeFileSync(path.join(a.rootDir,f),'');
  }
  const s = a.taskState = state.createTaskState(goal);
  progress.start(a,goal,{});
  const order = () => s.plan.nodes.map(n=>n.id);
  assert.deepEqual(order(),['inspect','data','api','ui','layout','tests','review']);
  for (const f of ['schema.sql','api/order.ts','web/cart.vue','test/cart.test.ts']) assert.ok(a._planNote.includes(f));
  assert.ok(!a._planNote.includes('node_modules'));
  state.recordEdit(s,'schema.sql');
  progress.observe(a,'edit_file','ok',{});
  const data = structuredClone(s.plan.nodes.find(n=>n.id==='data'));
  assert.equal(data.status,'done');
  progress.steer(a,{takeSteering:()=>['先做前端，使用模拟数据，再联调']});
  assert.ok(order().indexOf('ui') < order().indexOf('api'));
  assert.ok(order().includes('connect'));
  assert.deepEqual(s.plan.nodes.find(n=>n.id==='data'),data);
  for(const n of s.plan.nodes) for(const dep of n.after) assert.ok(order().indexOf(dep)<order().indexOf(n.id));
  assert.ok(progress.requestMessages(a).at(-1).content.includes('先按接口约定'));
  assert.throws(()=>plan.ordered([{id:'a',after:['b']},{id:'b',after:['a']}]),/循环/);
});

test('数据库、接口与前端分别取证，测试文件或勾选不能替代实现，取消某层时同步验收',()=>{
  const a=make(), goal='开发商城，包含数据库、接口和前端，并运行测试';
  const s=a.taskState=state.createTaskState(goal);
  progress.start(a,goal,{});
  state.recordEdit(s,['web/cart.vue','test/api.test.js']);
  state.recordTestResult(s,{ok:true,cmd:'npm test'});
  evidence.observe(s,'todo_write','ok',{todos:[1,2,3].map(requirement=>({requirement,status:'completed',files:['web/cart.vue']}))});
  const partial=state.evaluateAcceptance(s);
  assert.equal(partial.ok,false);
  assert.deepEqual(partial.requirements.map(r=>r.ok),[false,false,true,true]);
  state.recordEdit(s,'api/cart.js');
  progress.steer(a,{takeSteering:()=>['不用改数据库，保留原数据库']});
  state.recordTestResult(s,{ok:true,cmd:'npm test'});
  assert.equal(state.evaluateAcceptance(s).ok,true);
});
test('明确要求两个测试命令时，不能拿一次测试抵两项',()=>{
  const s=state.createTaskState('运行 npm test 和 pytest');
  s.evidence=evidence.requirements(s.goal);
  state.recordTestResult(s,{cmd:'npm.cmd run test',ok:true});
  assert.match(state.evaluateAcceptance(s).reasons.join(' '),/pytest/);
  state.recordTestResult(s,{cmd:'python -m pytest -q',ok:true});
  assert.ok(state.evaluateAcceptance(s).ok);
});

test('构建与测试标题、将来执行的隐藏用例不会被读成已测试，明确的通过声明仍需证据',()=>{
  const s=state.createTaskState('修复 index.js');
  s.evidence=evidence.requirements(s.goal);
  state.recordEdit(s,'index.js');
  state.recordTestResult(s,{ok:true,kind:'build',cmd:'syntax-check'});
  const verify=answer=>state.evaluateAcceptance(s,{answer,maxNudges:0});
  for (const text of ['构建与测试结果：语法检查通过，隐藏用例在提交后执行。','未运行测试，仅确认语法检查通过。','如果全部测试通过再发布。']) {
    assert.equal(verify(text).ok,true,text);
  }
  for (const text of ['所有测试已通过','测试结果：全部通过','已测试','已运行单元测试','测试（npm test）已全部通过','All tests passed']) {
    assert.equal(verify(text).unsupported,true,text);
  }
});

test('流式执行按句核对，拆成多个分片的无依据结论也不会先输出',()=>{
  const s=state.createTaskState('修复登录异常并运行测试');
  s.evidence=evidence.requirements(s.goal);
  const seen=[];
  const stream=evidence.guardText({taskState:s,acceptanceGate:true},{onText:text=>seen.push(text)});
  stream.hooks.onText('正在定位。已');
  stream.hooks.onText('修复登录。测');
  stream.hooks.onText('试全');
  stream.hooks.onText('部通过');
  stream.hooks.onToolStart({name:'read_file'});
  assert.equal(seen.join(''),'正在定位。');
  state.recordEdit(s,'login.js');
  state.recordTestResult(s,{ok:true,cmd:'npm test'});
  stream.hooks.onText('已修复登录。');
  stream.hooks.onText('测试全部通过');
  stream.flush();
  assert.equal(seen.join(''),'正在定位。已修复登录。测试全部通过');
});

test('咨询评价只答一次，不把引用旧版记录或讨论验收提示判成当前任务',async t=>{
  for (const cfg of [{},{protocol:'responses'},{type:'anthropic'}]) {
    const a=make(cfg), notices=[];
    const answer='我已经看过目录。文档说已修复重复项，旧版测试通过。没有跑任何测试。';
    const count=fake(a,answer,t);
    const result=await a.run('你觉得这个 agent 怎么样',{onNotice:n=>notices.push(n)});
    assert.equal(count(),1);
    assert.equal(result.content,answer);
    assert.equal(result.verification,undefined);
    assert.equal(a.messages.some(m=>String(m.content).startsWith('【验收闸门】')),false);
    assert.doesNotMatch(notices.join(''),/核对任务|未通过验收/);
  }
});

test('咨询附带操作要求仍须验证，解释或否定声明不会触发二次验收',()=>{
  const goal='你觉得这个 agent 怎么样，顺便修复 a.js 并运行测试';
  const s=state.createTaskState(goal);
  s.evidence=evidence.requirements(goal);
  assert.deepEqual(s.evidence.items.map(i=>i.kind),['edit','test']);
  const verify=answer=>state.evaluateAcceptance(s,{answer,maxNudges:0});
  assert.ok(verify('已修复 a.js，测试通过。').unsupported);
  assert.equal(verify('“声称已测试”核对：没有声称已改动，无法确认测试通过。').unsupported,false);
  assert.equal(verify('没有说已修改。测试通过。').unsupported,true);
});

test('上一轮未完成时，插入咨询只答一次，继续时仍会检查原任务',async t=>{
  const a=make();
  fake(a,'未运行测试，缺少环境。',t);
  await a.run('修复 a.js 并运行测试');
  const previous=a.taskState;
  assert.equal(previous.closed,false);
  const answer='我觉得架构合理。文档里写着已修复，实际结果未知。';
  const count=fake(a,answer,t);
  let stream='';
  const result=await a.run('你觉得这个 agent 怎么样',{onText:s=>{stream+=s;}});
  assert.equal(count(),1);
  assert.equal(stream,answer);
  assert.equal(result.content,answer);
  assert.equal(a.taskState,previous);
  assert.equal(previous.closed,false);
  fake(a,'已修复，测试通过。',t);
  const resumed=await a.run('继续');
  assert.equal(resumed.verification.ok,false);
  assert.match(resumed.content,/未通过验收/);
});

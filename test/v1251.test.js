const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-1251-'));
process.env.APICODE_HOME = home;
const Agent = require('../src/agent');
const ts = require('../src/task-state');
const { executeToolBatch } = require('../src/provider-adapters');

function agent(extra = {}) {
  return new Agent({ type: 'openai', model: 'qwen-max', apiKey: 'test', rootDir: home,
    agentsMd: null, memory: null, hooksEnabled: false, sandbox: 'soft', ...extra });
}
function chat(a, chunks) {
  const models = [];
  a.client = { chat: { completions: { async *create(opts) {
    models.push(opts.model);
    const delta = chunks.shift() || { content: 'done' };
    yield { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
  } } } };
  return models;
}

const progress = require('../src/task-progress');
const { TurnInbox } = require('../src/turn-inbox');
const sessions = require('../src/sessions');
const { scan } = require('../src/layout-review');
const tool = (name,args) => ({ tool_calls: [{ id: 'call_' + name, index: 0,
  type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

test('automatic plan tracks user requirements, tools, failures and todo changes', () => {
  const a = agent();
  const goal = '修复登录页面；然后优化移动端样式';
  a.taskState = ts.createTaskState(goal);
  progress.start(a,goal,{ askUser() {} });
  assert.equal(a.taskState.plan.requirements.length,2);
  assert.ok(['repo_map','browser_review','ask_user'].every(name => a._toolAllowed(name)));
  progress.observe(a,'run_tests','❌ fail',{});
  assert.match(progress.describe(a.taskState), /纠错[\s\S]*重跑/);
  ts.syncTodos(a.taskState,[{ status:'in_progress',content:'改按钮' }]);
  progress.observe(a,'todo_write','ok',{});
  assert.match(a.taskState.phase,/改按钮/);
  assert.match(ts.formatStateBlock(a.taskState,'zh'),/执行计划/);
  const off = agent({ autoPlan:false });
  off.taskState = ts.createTaskState(goal);
  progress.start(off,goal,{});
  assert.ok(!off.taskState.plan);
  assert.equal(progress.makePlan('你好'),null);
});

test('steer supersedes an unexecuted tool call and stays on the same model', async () => {
  const a = agent(), inbox = new TurnInbox();
  const models = chat(a,[tool('write_file',{ path:'stale.txt',content:'oops' }),{content:'revised'}]);
  let checkpoints = 0, started = 0;
  const result = await a.run('实现登录', {
    takeSteering: () => inbox.take(), onToolStart: () => started++,
    checkpoint: () => { if (++checkpoints === 1) inbox.submit('/steer 只读',true); }
  });
  assert.equal(started,0);
  assert.equal(checkpoints,2);
  assert.deepEqual(models,[a.model,a.model]);
  assert.equal(result.content,'revised');
  assert.ok(a.messages.some(m => m.role === 'user' && /追加要求.*\n只读/.test(m.content)));
  assert.match(progress.describe(a.taskState),/用户追加 只读/);
});

test('recovery reads disk checkpoints, validates project/protocol and invalidates prior tests', () => {
  const a = agent(), f = path.join(home,'task.js');
  fs.writeFileSync(f,'old');
  a.taskState = ts.createTaskState('修复登录');
  progress.start(a,a.taskState.goal,{});
  ts.recordEdit(a.taskState,['task.js']);
  ts.recordTestResult(a.taskState,{cmd:'npm test',ok:true});
  const id = sessions.newSessionId(Date.now());
  const session = { id, cwd:home, messages:[{role:'user',content:'fix'}],
    progress:progress.snapshot(a,{ interrupted:true, inFlight:['run_shell'], steering:['留住接口'],queue:['later'] }) };
  assert.ok(sessions.saveSession(session,{checkpoint:true}));
  const saved = sessions.findSession(id);
  assert.ok(sessions.listSessions(10).some(x=>x.id === id && x.interrupted));
  assert.deepEqual(saved.progress.queue,['later']);
  const b = agent();
  progress.restore(b,saved);
  assert.equal(ts.evaluateAcceptance(b.taskState).ok,false);
  assert.match(ts.evaluateAcceptance(b.taskState).reasons.join(' '),/resolve/);
  require('../src/task-reliability').reconcile(b.taskState,1,'done');
  assert.equal(ts.evaluateAcceptance(b.taskState).ok,true);
  fs.writeFileSync(f,'new');
  const text = progress.restore(b,saved);
  assert.match(text,/必须重新验证[\s\S]*run_shell[\s\S]*留住接口/);
  assert.equal(ts.evaluateAcceptance(b.taskState).ok,false);
  assert.throws(()=>progress.restore(b,{...saved,cwd:path.dirname(home)}));
  assert.throws(()=>progress.restore(agent({protocol:'responses'}),saved));
});

test('map discovers importers, cycles, test impact, symbol matches and dynamic route candidates', () => {
  const dir = fs.mkdtempSync(path.join(home,'map-'));
  fs.writeFileSync(path.join(dir,'login.js'),"const app = require('./app');\nfunction authenticate() {}");
  fs.writeFileSync(path.join(dir,'app.js'),"const auth = require('./login');\nrouter.get('/users/:uid', auth);");
  fs.writeFileSync(path.join(dir,'app.test.js'),"const app = require('./app');");
  fs.writeFileSync(path.join(dir,'ui.js'),"fetch(`/users/${id}`)");
  const repo = require('../src/repo-map'), arch = require('../src/architecture');
  const map = repo.buildRepoMap(dir,{cache:false});
  const graph = arch.buildGraph(map);
  assert.deepEqual(arch.trace(graph,'login.js'),{dependencies:['app.js'],callers:['app.js'],tests:['app.test.js']});
  assert.match(arch.describe(map,'authenticate'),/authenticate:2/);
  assert.match(arch.describe(map,''),/GET \/users\/:id .*ui.js:1 .*app.js:2/);
  const hit = repo.searchCode(dir,'登录',{map}).results[0];
  assert.equal(hit.file,'login.js');
  assert.deepEqual(hit.impact.tests,['app.test.js']);
});

test('queue stays FIFO and separate from steering and pending answers', async () => {
  const box = new TurnInbox();
  box.submit('later',true);
  box.submit('/queue /clear',true);
  box.submit('/steer keep names',true);
  assert.deepEqual(box.take(),['keep names']);
  box.paused = true;
  assert.equal(box.submit('/queue run',false).next,'later');
  assert.equal(box.paused,false);
  const signal = new AbortController();
  const answer = box.ask({question:'which',options:['A','B']},signal.signal,()=>{});
  assert.match(box.submit('4',true).notice,/编号/);
  box.submit('2',true);
  assert.equal(await answer,'B');
  assert.deepEqual(box.queue,['/clear']);
  box.submit('/queue clear',true);
  assert.deepEqual(box.queue,[]);
  const next = box.ask({question:'what'},signal.signal,()=>{});
  signal.abort();
  assert.equal(await next,null);
  assert.equal(box.pending,null);
});

test('busy dock handles actual key events and slash commands are discoverable', () => {
  const Dock = require('../src/repl-dock-ui');
  const { DOCK_SLASH_COMMANDS } = require('../src/cli/commands');
  for (const cmd of ['/progress','/queue','/steer','/history','/map'])
    assert.ok(DOCK_SLASH_COMMANDS.some(x=>x.cmd === cmd));
  const got = [];
  const ui = new Dock({}, {term:{width:100,height:30},out:{write(){}},animate:false,intro:false,
    allowBusyInput:()=>true,onSubmit:t=>got.push(t)});
  ui.setBusy(true);
  ui._handleKey('x',null,{codepoint:120,isCharacter:true});
  ui._handleKey('ENTER',null,{});
  assert.deepEqual(got,['x']);
});

test('interactive questions preempt other calls, without granting permission', async () => {
  const a = agent({toolProfile:'full'});
  let requests = 0;
  const results = await executeToolBatch(a,[{name:'write_file',args:{path:'no.txt',content:'bad'}},
    {name:'ask_user',args:{question:'颜色?',options:['蓝','绿']}}],
    {confirm:()=>{ requests++; return true; },askUser:req=>req.options[0]},x=>x);
  assert.equal(requests,0);
  assert.match(results[0].result,/未执行/);
  assert.match(results[1].result,/用户回答：蓝/);
  const [single] = await executeToolBatch(a,[{name:'ask_user',args:{question:'which?'}}],{},x=>x);
  assert.match(single.result,/无交互输入/);
});

function browser() {
  return {
    widths:[], overflow:230, reset:0, captures:0,
    async goto() { return {ok:true}; },
    async send(name,args) {
      if (name === 'Emulation.setDeviceMetricsOverride') this.widths.push(args.width);
      if (name === 'Emulation.clearDeviceMetricsOverride') this.reset++;
      if (name === 'Page.captureScreenshot') { this.captures++; return {data:'anBlZw=='}; }
    },
    async eval(expr) {
      if (expr === 'location.href') return 'http://localhost/';
      if (expr.includes('textLen')) return {elements:2,htmlLen:20};
      const width = this.widths.at(-1);
      return { width, overflow:width === 390 ? this.overflow : 0, clipped:['div.box'], small:[], missing:[] };
    }
  };
}

test('automatic layout feedback is text only, clears after fix, restores viewport on errors',async () => {
  const b = browser(), a = agent({frontendBrowser:b,frontendUrl:'http://localhost/',affectedTests:false});
  a.taskState = ts.createTaskState('实现前端');
  const change = [{path:'index.html'}];
  a._noteEditedFiles(['index.html']);
  assert.match(await a._postEditChecks(change),/230px.*div.box/);
  assert.equal(ts.evaluateAcceptance(a.taskState).ok,false);
  b.overflow = 0;
  a._noteEditedFiles(['index.html']);
  assert.match(await a._postEditChecks(change),/前端检查】✅/);
  assert.equal(ts.evaluateAcceptance(a.taskState).ok,true);
  assert.deepEqual(b.widths,[390,768,1440,390,768,1440]);
  assert.equal(b.captures,0);
  b.eval = async()=>{ throw new Error('closed'); };
  await assert.rejects(scan(b),/closed/);
  assert.equal(b.reset,3);
});

test('browser_review sends requested screenshots through the model conversation',async () => {
  const b = browser();
  b.overflow = 0;
  const a = agent({frontendBrowser:b});
  chat(a,[tool('browser_review',{images:true}),{content:'各视口正常，无需修改。'}]);
  let preview;
  await a.run('优化页面',{confirm:req=>{ preview=req.preview; return true; }});
  assert.match(preview,/截图/);
  const images = a.messages.flatMap(m=>Array.isArray(m.content) ? m.content : []).filter(x=>x.type === 'image_url');
  assert.equal(images.length,3);
  assert.match(images[0].image_url.url,/^data:image\/jpeg;base64,/);
});

test('generated plan reaches the request while retry retains the original prompt',async () => {
  const a = agent();
  const goal = '优化页面';
  let prompt;
  a.client = { chat: { completions: { async *create(opts) {
    prompt ??= opts.messages.at(-1).content;
    yield {choices:[{delta:{content:'ok'},finish_reason:'stop'}]};
  } } } };
  const unverified = await a.run(goal);
  assert.equal(unverified.verification.ok,false);
  assert.match(prompt,/执行计划/);
  assert.equal(a.lastUserText(),goal);
});

test('history labels distinguish failed checks, interruptions, completed work and old conversations', () => {
  const state = ts.createTaskState('fix');
  assert.equal(sessions.historyStatus(null),'历史对话');
  assert.equal(sessions.historyStatus({state,interrupted:true}),'已中断');
  ts.recordTestResult(state,{cmd:'npm test',ok:false});
  assert.equal(sessions.historyStatus({state,interrupted:true}),'验证失败');
  ts.recordTestResult(state,{cmd:'npm test',ok:true});
  state.plan = {phase:'完成'};
  assert.equal(sessions.historyStatus({state}),'已完成');
});

test('history resumes a stopped turn and leaves queued messages paused',async t => {
  const key = require.resolve('../src/repl-dock-ui');
  const original = require(key);
  const dock = require.resolve('../src/cli/dock');
  const cached = require.cache[dock];
  let ui;
  const picks = [], output = [], menus = [];
  require.cache[key].exports = class {
    constructor(_config,opts){ ui=opts; }
    setUiStyle(){} init(){} printStats(){} showInfo(){} setBusy(){} setBusyLabel(){}
    print(s){ output.push(s); } endStream(){} showError(s){ throw Error(s); } drawInputLine(){} startTool(){}
    async pick(items){
      menus.push(items);
      const id = picks.shift();
      return items.find(it=>it.id === id);
    }
  };
  delete require.cache[dock];
  t.after(()=>{
    require.cache[key].exports = original;
    if (cached) require.cache[dock] = cached;
    else delete require.cache[dock];
  });
  const calls = [];
  const a = agent({rootDir:process.cwd()});
  const engine = {
    agent:a, getMessages:()=>a.messages, getSessionStats:()=>({}),
    loadMessages:list=>{ a.messages=list.slice(); return true; },
    async sendMessage(text,hooks) {
      calls.push(text);
      a.messages.push({role:'user',content:text});
      if (!a.taskState) a.taskState = ts.createTaskState(text);
      hooks.checkpoint();
      if (calls.length === 1) {
        hooks.onToolStart({name:'run_tests',args:{}});
        hooks.onOperationStart(require('../src/task-reliability').operation('run_tests',{}));
        await ui.onSubmit('second');
        await ui.onSubmit('/queue /clear');
        ui.onAbort();
        return {content:'stopped',verification:{ok:false}};
      }
      return {content:'ok'};
    }
  };
  const config = {model:a.model,autoUpdate:false,skills:[],mode:'default'};
  await require(dock).startDockREPL(config,engine);
  await ui.onSubmit('first');
  assert.deepEqual(calls,['first']);
  await require(dock).startDockREPL(config,engine);
  const id = sessions.listSessions(20).find(s=>s.cwd === process.cwd() && s.interrupted).id;
  a.messages = [{role:'user',content:'other'}];
  picks.push(id,'inspect');
  await ui.onSubmit('/history');
  assert.match(menus[0].find(item=>item.id === id).label,/待核实/);
  assert.deepEqual(menus[1].map(item=>item.id),['continue','restore','inspect']);
  assert.match(output.join('\n'),/结果未知[\s\S]*run_tests #[0-9a-f]{8}/);
  assert.equal(a.messages[0].content,'other');
  picks.push('restore');
  await ui.onSubmit('/history '+id);
  assert.equal(a.messages.at(-1).content,'first');
  assert.equal(calls.length,1);
  await ui.onSubmit('/history '+id); // cancel
  assert.equal(calls.length,1);
  picks.push('continue');
  await ui.onSubmit('/history '+id);
  assert.equal(calls.length,2);
  assert.match(calls[1],/结果未知[\s\S]*run_tests #[0-9a-f]{8}/);
  await ui.onSubmit('/queue run');
  assert.deepEqual(calls.slice(2),['second','/clear']);
});

test('Anthropic tool results include visual blocks only on explicit request',async () => {
  const b = browser();
  b.overflow = 0;
  const a = agent({type:'anthropic',model:'claude',frontendBrowser:b});
  const requests = [];
  a.client = {messages:{create:async opts=>{
    requests.push(structuredClone(opts.messages));
    return requests.length === 1 ?
      {content:[{type:'tool_use',name:'browser_review',id:'shot',input:{images:true}}],stop_reason:'tool_use'} :
      {content:[{type:'text',text:'三视口均符合要求，无需修改。'}],stop_reason:'end_turn'};
  }}};
  await a.run('优化布局',{confirm:()=>true});
  const result = requests[1].at(-1).content[0];
  assert.equal(result.tool_use_id,'shot');
  assert.equal(result.content.filter(v=>v.type === 'image').length,3);
});

test('Responses API receives a separate image turn after browser_review',async t => {
  const b = browser();
  b.overflow = 0;
  const a = agent({protocol:'responses',frontendBrowser:b});
  a.client = {};
  const requests = [], orig = global.fetch;
  t.after(()=>{global.fetch = orig;});
  global.fetch = async (_url,opts)=>{
    requests.push(JSON.parse(opts.body));
    const event = requests.length === 1 ? {type:'response.output_item.done',
      item:{type:'function_call',call_id:'shot',id:'shot',name:'browser_review',arguments:'{"images":true}'}} :
      {type:'response.output_text.delta',delta:'检查后布局已满足要求，无需修改。'};
    return {ok:true,text:async()=> 'data: '+JSON.stringify(event)+'\n\n'};
  };
  await a.run('优化布局',{confirm:()=>true});
  assert.equal(requests.length,2);
  const parts = requests[1].input.at(-1).content;
  assert.equal(parts.filter(p=>p.type === 'input_image').length,3);
});

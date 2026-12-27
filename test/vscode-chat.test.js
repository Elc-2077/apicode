'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout:pause } = require('node:timers/promises');
const { ChatSession, archive } = require('../extensions/vscode/chat-session');
const manifest = require('../extensions/vscode/package.json');
const cli = path.resolve(__dirname,'../bin/cli.js');

async function wait(until, message='等待侧栏事件超时') {
  const start = Date.now();
  while (!until()) {
    if (Date.now()-start>15000) throw Error(message);
    await pause(15);
  }
}

async function session(t, options={}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-chat-'));
  const project = path.join(base,'project'), home=path.join(base,'home');
  fs.mkdirSync(project);fs.mkdirSync(home);
  const old = {...process.env};
  process.env.APICODE_HOME=home;
  process.env.NO_PROXY='localhost,127.0.0.1';
  for(const k of ['APICODE_API','APICODE_MODEL']) delete process.env[k];
  const calls=[], history=[];
  const server=http.createServer(async(req,res)=>{
    if (req.method==='GET') {
      res.setHeader('Content-Type','application/json');
      const names=options.models ? await options.models() : ['first','second'];
      return res.end(JSON.stringify({data:names.map(id=>({id}))}));
    }
    let data='';
    for await (const chunk of req) data+=chunk;
    const body=JSON.parse(data);
    calls.push(body);
    const user=body.messages.filter(m=>m.role==='user').at(-1)?.content;
    const latest=body.messages.at(-1);
    if (user==='error') {
      res.writeHead(401,{'Content-Type':'application/json'});
      return res.end(JSON.stringify({error:{message:'PRIVATE_MARKER_1234'}}));
    }
    if (user==='hold') return;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
      id:'test',model:'first',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    const tools={
      write:['write_file',{path:'made.txt',content:'sample'}],
      edit:['edit_file',{path:'made.txt',old_string:'sample',new_string:'edited'}],
      line:['edit_file',{path:'made.txt',start_line:1,new_string:'by-line'}],
      read:['read_file',{path:'made.txt'}],
      ask:['ask_user',{question:'继续吗？', options:['好','暂缓']}],
      outside:['list_dir',{path:'..'}],
      list:['list_dir',{path:'.'}],
      shell:['run_shell',{command:'echo TEST_OK'}]
    };
    if (Object.hasOwn(tools,user) && latest.role!=='tool') {
      const [name,args]=tools[user];
      emit({role:'assistant',tool_calls:[{id:'call-1',index:0,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
    } else {
      emit({role:'assistant',content:'回复'});
      await pause(60);
      emit({content:'成功。'},'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({
    apis:[{name:'mock',type:'openai',apiKey:'PRIVATE_MARKER_1234',model:'first',
      baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}],
    mode:'auto',reasoningEffort:options.cliEffort,allowOutsideProject:true,permissions:{allow:['*']},acceptanceGate:false,
    lastApi:'mock',lastModel:'first',autoMemory:true, retry:{retries:0}
  }));
  let sawPartial=false, s;
  s = new ChatSession({
    root:options.empty?'':project,empty:base,setting:()=>cli,dirty:()=>!!options.dirty,
    settings:options.settings,saveSettings:options.saveSettings,
    change(){if (s?.active?.answer==='回复')sawPartial=true;},
    store(record){if (record)history.push(record);}
  });
  t.after(async()=>{
    const exited=s.worker?.pid && s.worker.exitCode===null ? once(s.worker,'exit') : Promise.resolve();
    s.dispose();
    server.closeAllConnections();
    server.close();
    for (const name of ['APICODE_HOME','APICODE_API','APICODE_MODEL','NO_PROXY']) {
      if (old[name] == null) delete process.env[name];else process.env[name]=old[name];
    }
    await exited;
    fs.rmSync(base,{recursive:true,force:true,maxRetries:8,retryDelay:100});
  });
  await wait(()=>s.ready || s.setup);
  assert.equal(s.ready,true,s.setup);
  const done=async()=>{await wait(()=>!s.active);return s.turns.at(-1);};
  const run=async text=>{ assert.equal(s.send(text),true);return done(); };
  return {s,project,calls,history,done,run,partial:()=>sawPartial};
}
test('Apicode 视图、快捷键、Webview 与无品牌图标的 VSIX 配置一致',()=>{
  assert.equal(manifest.icon,undefined);
  assert.equal(manifest.contributes.views.apicode[0].type,'webview');
  assert.equal(manifest.contributes.views.apicode[0].id,'apicode.chat');
  assert(manifest.contributes.commands.some(c=>c.command==='apicode.openChat'));
  assert(manifest.contributes.keybindings.some(k=>k.command==='apicode.openChat'));
  const root=path.resolve(__dirname,'../extensions/vscode');
  const html=fs.readFileSync(path.join(root,'media/chat.html'),'utf8');
  assert.match(html,/default-src 'none'/);
  assert.doesNotMatch(html,/unsafe-inline|unsafe-eval/);
  const js=fs.readFileSync(path.join(root,'media/chat.js'),'utf8');
  assert.doesNotMatch(js,/innerHTML|eval\(|document\.write/);
});

test('侧栏流式回复、模型切换、多轮上下文和历史隔离',async t=>{
  const {s,run,history,calls,partial}=await session(t);
  assert.deepEqual(await s.listModels('mock'),['first','second']);
  s.attach({key:'x',label:'src/a.js:2',language:'js',content:'const secretSelection = 42;'});
  s.attach({key:'x',label:'src/a.js:2',language:'js',content:'const secretSelection = 43;'});
  assert.equal(s.attachments.length,1);
  assert.throws(()=>s.attach({key:'big',content:'x'.repeat(48000)}));
  const initial=s.state();
  assert.doesNotMatch(JSON.stringify(initial),/secretSelection|PRIVATE_MARKER/);
  assert.equal((await run('问题一')).answer,'回复成功。');
  assert(partial());
  assert.equal(s.attachments.length,0);
  assert.match(JSON.stringify(calls[0]),/secretSelection = 43/);
  assert.doesNotMatch(JSON.stringify(history),/secretSelection|PRIVATE_MARKER/);
  await run('问题二');
  assert.match(JSON.stringify(calls[1].messages),/问题一/);
  assert.equal(calls[1].messages.at(-1).content,'问题二');
  s.select('mock','second');
  await wait(()=>s.ready);
  await run('问题三');
  assert.equal(calls.at(-1).model,'second');
  assert.match(JSON.stringify(calls.at(-1).messages),/问题二/);
  const record=archive(s);
  s.reset(s.root); await wait(()=>s.ready);
  assert.equal(s.turns.length,0);
  await run('新问题');
  assert.doesNotMatch(JSON.stringify(calls.at(-1).messages),/问题一/);
  s.reset(s.root,record);await wait(()=>s.ready);
  assert.equal(s.mode,'read');
  assert.notEqual(s.id,record.id);
  assert.equal(archive(s).id,record.id);
  await run('接着说');
  assert.match(JSON.stringify(calls.at(-1).messages),/问题三/);
  assert.doesNotMatch(JSON.stringify(calls.at(-1).messages),/secretSelection|新问题/);
});

test('即使 CLI 设了自动允许，写入和运行命令仍须按本轮确认；支持追问',async t=>{
  const {s,done,project,calls,run}=await session(t);
  const file=path.join(project,'made.txt');
  s.send('write');
  await wait(()=>s.prompt);
  assert.equal(s.prompt.kind,'confirm');assert.match(s.prompt.preview,/made\.txt/);
  assert.deepEqual(s.prompt.change,{before:'',after:'sample'});
  assert.equal(s.state().prompt.change,true);
  assert.equal(s.state().prompt.target,undefined);
  const previous=s.prompt.qid;
  assert.equal(s.send('ignored'),false);
  assert.equal(fs.existsSync(file),false);
  s.answer(previous,false);await done();
  assert.equal(fs.existsSync(file),false);
  assert.match(s.turns.at(-1).tools[0].output,/用户拒绝/);
  s.send('write');await wait(()=>s.prompt);
  s.answer(previous,true);assert.ok(s.prompt);
  s.answer(s.prompt.qid,true);await done();
  assert.equal(fs.readFileSync(file,'utf8'),'sample');
  assert.deepEqual(s.turns.at(-1).tools[0].files,['made.txt']);
  const read=await run('read');
  assert.match(read.tools[0].output,/sample/);
  s.send('shell');await wait(()=>s.prompt);
  assert.match(s.prompt.preview,/echo TEST_OK/);
  s.answer(s.prompt.qid,false);await done();
  assert.match(s.turns.at(-1).tools[0].output,/用户拒绝/);
  s.send('ask');await wait(()=>s.prompt);
  assert.equal(s.prompt.kind,'question');s.answer(s.prompt.qid,'暂缓');await done();
  assert.match(calls.at(-1).messages.at(-1).content,/用户回答：暂缓/);
  assert.doesNotMatch(JSON.stringify(archive(s)),/echo TEST_OK|用户回答/);
});

test('确认卡片与 CLI 按行和按文本修改结果一致，文件变化后旧确认作废',async t=>{
  const {s,project,done,run}=await session(t);
  const file=path.join(project,'made.txt');
  const before='sample\r\nsecond\r\n';
  fs.writeFileSync(file,before);
  await run('read');
  s.send('line');await wait(()=>s.prompt);
  assert.deepEqual(s.prompt.change,{before,after:'by-line\r\nsecond\r\n'});
  assert.doesNotMatch(JSON.stringify(s.state().prompt),/second/);
  s.answer(s.prompt.qid,false);await done();
  s.send('edit');await wait(()=>s.prompt);
  assert.deepEqual(s.prompt.change,{before,after:'edited\r\nsecond\r\n'});
  const expected=s.prompt.change.after;
  s.answer(s.prompt.qid,true);await done();
  assert.equal(fs.readFileSync(file,'utf8'),expected);
  s.send('write');await wait(()=>s.prompt);
  fs.writeFileSync(file,'a different draft');
  s.answer(s.prompt.qid,true);
  const stopped=await done();
  assert.match(stopped.notes.join(' '),/发生了变化/);
  assert.equal(fs.readFileSync(file,'utf8'),'a different draft');
});

test('只读模式、工作区外路径、未保存文件保护和取消后恢复',async t=>{
  const {s,project,done,run,calls}=await session(t,{dirty:true});
  s.mode='read';
  const result=await run('write');
  assert.equal(result.tools[0].status,'error');
  assert(!calls[0].tools.some(t=>t.function.name==='write_file'));
  s.mode='agent';
  assert.equal((await run('outside')).tools[0].status,'error');
  assert.equal((await run('list')).tools[0].status,'done');
  s.send('write');await wait(()=>s.prompt);
  s.answer(s.prompt.qid,true);
  const blocked=await done();
  assert.match(blocked.notes.join(' '),/未保存/);
  assert(!fs.existsSync(path.join(project,'made.txt')));
  s.send('write');await wait(()=>s.prompt);
  const stale=s.prompt.qid;
  s.stop();s.answer(stale,true);await wait(()=>s.ready);
  assert(!fs.existsSync(path.join(project,'made.txt')));
  assert.equal(s.turns.at(-1).status,'stopped');
  s.send('hold');await wait(()=>calls.at(-1).messages.at(-1).content==='hold');
  s.stop();await wait(()=>s.ready);
  assert.equal((await run('继续')).answer,'回复成功。');
  assert.doesNotMatch(JSON.stringify(calls.at(-1).messages),/"hold"/);
});

test('无工作区时不提供文件和执行工具，服务错误不暴露密钥或原始响应',async t=>{
  const {s,run,calls}=await session(t,{empty:true});
  assert.equal(s.state().mode,'read');
  await run('read');
  assert(!calls[0].tools.some(t=>['read_file','run_shell','write_file'].includes(t.function.name)));
  const turn=await run('error');
  assert.equal(turn.status,'error');
  assert.doesNotMatch(JSON.stringify(s.state()),/PRIVATE_MARKER/);
  await wait(()=>s.ready);
  assert.equal((await run('重试')).status,'done');
});

test('侧栏与 CLI 共用命令、模型、思考强度、风格及模式选项，不把本地命令发给模型',async t=>{
  const {s,run,done,calls}=await session(t);
  const names=(await s.matches('slash','')).map(x=>x.label);
  for (const {cmd} of require('../src/cli/commands').DOCK_SLASH_COMMANDS) assert.ok(names.includes(cmd),cmd);
  s.attach({key:'sel',label:'demo',language:'text',content:'snapshot-42'});
  async function open(text,kind) {
    assert.equal(s.send(text),true);
    await wait(()=>s.prompt || !s.active);
    assert.equal(s.prompt?.menu,kind,JSON.stringify(s.turns.at(-1)));
    return s.prompt;
  }
  let p=await open('/think','effort');
  assert.deepEqual(p.items.map(x=>x.label),require('../src/reasoning').REASONING_LEVELS);
  s.answer(p.qid,3);await done();
  assert.equal(s.state().preferences.effort,'high');
  await run('/think 2');
  assert.equal(s.state().preferences.effort,'low');
  await run('/think 48');
  assert.match(s.turns.at(-1).answer,/编号超出范围/);
  p=await open('/style','style');
  s.answer(p.qid,null);await done();
  await run('/style neko');assert.equal(s.state().preferences.style,'neko');
  p=await open('/model','model');
  assert.equal(p.items[1].label,'second');
  s.answer(p.qid,1);await done();assert.equal(s.model,'second');
  p=await open('/mod','mode');
  assert.deepEqual(p.items.map(i=>i.label),['default','auto','plan']);
  s.answer(p.qid,2);await done();assert.equal(s.mode,'read');
  await run('/mode default');assert.equal(s.mode,'agent');
  assert.equal((await run('/missing-command')).status,'error');
  for (const cmd of ['/help','/context','/todo','/progress','/trace','/cost','/checkpoints','/map','/exit']) {
    const turn=await run(cmd);
    assert.ok(turn.answer && turn.status==='done',cmd+' '+turn.answer);
  }
  assert.equal(calls.length,0);
  assert.equal(s.attachments.length,1);
  await run('这是第一个问题');
  assert.equal(calls[0].model,'second');
  assert.equal(calls[0].reasoning_effort,'low');
  assert.match(JSON.stringify(calls[0]),/snapshot-42/);
  assert.doesNotMatch(JSON.stringify(calls[0].messages.filter(m=>m.role!=='system')),/missing-command|编号超出范围/);
  assert.equal(archive(s).turns.length,1);
  await run('/model 1');assert.equal(s.model,'first');
  await run('/clear');assert.equal(s.turns.length,0);await wait(()=>s.ready);
});

test('补全按项目检索，加载技能只随下一条消息发送，自定义模板在本地展开',async t=>{
  const {s,project,run,calls}=await session(t);
  const skillDir=path.join(project,'.apicode','skills','sidebar-example');
  const commands=path.join(project,'.apicode','commands');
  fs.mkdirSync(skillDir,{recursive:true});fs.mkdirSync(commands,{recursive:true});
  fs.writeFileSync(path.join(skillDir,'SKILL.md'),'---\nname: sidebar-example\ndescription: 示例\n---\nSIDEBAR_SKILL_BODY');
  fs.writeFileSync(path.join(commands,'demo.md'),'---\ndescription: 展开模板\n---\n请解释 $1');
  fs.writeFileSync(path.join(project,'example.ts'),'export const n=0');
  s.reset(project);await wait(()=>s.ready);
  const files=await s.matches('file','examp');
  assert.ok(files.some(x=>x.label==='example.ts'));
  assert.ok(!JSON.stringify(files).includes(project));
  assert.equal((await s.matches('slash','dem'))[0].label,'/demo');
  const list=await s.matches('slash','sidebar-example');
  assert.ok(list.some(x=>x.type==='skill' && x.label==='sidebar-example'));
  assert.doesNotMatch(JSON.stringify(list),/SIDEBAR_SKILL_BODY/);
  await run('/skills sidebar-example');
  assert.deepEqual(s.state().preferences.pendingSkills,['sidebar-example']);
  assert.equal(calls.length,0);
  await run('/demo example.ts');
  assert.equal(calls.length,1);
  assert.match(calls[0].messages.at(-1).content,/SIDEBAR_SKILL_BODY[\s\S]+请解释 example.ts/);
  assert.deepEqual(s.state().preferences.pendingSkills,[]);
  assert.doesNotMatch(JSON.stringify(archive(s)),/SIDEBAR_SKILL_BODY/);
});

test('执行中排队不丢选区，取消后暂停，追加内容恰好交付一次',async t=>{
  const {s,done,calls,run}=await session(t);
  s.send('hold');await wait(()=>calls.length);
  s.attach({key:'queued',label:'queued',content:'QUEUE_FILE'});
  assert.equal(s.send('下一条'),true);
  assert.equal(s.state().queue[0].count,1);
  assert.equal(s.send('/progress'),true);
  await wait(()=>s.active.notes.length);
  assert.equal(s.send('/mod auto'),false);
  s.stop();await wait(()=>s.ready);
  assert.equal(s.paused,true);
  assert.equal(calls.length,1);
  assert.equal((await run('/queue run')).question,'下一条');
  assert.match(calls.at(-1).messages.at(-1).content,/QUEUE_FILE/);
  s.send('测试排队');s.send('第二条');s.send('第三条');
  await done();
  assert.deepEqual(calls.slice(-3).map(x=>x.messages.at(-1).content),['测试排队','第二条','第三条']);
  s.send('测试追加');s.send('/steer 检查边界');
  await done();
  assert.equal(calls.filter(c=>c.messages.at(-1).content.includes('检查边界')).length,1);
  s.send('/queue 不执行');s.send('/queue clear');assert.equal(s.queue.length,0);
});

test('手动开启自动模式须确认，计划模式不会写入，重置后恢复逐项确认',async t=>{
  const {s,done,project,run}=await session(t);
  const file=path.join(project,'made.txt');
  s.send('/mod auto');await wait(()=>s.prompt);
  assert.equal(s.prompt.kind,'action');
  s.answer(s.prompt.qid,false);await done();assert.equal(s.mode,'agent');
  s.send('/mod 2');await wait(()=>s.prompt);
  s.answer(s.prompt.qid,'y');await done();assert.equal(s.mode,'auto');
  await run('write');assert.equal(fs.readFileSync(file,'utf8'),'sample');
  s.reset(project);await wait(()=>s.ready);
  assert.equal(s.mode,'agent');
  await run('/mod plan');
  await run('edit');assert.equal(fs.readFileSync(file,'utf8'),'sample');
  assert.equal((await run('/rollback')).status,'error');
});

test('一轮授权不会传给排队的请求，编号回答追问，分叉与编辑保留正确上下文',async t=>{
  const {s,done,calls,run}=await session(t);
  s.send('shell');s.send('shell');
  await wait(()=>s.prompt);
  const qid=s.prompt.qid;
  s.answer(qid,'a');
  await wait(()=>s.prompt && s.prompt.qid!==qid);
  assert.equal(s.turns.at(-1).question,'shell');
  s.answer(s.prompt.qid,'n');await done();
  s.send('ask');await wait(()=>s.prompt);s.answer(s.prompt.qid,'2');await done();
  assert.match(calls.at(-1).messages.at(-1).content,/用户回答：暂缓/);
  await run('旧问题');
  const record=s.recordId;
  await run('/fork');assert.notEqual(s.recordId,record);
  await run('/edit 新问题');
  const input=calls.at(-1).messages.filter(x=>x.role==='user').map(x=>x.content);
  assert.equal(input.includes('旧问题'),false);
  assert.equal(input.filter(x=>x==='新问题').length,1);
  await run('/retry');assert.equal(calls.at(-1).messages.at(-1).content,'新问题');
  assert.doesNotMatch(JSON.stringify(archive(s)),/旧问题/);
});


test('模型菜单等待服务商，只列返回项，空列表保留原值且支持重试',async t=>{
  let release, names;
  const {s,done,run,calls}=await session(t,{models:()=>names || new Promise(resolve=>{release=resolve;})});
  assert.ok(s.send('/model',true));
  await wait(()=>release);
  assert.ok(s.active);
  assert.ok(!s.prompt);
  names=['new model','new model','second'];
  release(names);
  await wait(()=>s.prompt);
  assert.deepEqual(s.prompt.items.map(x=>x.label),['new model','second']);
  assert.equal(s.prompt.current,-1);
  s.answer(s.prompt.qid,null);
  await done();
  assert.deepEqual(await s.listModels('mock'),['new model','second']);
  names=[];
  const error=await run('/model');
  assert.equal(error.status,'error');
  assert.match(error.answer,/未获取到/);
  assert.equal((await run('/model 1')).status,'error');
  assert.equal(s.model,'first');
  names=['second'];
  assert.ok(s.send('/model',true));
  await wait(()=>s.prompt);
  s.answer(s.prompt.qid,0);
  await done();
  assert.equal(s.model,'second');
  assert.equal(calls.length,0);
});

test('思考强度连续松手以最终档位为准，不新增消息，模式切换仍需要确认', async t=>{
  const {s,calls,run,done}=await session(t);
  assert.ok(s.send('/think',true));
  await wait(()=>s.prompt);
  assert.equal(s.prompt.items.length,7);
  s.answer(s.prompt.qid,5);
  assert.ok(s.send('/think medium',true));
  assert.ok(s.send('/think persistent',true));
  await done();
  assert.equal(s.preferences.effort,'persistent');
  assert.equal(s.turns.length,0);
  assert.ok(s.send('/mod',true));
  await wait(()=>s.prompt?.menu==='mode');
  s.answer(s.prompt.qid,1);
  await wait(()=>s.prompt?.kind==='action');
  s.answer(s.prompt.qid,false);
  await done();
  assert.equal(s.mode,'agent');
  assert.equal(calls.length,0);
  await run('first test');
  assert.equal(calls[0].reasoning_effort,'max');
  await run('/think 6');assert.equal(s.preferences.effort,'ultra');
  await run('/think 7');assert.equal(s.preferences.effort,'persistent');
  await run('/think 5');assert.equal(s.preferences.effort,'xhigh');
  await run('next test');
  assert.equal(calls[1].reasoning_effort,'xhigh');
});

test('两个进程同时写不同偏好不丢值，配置损坏时保留原文件',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'apicode-preferences-'));
  const file=path.join(home,'config.json');
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:5}));
  const api={name:'local',apiKey:'enc:v1:preserved'};
  fs.writeFileSync(file,JSON.stringify({apis:[api],lastModel:'first'}));
  const {execFile}=require('node:child_process');
  const write=(key,value)=>require('node:util').promisify(execFile)(process.execPath,[
    '-e',"const cfg=require('./src/config');for(let i=0;i<20;i++)cfg.saveChatPreference(process.argv[1],process.argv[2])",
    key,value
  ],{cwd:path.resolve(__dirname,'..'),env:{...process.env,APICODE_HOME:home},windowsHide:true});
  await Promise.all([write('mode','plan'),write('reasoningEffort','persistent')]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{apis:[api],lastModel:'first',mode:'plan',reasoningEffort:'persistent'});
  fs.writeFileSync(file,'{"apis":[');
  await assert.rejects(write('mode','default'),/无法读取配置/);
  assert.equal(fs.readFileSync(file,'utf8'),'{"apis":[');
  assert.deepEqual(fs.readdirSync(home),['config.json']);
});

test('CLI 与侧栏各自保存 /mod 和 /think，切换、重连、新建和重启均不串用',async t=>{
  let stored;
  const {s,run,done,calls}=await session(t,{cliEffort:'persistent',saveSettings:v=>{stored={...v};}});
  const {loadConfig,configPath}=require('../src/config');
  const {handleFixedCommand}=require('../src/cli/commands');
  const config={...loadConfig(),...loadConfig().apis[0]};
  const engine=new (require('../src/repl-agent-engine'))(config);
  const ui=new (require('../src/repl-dock-ui'))(config);
  ui.showInfo=()=>{};
  ui.showError=msg=>assert.fail(msg);
  const terminal=text=>handleFixedCommand(text,engine,ui,config);
  const raw=()=>fs.readFileSync(configPath(),'utf8');
  const before=raw();
  assert.equal(s.preferences.effort,'off');
  assert.equal(s.mode,'agent');
  await run('首次对话');
  assert.equal(calls[0].reasoning_effort,undefined);
  assert(calls[0].tools.some(t=>t.function.name==='write_file'));
  await run('/reasoning 2');
  await run('/mode plan');
  assert.deepEqual(stored,{mode:'read',effort:'low'});
  assert.equal(raw(),before);
  assert.equal(engine.getMode(),'auto');
  assert.equal(engine.getReasoningEffort(),'persistent');
  s.send('/think',true);
  await wait(()=>s.prompt?.menu==='effort');
  await terminal('/think ultra');
  await terminal('/mod default');
  await pause(600);
  assert.equal(s.prompt.current,1);
  assert.equal(s.mode,'read');
  s.answer(s.prompt.qid,null);await done();
  const after=raw();
  await run('计划模式');
  assert.equal(calls.at(-1).reasoning_effort,'low');
  assert(!calls.at(-1).tools.some(t=>t.function.name==='write_file'));
  s.select('mock','second');await wait(()=>s.ready);
  assert.equal(s.preferences.effort,'low');
  assert.equal(s.mode,'read');
  s.reset(s.root);await wait(()=>s.ready);
  assert.equal(s.preferences.effort,'low');
  assert.equal(s.mode,'read');
  await run('新对话');
  assert.equal(calls.at(-1).reasoning_effort,'low');
  assert(!calls.at(-1).tools.some(t=>t.function.name==='write_file'));
  s.send('/mod',true);await wait(()=>s.prompt?.menu==='mode');
  assert.equal(s.prompt.current,2);
  s.answer(s.prompt.qid,0);await done();
  s.send('/think',true);await wait(()=>s.prompt?.menu==='effort');
  s.answer(s.prompt.qid,3);await done();
  assert.deepEqual(stored,{mode:'agent',effort:'high'});
  assert.equal(raw(),after);
  await terminal('/mod plan');
  await terminal('/think off');
  const terminalOnly=raw();
  const restarted=new ChatSession({...s.options,settings:stored});
  try {
    await wait(()=>restarted.ready);
    assert.equal(restarted.mode,'agent');
    assert.equal(restarted.preferences.effort,'high');
    restarted.send('重启后');
    await wait(()=>!restarted.active);
    assert.equal(calls.at(-1).reasoning_effort,'high');
    assert(calls.at(-1).tools.some(t=>t.function.name==='write_file'));
    restarted.send('/mod auto');await wait(()=>restarted.prompt?.kind==='action');
    restarted.answer(restarted.prompt.qid,true);await wait(()=>!restarted.active);
    assert.equal(restarted.mode,'auto');
    assert.equal(stored.mode,'agent');
    assert.equal(raw(),terminalOnly);
    assert.equal(loadConfig().mode,'plan');
    assert.equal(loadConfig().reasoningEffort,'off');
  } finally {restarted.dispose();}
});

test('图片、PDF 和文字粘贴到同一轮，模型收到原生内容块，历史中不留附件',async t=>{
  const {s,run,calls,history}=await session(t);
  const {fromBytes,compose}=require('../extensions/vscode/attachments');
  const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7SAAAAAASUVORK5CYII=';
  const files=[
    fromBytes({name:'C:\\private\\image.png',bytes:Buffer.from(image,'base64'),width:1,height:1}),
    fromBytes({name:'参考.pdf',bytes:Buffer.from('%PDF-1.4\n%test\n%%EOF')}),
    fromBytes({name:'readme.txt',bytes:new TextEncoder().encode('这是粘贴文本').buffer})
  ];
  s.attach(files);
  assert.equal(s.state().attachments[0].dimensions,'1×1');
  assert.equal(s.state().attachments[0].label,'image.png');
  assert.doesNotMatch(JSON.stringify(s.state()),/iVBOR|这是粘贴文本|private/);
  await run('说明附件');
  const parts=calls.at(-1).messages.at(-1).content;
  assert.deepEqual(parts.map(p=>p.type),['text','image_url','file']);
  assert.match(parts[0].text,/这是粘贴文本[\s\S]+说明附件/);
  assert.doesNotMatch(parts[0].text,/iVBOR/);
  assert.equal(parts[1].image_url.url,'data:image/png;base64,'+image);
  assert.equal(parts[2].file.filename,'参考.pdf');
  const responses=require('../src/responses-api').toResponsesInput([{role:'user',content:parts}]);
  assert.deepEqual(responses.input[0].content.map(p=>p.type),['input_text','input_image','input_file']);
  const claude=compose('说明附件',files.map(f=>({...f,file:f.label})),require('../src/media'),true);
  assert.deepEqual(claude.map(p=>p.type),['text','image','document']);
  assert.equal(claude[1].source.data,image);
  assert.equal(claude[2].source.media_type,'application/pdf');
  assert.equal(s.attachments.length,0);
  assert.doesNotMatch(JSON.stringify(history),/iVBOR|这是粘贴文本|参考\.pdf/);
});

test('粘贴拒绝伪图片、乱码及超限文件，失败时保留原有附件',()=>{
  const {fromBytes,mergeAttachments,maxFileBytes}=require('../extensions/vscode/attachments');
  const text=(name,body)=>fromBytes({name,bytes:Buffer.from(body)});
  const original=[text('a.txt','原有文件')];
  assert.throws(()=>text('image.png','not png'),/有效/);
  assert.throws(()=>text('a.bin','a\0b'),/有效/);
  assert.throws(()=>fromBytes({name:'big',bytes:new ArrayBuffer(maxFileBytes+1)}),/5 MiB/);
  assert.throws(()=>mergeAttachments(original,[text('b','small'),text('c','1'.repeat(48000))]),/48000/);
  assert.throws(()=>mergeAttachments(original,Array.from({length:6},(_,i)=>text('x',String(i)))),/6 项/);
  assert.throws(()=>mergeAttachments([],['a','b','c'].map(key=>({key,content:'1234',bytes:maxFileBytes}))),/10 MiB/);
  assert.equal(original.length,1);
  assert.equal(mergeAttachments(original,[text('a.txt','原有文件')]).length,1);
  assert.equal(mergeAttachments(original,[text('a.txt','新内容')]).length,2);
});

test('侧栏 /whats-new 直接读取 CLI 说明，支持按版本查阅且不向模型发消息',async t=>{
  const {s,run,calls}=await session(t);
  assert.ok((await s.matches('slash','whats')).some(x=>x.label==='/whats-new'));
  const recent=await run('/whats-new');
  assert.equal(recent.status,'done');
  assert.ok(recent.answer.includes(require('../src/whats-new').entryFor(manifest.version).title));
  const specific=await run('/whats-new 1.25.9');
  assert.match(specific.answer,/Ultra.*Persistent/s);
  assert.doesNotMatch(specific.answer,/1\.25\.10|1\.25\.8/);
  assert.equal(calls.length,0);
});

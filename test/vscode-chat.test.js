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
      return res.end(JSON.stringify({data:[{id:'first'},{id:'second'}]}));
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
    mode:'auto',allowOutsideProject:true,permissions:{allow:['*']},acceptanceGate:false,
    lastApi:'mock',lastModel:'first',autoMemory:true, retry:{retries:0}
  }));
  let sawPartial=false, s;
  s = new ChatSession({
    root:options.empty?'':project,empty:base,setting:()=>cli,dirty:()=>!!options.dirty,
    change(){if (s?.active?.answer==='回复')sawPartial=true;},
    store(record){if (record)history.push(record);}
  });
  t.after(async()=>{
    s.dispose();
    server.closeAllConnections();
    server.close();
    for (const name of ['APICODE_HOME','APICODE_API','APICODE_MODEL','NO_PROXY']) {
      if (old[name] == null) delete process.env[name];else process.env[name]=old[name];
    }
    await pause(100);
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

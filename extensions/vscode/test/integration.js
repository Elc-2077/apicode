'use strict';
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const assert=require('node:assert/strict');
const vscode=require('vscode');
const {setTimeout:pause}=require('node:timers/promises');

async function waitFor(check,message) {
  const start=Date.now();
  while (!check()) {
    if (Date.now()-start>18000) throw Error(message);
    await pause(25);
  }
}

async function run() {
  const root=process.env.APICODE_TEST_DIR;
  if (!root || !path.basename(root).startsWith('apicode-vscode-') ||
      path.join(root,'apicode')!==process.env.APICODE_HOME) throw Error('请使用 scripts/check-vscode.js 测试');
  const result={version:vscode.version,ok:false};
  const output=path.join(root,'result.json');
  const docs=[], chats=[];
  const selection='a = 1;\r\nkeep();\r\nb = 2;\r\nstay();\r\nc = 3;';
  const replacement='a = 100;\nkeep();\nb = 200;\nstay();\nc = 300;';
  const server=http.createServer((req,res)=>{
    if (req.method==='GET') {
      res.setHeader('Content-Type','application/json');
      return res.end(JSON.stringify({data:[{id:'provider-only'}]}));
    }
    let body='';
    req.setEncoding('utf8');req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{
      const request=JSON.parse(body);
      if (request.stream) {
        chats.push(request);
        if (request.messages.at(-1).content==='等待取消') return;
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({
          id:'sidebar',model:'local',choices:[{index:0,delta,finish_reason}]})+'\n\n');
        if (request.messages.at(-1).content==='添加示例') {
          const args={path:'example.js',content:'const example = 42;\n'};
          emit({role:'assistant',tool_calls:[{id:'add-file',index:0,type:'function',
            function:{name:'write_file',arguments:JSON.stringify(args)}}]},'tool_calls');
          res.end('data: [DONE]\n\n');
          return;
        }
        emit({role:'assistant',content:'本地'});
        setTimeout(()=>{
          emit({content:'回答完成。'},'stop');
          res.end('data: [DONE]\n\n');
        },180);
        return;
      }
      docs.push(body);
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({id:'mock',model:'local',choices:[{index:0,finish_reason:'stop',
        message:{role:'assistant',content:JSON.stringify({replacement})}}]}));
    });
  });
  try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    fs.mkdirSync(process.env.APICODE_HOME,{recursive:true});
    fs.writeFileSync(path.join(process.env.APICODE_HOME,'config.json'),JSON.stringify({
      apis:[{name:'local',apiKey:'fake',type:'openai',model:'local',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}],
      lastApi:'local',lastModel:'local',acceptanceGate:false
    }));
    const ext=vscode.extensions.getExtension('Elc-2077.apicode-selection');
    assert.ok(ext);
    const api=await ext.activate();
    const script=path.resolve(__dirname,'../../../bin/cli.js');
    assert.equal(path.relative(vscode.workspace.getConfiguration('apicode').get('cliPath'),script),'');
    const file=path.join(root,'workspace','sample.js');
    fs.writeFileSync(file,'// original\r\n'+selection+'\r\n// footer');
    const doc=await vscode.workspace.openTextDocument(file);
    const editor=await vscode.window.showTextDocument(doc,{preview:false});
    const edit=async (fn)=>assert.equal(await editor.edit(fn),true);
    const at=n=>doc.positionAt(n);
    const where=text=>at(doc.getText().indexOf(text));
    await edit(b=>b.insert(at(0),'// private draft\r\n'));
    const pos=doc.getText().indexOf(selection);
    assert.ok(pos>=0);
    editor.selection=new vscode.Selection(at(pos),at(pos+selection.length));
    const version=doc.version;
    let seq;
    try { seq=await api.begin(editor,'只改数字'); }
    catch(e) { throw Error(e.message+'（文档已关闭='+doc.isClosed+'，版本 '+version+' → '+doc.version+'）'); }
    assert.equal(api.state().review.items.length,3);
    assert.equal(docs.length,1);
    assert.equal(JSON.parse(JSON.parse(docs[0]).messages[1].content).selection,selection);
    assert.doesNotMatch(docs[0],/private draft|footer|original|sample\.js/);
    const lenses=await vscode.commands.executeCommand('vscode.executeCodeLensProvider',doc.uri,100);
    assert.equal(lenses.filter(l=>l.command?.command==='apicode.accept').length,3);
    const click=async (name,i)=>vscode.commands.executeCommand('apicode.'+name,seq,i);
    assert.equal(await click('accept',2),true);
    assert.equal(await click('reject',1),true);
    assert.equal(await click('accept',0),true);
    assert.match(doc.getText(),/a = 100;[\s\S]+b = 2;[\s\S]+c = 300;/);
    await edit(b=>{
      b.insert(at(0),'// above\r\n');
      b.insert(at(doc.getText().length),' user tail');
    });
    assert.equal(await click('undo',2),true);
    assert.equal(await click('undo',1),true);
    assert.equal(await click('accept',1),true);
    assert.equal(await click('undo',0),true);
    const expected='// above\r\n// private draft\r\n// original\r\n'+selection.replace('b = 2;','b = 200;')+'\r\n// footer user tail';
    assert.equal(doc.getText(),expected);
    await edit(b=>b.insert(where('200;'),'1'));
    assert.equal(await click('undo',1),false);
    assert.equal(doc.getText(),expected.replace('200;','1200;'));
    assert.equal(doc.isDirty,true);
    assert.equal(fs.readFileSync(file,'utf8'),'// original\r\n'+selection+'\r\n// footer');
    await vscode.commands.executeCommand('apicode.reviewEnd',seq);
    assert.equal(api.state(),undefined);
    result.hunks=3;
    result.checks=['selection-only','code-lens','accept','reject','undo','outside-edits','overlap','unsaved'];
    const {state,handle,isReady,history}=api.chat;
    const act=(type,data)=>handle({type,session:state().id,...data});
    await vscode.commands.executeCommand('apicode.openChat');
    await waitFor(()=>isReady() && state()?.ready,'Webview 未发出就绪信号或 CLI 未连接');
    assert.equal(state().folder,'workspace');
    assert.equal(state().model,'local');
    const configFile=path.join(process.env.APICODE_HOME,'config.json');
    const config=()=>JSON.parse(fs.readFileSync(configFile,'utf8'));
    const sameSession=state().id;
    fs.writeFileSync(configFile,JSON.stringify({...config(),mode:'plan',reasoningEffort:'high'}));
    await pause(650);
    assert.equal(state().mode,'agent');
    assert.equal(state().preferences.effort,'off');
    assert.equal(state().id,sameSession);
    result.checks.push('independent-preferences');
    await act('command',{text:'/model'});
    await waitFor(()=>state().prompt?.menu==='model','获取模型列表超时');
    assert.deepEqual(state().prompt.items.map(x=>x.label),['provider-only']);
    await act('answer',{qid:state().prompt.qid,answer:null});
    await waitFor(()=>!state().busy,'取消模型菜单超时');
    assert.equal(state().model,'local');
    await act('command',{text:'/think'});
    await waitFor(()=>state().prompt?.menu==='effort','思考强度未打开');
    assert.deepEqual(state().prompt.items.map(x=>x.label),['off','low','medium','high','xhigh','ultra','persistent']);
    await act('answer',{qid:state().prompt.qid,answer:4});
    await waitFor(()=>!state().busy,'思考强度未生效');
    assert.equal(state().preferences.effort,'xhigh');
    for (const [index,level] of [[5,'ultra'],[6,'persistent'],[2,'medium']]) {
      await act('command',{text:'/think'});
      await waitFor(()=>state().prompt?.menu==='effort','未能打开思考滑杆');
      await act('answer',{qid:state().prompt.qid,answer:index});
      await waitFor(()=>!state().busy,'思考强度切换超时');
      assert.equal(state().preferences.effort,level);
    }
    for (const [index,mode] of [[2,'read'],[0,'agent']]) {
      await act('command',{text:'/mod'});
      await waitFor(()=>state().prompt?.menu==='mode','未能打开模式面板');
      await act('answer',{qid:state().prompt.qid,answer:index});
      await waitFor(()=>!state().busy,'切换模式超时');
      assert.equal(state().mode,mode);
      assert.equal(config().mode,'plan');
    }
    assert.equal(config().reasoningEffort,'high');
    result.checks.push('effort-ultra','effort-persistent','mode-plan','mode-default');
    assert.equal(state().turns.length,0);
    result.checks.push('provider-models','cancel-model','effort-xhigh','quiet-controls');
    assert.equal(chats.length,0);
    editor.selection=new vscode.Selection(where('b = 1200;'),at(doc.getText().indexOf('b = 1200;')+9));
    await vscode.commands.executeCommand('apicode.addSelection');
    assert.equal(state().attachments.length,1);
    assert.match(state().attachments[0].label,/sample\.js:\d+/);
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7SAAAAAASUVORK5CYII=','base64');
    await act('pasteFiles',{files:[{name:'image.png',bytes:Uint8Array.from(png).buffer,width:1,height:1}]});
    assert.equal(state().attachments[1].dimensions,'1×1');
    await act('mode',{value:'read'});
    await waitFor(()=>!state().busy && state().mode==='read','未进入计划模式');
    await act('send',{text:'这段代码做了什么？'});
    await waitFor(()=>state().turns[0]?.answer==='本地','未收到第一段流式回复');
    await waitFor(()=>!state().busy,'首轮超时');
    assert.equal(state().turns[0].answer,'本地回答完成。');
    assert.match(JSON.stringify(chats[0].messages),/b = 1200;/);
    assert.equal(chats[0].messages.at(-1).content[1].image_url.url,'data:image/png;base64,'+png.toString('base64'));
    result.checks.push('clipboard-image');
    assert.doesNotMatch(JSON.stringify(chats[0].messages),/private draft|user tail/);
    assert.ok(!chats[0].tools.some(t=>t.function.name==='write_file'));
    await act('send',{text:'请再解释一下。'});
    await waitFor(()=>!state().busy,'第二轮超时');
    assert.equal(chats.length,2);
    assert.match(JSON.stringify(chats[1].messages),/这段代码做了什么/);
    assert.equal(chats[1].messages.at(-1).content,'请再解释一下。');
    await waitFor(()=>history()[0]?.turns.length===2,'工作区历史未保存');
    assert.doesNotMatch(JSON.stringify(history()),/b = 1200;|private draft|user tail/);
    await act('send',{text:'等待取消'});
    await waitFor(()=>chats.length===3,'未发出待取消请求');
    await act('stop');
    assert.equal(state().turns.at(-1).status,'stopped');
    const id=state().id;
    await vscode.commands.executeCommand('apicode.newChat');
    assert.notEqual(state().id,id);
    assert.equal(state().turns.length,0);
    await waitFor(()=>state().ready,'新对话未连接');
    assert.equal(state().preferences.effort,'medium');
    assert.equal(state().mode,'read');
    assert.equal(config().reasoningEffort,'high');
    result.checks.push('new-chat-independent');
    assert.equal(doc.getText(),expected.replace('200;','1200;'));
    result.checks.push('webview-ready','attach-selection','read-only','stream','follow-up','history','cancel','new-chat');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await act('mode',{value:'agent'});
    await waitFor(()=>!state().busy && state().mode==='agent','未恢复逐项确认');
    assert.equal(config().mode,'plan');
    await act('send',{text:'添加示例'});
    await waitFor(()=>state().prompt?.kind==='confirm','缺少写入预览');
    const {qid,change}=state().prompt;
    assert.equal(change,true);
    const example=path.join(root,'workspace','example.js');
    assert.equal(fs.existsSync(example),false);
    await act('preview',{qid});
    await waitFor(()=>vscode.workspace.textDocuments.some(d=>d.uri.scheme==='apicode-review' &&
      d.uri.path.endsWith('/after/example.js') && d.getText().trim()==='const example = 42;'),'差异视图未加载');
    assert.equal(fs.existsSync(example),false);
    await act('answer',{qid,answer:true});
    await waitFor(()=>!state().busy,'等待写入超时');
    assert.equal(fs.readFileSync(example,'utf8'),'const example = 42;\n');
    await act('openChange',{turn:state().turns[0].id,file:'example.js'});
    await waitFor(()=>vscode.window.activeTextEditor?.document.uri.scheme==='file' &&
      path.relative(vscode.window.activeTextEditor.document.uri.fsPath,example)==='','未打开改动文件');
    result.checks.push('diff-preview','approve-write','open-change');
    result.ok=true;
  } catch (e) { result.error=e.stack; throw e; }
  finally {
    fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n');
    server.closeAllConnections();
    server.close();
  }
}
module.exports={run};

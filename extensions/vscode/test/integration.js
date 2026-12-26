'use strict';
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const assert=require('node:assert/strict');
const vscode=require('vscode');

async function run() {
  const root=process.env.APICODE_TEST_DIR;
  if (!root || !path.basename(root).startsWith('apicode-vscode-') ||
      path.join(root,'apicode')!==process.env.APICODE_HOME) throw Error('请使用 scripts/check-vscode.js 测试');
  const result={version:vscode.version,ok:false};
  const output=path.join(root,'result.json');
  const docs=[];
  const selection='a = 1;\r\nkeep();\r\nb = 2;\r\nstay();\r\nc = 3;';
  const replacement='a = 100;\nkeep();\nb = 200;\nstay();\nc = 300;';
  const server=http.createServer((req,res)=>{
    let body='';
    req.setEncoding('utf8');req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{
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
      apis:[{name:'local',apiKey:'fake',type:'openai',model:'local',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}],lastApi:'local',lastModel:'local'
    }));
    const ext=vscode.extensions.getExtension('Elc-2077.apicode-selection');
    assert.ok(ext);
    const api=await ext.activate();
    const script=path.resolve(__dirname,'../../../bin/cli.js');
    assert.equal(path.relative(vscode.workspace.getConfiguration('apicode').get('cliPath'),script),'');
    const file=path.join(root,'sample.js');
    fs.writeFileSync(file,'// original\r\n'+selection+'\r\n// footer');
    const doc=await vscode.workspace.openTextDocument(file);
    const editor=await vscode.window.showTextDocument(doc);
    const edit=async (fn)=>assert.equal(await editor.edit(fn),true);
    const at=n=>doc.positionAt(n);
    const where=text=>at(doc.getText().indexOf(text));
    await edit(b=>b.insert(at(0),'// private draft\r\n'));
    const pos=doc.getText().indexOf(selection);
    assert.ok(pos>=0);
    editor.selection=new vscode.Selection(at(pos),at(pos+selection.length));
    const seq=await api.begin(editor,'只改数字');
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
    result.ok=true;
    result.hunks=3;
    result.checks=['selection-only','code-lens','accept','reject','undo','outside-edits','overlap','unsaved'];
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  } catch (e) { result.error=e.stack; throw e; }
  finally {
    fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n');
    server.closeAllConnections();
    server.close();
  }
}
module.exports={run};

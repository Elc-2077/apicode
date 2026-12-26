'use strict';
const vscode = require('vscode');
const { Review } = require('./review-model');
const { propose } = require('./cli');

function activate(context) {
  const {window,workspace,commands,languages} = vscode;
  const use = obj => { context.subscriptions.push(obj); return obj; };
  const refresh = use(new vscode.EventEmitter());
  const highlight = use(window.createTextEditorDecorationType({
    backgroundColor:new vscode.ThemeColor('diffEditor.removedTextBackground'),
    after:{color:new vscode.ThemeColor('editorCodeLens.foreground'),margin:'0 0 0 1.5em'},
    rangeBehavior:vscode.DecorationRangeBehavior.ClosedClosed
  }));
  const command = (id,fn)=>use(commands.registerCommand('apicode.'+id, fn));
  const label={pending:'待确认',accepted:'已接受',rejected:'已拒绝',stale:'原文已变动'};
  const excerpt = text=>text.replace(/[\r\n]+/g,' ↵ ').replace(/[\u0000-\u001f]/g,' ').slice(0,100);
  const range=(doc,start,size)=>new vscode.Range(doc.positionAt(start),doc.positionAt(start+size));
  let active, request, serial=0;
  function render() {
    for (const editor of window.visibleTextEditors) {
      const items=active?.doc===editor.document ? active.review.items : [];
      editor.setDecorations(highlight,items.filter(h=>h.status==='pending').map(h=>{
        const tip = new vscode.MarkdownString();
        tip.appendText('原文').appendCodeblock(h.before||'（插入点）',editor.document.languageId);
        tip.appendText('建议').appendCodeblock(h.after||'（删除）',editor.document.languageId);
        return {range:range(editor.document,h.offset,h.before.length),hoverMessage:tip,
          renderOptions:{after:{contentText:'→ '+(excerpt(h.after)||'（删除）')}}};
      }));
    }
    refresh.fire();
    void commands.executeCommand('setContext','apicode.reviewActive',!!active);
  }
  function end() {
    if (active?.writing) return;
    request?.cancel();
    active=undefined;
    render();
  }

  async function begin(editor,instruction,token) {
    if (!workspace.isTrusted || !editor || editor.selection.isEmpty) throw Error('请在受信任的工作区中选中代码。');
    const doc=editor.document, selection=doc.getText(editor.selection);
    if (selection.length>48000) throw Error('一次最多选择 48000 个字符。');
    const version=doc.version, offset=doc.offsetAt(editor.selection.start);
    const config=workspace.getConfiguration('apicode');
    const setting=config.inspect('cliPath')?.globalValue || '';
    const hunks=await propose({selection,instruction,language:doc.languageId,
      eol:doc.eol===vscode.EndOfLine.CRLF?'\r\n':'\n'},setting,token);
    if (!hunks || token?.isCancellationRequested) return;
    if (doc.isClosed || version!==doc.version || active?.writing) throw Error('等待建议时文档已改变。请重新选择，现有改动已保留。');
    const review=new Review(offset,selection,hunks);
    if (!review.items.length) { void window.showInformationMessage('本次建议与选区相同。'); return; }
    active={serial:++serial,review,doc};
    render();
    return active.serial;
  }

  async function decide(action,seq,id) {
    const state=active;
    if (!state || state.serial!==seq || state.writing) return false;
    const {doc,review}=state;
    const op=review.prepare(id,action);
    if (!op || doc.isClosed) return false;
    const editor=window.visibleTextEditors.find(e=>e.document===doc);
    if (!editor) { void window.showWarningMessage('请先切回原文档。'); return false; }
    const target=range(doc,op.offset,op.before.length);
    if (doc.getText(target)!==op.before || doc.offsetAt(target.start)!==op.offset) {
      review.items[id].status='stale';
      render();
      return false;
    }
    if (op.before===op.after) { review.commit(op); render(); return true; }
    state.writing=op;
    try {
      // 只提交受审阅的这一块，使用编辑器版本检查，绝不保存或重写整个文档。
      const applied=await editor.edit(edit=>edit.replace(target,op.after),
        {undoStopBefore:true,undoStopAfter:true});
      if (!applied || !op.observed) {
        void window.showWarningMessage('未能确认此分块的变更，请核对原文后重试。');
        return false;
      }
      return true;
    } finally { state.writing=undefined; render(); }
  }

  use(workspace.onDidChangeTextDocument(event=>{
    if (event.document!==active?.doc || !event.contentChanges.length) return;
    const {review,writing:op}=active;
    const [c]=event.contentChanges;
    if (op && !op.observed && event.contentChanges.length===1 &&
        c.rangeOffset===op.offset && c.rangeLength===op.before.length && c.text===op.after) {
      review.commit(op);
      op.observed=true;
    } else review.rebase(event.contentChanges);
    render();
  }));
  use(workspace.onDidCloseTextDocument(doc=>{ if (active?.doc===doc) end(); }));
  use(window.onDidChangeVisibleTextEditors(render));
  use(languages.registerCodeLensProvider('*',{
    onDidChangeCodeLenses:refresh.event,
    provideCodeLenses(doc) {
      if (!active || active.doc!==doc) return [];
      return active.review.items.flatMap(h=>{
        const pos=doc.positionAt(h.offset), r=new vscode.Range(pos,pos);
        const button=(title,name)=>new vscode.CodeLens(r,{title,command:'apicode.'+name,arguments:[active.serial,h.id]});
        const n=(h.id+1)+'/'+active.review.items.length+' ';
        if (h.status==='stale') return [button(n+'原文已变动 · 重新选择','reviewChoose')];
        const controls=h.status==='pending' ? [button(n+'✓ 接受','accept'),button('✕ 拒绝','reject')] :
          [button(n+label[h.status]+' · 撤销','undo')];
        return controls.concat(button('查看差异','preview'),button('结束审阅','reviewEnd'));
      });
    }
  }));
  // 长分块用只读虚拟文档展示完整差异，不创建项目文件。
  const previews=new Map();
  use(workspace.registerTextDocumentContentProvider('apicode-review',{
    provideTextDocumentContent:uri=>previews.get(uri.toString()) || ''
  }));
  use(workspace.onDidCloseTextDocument(d=>previews.delete(d.uri.toString())));
  async function showDiff(id,file,before,after,title) {
    const uri=side=>vscode.Uri.from({scheme:'apicode-review',path:'/'+id+'/'+side+'/'+file});
    const left=uri('before'),right=uri('after');
    previews.set(left.toString(),before);
    previews.set(right.toString(),after);
    try {
      await commands.executeCommand('vscode.diff',left,right,title,{preview:true,viewColumn:vscode.ViewColumn.Beside});
    } catch (e) {
      previews.delete(left.toString());previews.delete(right.toString());
      throw e;
    }
  }
  const chat = require('./sidebar').registerChat(context,vscode,showDiff);
  command('preview',async (seq,id)=>{
    if (!active || active.serial!==seq) return;
    const h=active.review.items[id];
    if (!h) return;
    await showDiff(seq+'/'+id,'selection',h.before,h.after,'Apicode · 第 '+(id+1)+' 块');
  });
  for (const action of ['accept','reject','undo']) command(action,(seq,id)=>decide(action,seq,id));
  command('reviewEnd',seq=>{ if (typeof seq!=='number' || seq===active?.serial) end(); });
  command('reviewChoose',async()=>{
    const state=active;
    if (!state) return;
    const choice=await window.showQuickPick(state.review.items.map(h=>({
      label:(h.id+1)+'. '+label[h.status]+' · '+excerpt(h.after||h.before),id:h.id,
      description:'行 '+(state.doc.positionAt(h.offset).line+1)
    })),{placeHolder:'选择分块'});
    if (!choice || state!==active) return;
    const h=state.review.items[choice.id];
    const buttons=h.status==='pending' ? ['接受','拒绝'] : h.status==='stale' ? [] : ['撤销'];
    const what=await window.showQuickPick([...buttons,'查看差异','结束审阅']);
    if (!what || state!==active) return;
    await commands.executeCommand('apicode.'+({'接受':'accept','拒绝':'reject','撤销':'undo','查看差异':'preview','结束审阅':'reviewEnd'})[what],state.serial,h.id);
  });
  command('reviewSelection',async()=>{
    const editor=window.activeTextEditor;
    if (!editor || editor.selection.isEmpty || request || active?.writing) return;
    if (active && await window.showWarningMessage('开始新审阅将结束上一组审阅。已写入的改动会保留。',{modal:true},'继续')!=='继续') return;
    const original=editor.selection, version=editor.document.version;
    const instruction=await window.showInputBox({title:'Apicode · 修改选区',prompt:'仅将选区、语言和说明发送给当前配置的模型，可能产生 API 费用。',placeHolder:'例如，为空输入添加处理',ignoreFocusOut:true});
    if (!instruction?.trim() || request) return;
    if (editor.document.version!==version || !editor.selection.isEqual(original)) {
      void window.showWarningMessage('选区已变化，请重新选择。'); return;
    }
    const source=request=new vscode.CancellationTokenSource();
    try {
      await window.withProgress({location:vscode.ProgressLocation.Notification,title:'Apicode 正在生成选区建议',cancellable:true},async(_,token)=>{
        const listener=token.onCancellationRequested(()=>source.cancel());
        try { await begin(editor,instruction,source.token); } finally { listener.dispose(); }
      });
    } catch (e) { void window.showErrorMessage(e.message); }
    finally { source.dispose(); request=undefined; }
  });
  use({dispose(){ request?.cancel(); previews.clear(); }});
  if (context.extensionMode===vscode.ExtensionMode.Test) return {begin, state:()=>active, chat};
}
module.exports={ activate };

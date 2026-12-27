'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const { ChatSession } = require('./chat-session');
const { resolveCli } = require('./cli');
const {fromBytes,maxFiles,maxFileBytes,maxMediaBytes} = require('./attachments');

const historyKey = 'apicode.chat.history.v1';
const settingsKey = 'apicode.chat.preferences.v1';
function registerChat(context, vscode, showDiff) {
  const {workspace,window,commands,Uri} = vscode;
  const use = value => { context.subscriptions.push(value); return value; };
  const folders = () => (workspace.workspaceFolders || []).filter(f=>f.uri.scheme==='file');
  const config = () => workspace.getConfiguration('apicode');
  const setting = () => config().inspect('cliPath')?.globalValue || '';
  const remember = () => config().get('rememberChats',true) && !!context.storageUri;
  const rootOf = editor => editor && workspace.getWorkspaceFolder(editor.document.uri)?.uri.fsPath;
  const sameFile = (a,b) => {
    const norm = file => {
      try { file=fs.realpathSync.native(file); } catch {}
      return process.platform==='win32' ? file.toLowerCase() : file;
    };
    return norm(a)===norm(b);
  };
  const dirty = file => workspace.textDocuments.some(doc=>doc.isDirty && doc.uri.scheme==='file' && sameFile(doc.uri.fsPath,file));
  const history = () => (context.workspaceState.get(historyKey,[]) || []).filter(item =>
    item.root && folders().some(f=>f.uri.fsPath===item.root));
  let view, session, timer, online=false, pendingFocus=false, openHistory=false, modelMenu;
  let shownSession, shownEffects, completed=0;
  const back=[];
  const ruleKey='apicode.chat.exactRules.v1';
  const rules=()=>context.workspaceState.get(ruleKey,[]);
  const rememberRule=key=>void context.workspaceState.update(ruleKey,[key,...rules().filter(x=>x!==key)].slice(0,100))
    .then(undefined,()=>window.showWarningMessage('未能保存该操作的授权。'));
  const post = data => {
    if (online && view) void view.webview.postMessage(data).then(undefined,()=>{});
  };
  function update() {
    if (timer) return;
    timer=setTimeout(()=>{
      timer=undefined;
      if (!session || !online || !view?.visible) return;
      const data=session.state();
      // 流式更新时只发送新增或尚未完成的轮次，避免反复传输历史记录和工具输出。
      const offset=shownSession===data.id ? completed : 0;
      shownSession=data.id;
      completed=data.turns.length-Number(data.turns.at(-1)?.status==='running');
      if (offset) data.turns=data.turns.slice(offset);
      post({type:'state',data,offset});
      if (session.effects && shownEffects!==session.effects) {
        shownEffects=session.effects;
        post({type:'effects',data:shownEffects});
      }
      if (pendingFocus) { pendingFocus=false; post({type:'focus'}); }
      if (openHistory) { openHistory=false;void pickHistory(); }
    },32);
  }
  async function save(item) {
    if (!item || !remember() || !item.root) return;
    try {
      await context.workspaceState.update(historyKey,[item,...history().filter(x=>x.id!==item.id)].slice(0,12));
    } catch { void window.showWarningMessage('Apicode 无法保存本次对话记录。'); }
  }
  function ensure() {
    if (!workspace.isTrusted) throw Error('请先信任工作区。');
    if (!session) {
      const root = rootOf(window.activeTextEditor);
      const empty = path.join(context.globalStorageUri.fsPath,'empty');
      fs.mkdirSync(empty,{recursive:true});
      session = new ChatSession({
        root:folders().find(f=>f.uri.fsPath===root)?.uri.fsPath || folders()[0]?.uri.fsPath || '',
        empty,setting,dirty,change:update,store:save,
        settings:context.globalState.get(settingsKey),
        saveSettings:settings=>void context.globalState.update(settingsKey,settings)
          .then(undefined,()=>window.showWarningMessage('未能保存侧栏偏好，本次对话仍然生效。')),
        draft:text=>post({type:'draft',text,replace:true}),
        flash:text=>post({type:'flash',session:session.id,text}),
        rememberRule,hasRule:key=>rules().includes(key)
      });
    }
    return session;
  }
  async function show() {
    ensure();
    pendingFocus=true;
    await commands.executeCommand('apicode.chat.focus');
    update();
  }
  function rejectBusy() {
    if (!session?.active) return false;
    void window.showInformationMessage('请先停止当前回复，或等它结束。');
    return true;
  }
  function error(e) {
    const message = e?.message || '当前操作未完成。';
    if (session && online) { session.error=message; update(); }
    else void window.showWarningMessage(message);
  }
  function attachment(editor,selected) {
    if (!editor || (selected && editor.selection.isEmpty)) throw Error(selected ? '请先在编辑器中选中代码。' : '请先打开一个文本文件。');
    const doc=editor.document;
    if (!['file','untitled'].includes(doc.uri.scheme)) throw Error('请选择本地文件或未保存的文本。');
    const selection=selected ? editor.selection : undefined;
    const shown=doc.uri.scheme==='untitled' ? doc.fileName : workspace.asRelativePath(doc.uri,false);
    const fname=path.isAbsolute(shown) ? path.basename(shown) : shown;
    const last=selected ? selection.end.line+(selection.end.character===0 ? 0 : 1) : 0;
    const suffix=selected ? ':'+(selection.start.line+1)+(last>selection.start.line+1 ? '-'+last : '') : '';
    const length=selected ? doc.offsetAt(selection.end)-doc.offsetAt(selection.start) : doc.getText().length;
    if (length>48000) throw Error('文本超过 48000 个字符，请只附加相关选区。');
    return {key:doc.uri.toString()+suffix,label:fname+suffix,language:doc.languageId,content:doc.getText(selection)};
  }
  async function attach(kind) {
    const s=ensure(), editor=window.activeTextEditor;
    const id=s.id;
    if (kind==='choose') {
      const choices=[];
      if (editor && !editor.selection.isEmpty) choices.push({label:'$(selection) 附加当前选区',kind:'selection'});
      if (editor) choices.push({label:'$(file) 附加当前文件',description:path.basename(editor.document.fileName),kind:'file'});
      choices.push({label:'$(folder-opened) 选择文本、图片或 PDF…',kind:'browse'});
      kind=(await window.showQuickPick(choices,{placeHolder:'添加到下一条消息'}))?.kind;
    }
    if (!kind || id!==s.id) return false;
    if (kind==='browse') {
      const uris=await window.showOpenDialog({canSelectFolders:false,canSelectMany:true,openLabel:'添加到对话',
        defaultUri:s.root ? Uri.file(s.root) : undefined,filters:undefined});
      if (!uris?.[0] || id!==s.id) return false;
      if (uris.length>maxFiles) throw Error('每条消息最多附加 6 项。');
      const items=[];
      for (const uri of uris) {
        if (uri.scheme!=='file' || (await workspace.fs.stat(uri)).size>maxFileBytes) throw Error('请选择 5 MiB 以内的本地文件。');
        const doc=workspace.textDocuments.find(d=>d.uri.toString()===uri.toString() && d.isDirty);
        if (doc) items.push(attachment({document:doc},false));
        else items.push(fromBytes({name:path.basename(uri.fsPath),bytes:await workspace.fs.readFile(uri)}));
      }
      if (s.id!==id) return false;
      s.attach(items);
    } else s.attach(attachment(editor,kind==='selection'));
    pendingFocus=true;
    update();
    return true;
  }
  function pickModel() {
    const s=ensure();
    if (rejectBusy()) return;
    if (!s.ready) { s.shutdown(); s.connect(); return; }
    modelMenu=undefined;
    post({type:'top',session:s.id,kind:'api',items:s.profiles.map(p=>({key:p.name,label:p.name,current:p.name===s.api}))});
  }
  async function providerModels(api) {
    const s=ensure();
    if (!s.ready || s.active || !s.profiles.some(p=>p.name===api)) return;
    const menu=modelMenu={session:s.id,api};
    const names=await s.listModels(api);
    if (menu!==modelMenu || s.id!==menu.session || s.active) return;
    menu.names=names;
    post({type:'top',session:s.id,kind:'models',api,items:names.map(name=>({
      label:name,key:name,current:s.api===api && name===s.model
    })),empty:'未获取到模型列表，请检查服务商配置或网络。'});
  }
  async function useModel(api,next) {
    const s=ensure(),id=s.id;
    if (s.active || modelMenu?.session!==id || modelMenu.api!==api || !modelMenu.names?.includes(next)) return;
    modelMenu=undefined;
    if (api!==s.api && s.turns.length) {
      const ok=await window.showWarningMessage('切换 API 将新建对话，不会把当前对话发送给新服务。',{modal:true},'切换并新建');
      if (!ok || s.active || s.id!==id) return;
      s.api=api; s.model=next;
      s.reset(s.root);
    } else s.select(api,next);
    update();
  }
  async function pickRoot() {
    if (rejectBusy()) return;
    const s=ensure();
    if (!folders().length) { await commands.executeCommand('vscode.openFolder');return; }
    const choice=await window.showQuickPick(folders().map(f=>({label:f.name,description:f.uri.fsPath,root:f.uri.fsPath})),
      {placeHolder:'选择工作目录，切换后新建对话'});
    if (choice && choice.root!==s.root && !s.active) s.reset(choice.root);
  }
  async function pickHistory(arg='') {
    if (rejectBusy()) return;
    const s=ensure();
    const list=history();
    const previous=list.find(x=>x.id===back.at(-1));
    const returning=/^(back|prev|return|返回)$/i.test(arg);
    const match=returning ? previous : /^\d+$/.test(arg) ? list[Number(arg)-1] : list.find(x=>x.id.startsWith(arg));
    if (!arg) {
      const items=list.map(x=>({key:x.id,label:x.title,when:x.when,current:x.id===s.recordId}));
      if (previous) items.unshift({key:'back',label:'返回上一个对话'});
      post({type:'top',session:s.id,kind:'history',items,empty:remember()?'这个工作区还没有历史对话。':'历史记录已关闭，或尚未打开工作区。'});
      return;
    }
    const sid=s.id;
    if (arg==='clear') {
      if (await window.showWarningMessage('清除本工作区保存的全部历史对话？',{modal:true},'清除历史')) {
        await context.workspaceState.update(historyKey,undefined);
        if (!s.active && s.id===sid) s.reset(s.root);
      }
      return;
    }
    if (!match) return error(Error('没有找到对应的历史对话。'));
    const choice={item:match,returning};
    if (choice.returning) back.pop();
    else if (s.recordId!==choice.item.id && s.turns.length) back.push(s.recordId);
    s.reset(choice.item.root,choice.item);
    await show();
  }
  function reconnect() {
    if (rejectBusy()) return;
    const s=ensure();
    if (!s.turns.length) { s.api=''; s.model=''; }
    s.error='';
    s.shutdown(); s.connect();
  }
  async function handle(m) {
    if (!m || !workspace.isTrusted) return;
    const s=ensure();
    if (m.type==='ready') { online=true;shownSession=undefined;shownEffects=undefined;update();return; }
    if (m.session!==s.id || !online) return;
    switch (m.type) {
      case 'pasteFiles': {
        let ok=false;
        try {
          if (!Array.isArray(m.files) || !m.files.length || m.files.length>maxFiles) throw Error('请选择 1 到 6 个文件。');
          if (m.files.reduce((n,f)=>n+(f?.bytes?.byteLength || 0),0)>maxMediaBytes+maxFiles*200000)
            throw Error('附件太大，请分开发送。');
          s.attach(m.files.map(fromBytes));
          ok=true;
        } finally {
          post({type:'filesReceived',session:s.id,ok});
        }
        return;
      }
      case 'complete': {
        if (!Number.isSafeInteger(m.seq)) return;
        const items=await s.matches(m.kind,m.query);
        if (s.id===m.session) post({type:'matches',session:s.id,seq:m.seq,items});
        return;
      }
      case 'command':
      case 'send': {
        if (typeof m.text!=='string' || m.text.length>32000) return;
        const text=m.text.trim();
        const [cmd]=text.split(/\s+/);
        const arg=text.slice(cmd.length).trim();
        const key=cmd.toLowerCase();
        const ack=ok=>post({type:ok?'sent':'rejected',session:m.session,
          text:m.type==='command'?null:m.text});
        if (!s.active) {
          if (key==='/history' || key==='/resume') { ack(true);return pickHistory(arg); }
          if (key==='/attach') { ack(true);return attach('choose'); }
          if (key==='/paste') {
            ack(true);
            const clip=await vscode.env.clipboard.readText();
            if (s.id===m.session && clip) post({type:'draft',text:clip.slice(0,32000),append:true});
            return;
          }
          if (key==='/api' || key==='/model' && !s.model) {ack(true);return pickModel();}
        }
        ack(s.send(m.text,m.type==='command'));
        return;
      }
      case 'stop': s.stop();break;
      case 'answer':
        if (m.answer==='s' && s.prompt?.qid===m.qid && s.prompt?.key) {
          const choice=await window.showWarningMessage('在本工作区记住完全相同的操作？',
            {modal:true,detail:'仅匹配本项目、工具和参数。可通过命令面板中的“Apicode: 清除已记住的授权”撤销。'},'允许并记住');
          if (!choice) {post({type:'unlock',qid:m.qid});return;}
        }
        s.answer(m.qid,m.answer);break;
      case 'preview': {
        const p=s.prompt;
        if (!p?.change || p.qid!==m.qid || !p.target) return;
        const file=path.basename(p.target);
        return showDiff(p.qid,file,p.change.before,p.change.after,'Apicode · 待确认 · '+file);
      }
      case 'openChange': {
        const turn=s.turns.find(t=>t.id===m.turn);
        const changed=turn?.tools.flatMap(t=>t.files || []);
        if (!s.root || !changed?.includes(m.file) || typeof m.file!=='string') return;
        const file=path.resolve(s.root,m.file);
        const relative=path.relative(fs.realpathSync(s.root),fs.realpathSync(file));
        if (!relative || path.isAbsolute(relative) || relative==='..' || relative.startsWith('..'+path.sep)) return;
        await window.showTextDocument(Uri.file(file),{preview:true});
        break;
      }
      case 'mode':
        if (!s.active && s.root && ['agent','read'].includes(m.value)) s.send(m.value==='read'?'/mod plan':'/mod default',true);
        break;
      case 'model': if (s.ready && s.model) s.send('/model',true); else return pickModel(); break;
      case 'folder': return pickRoot();
      case 'history': return pickHistory(typeof m.key==='string'?m.key:'');
      case 'api': return pickModel();
      case 'providerModels': return providerModels(m.api);
      case 'chooseModel': return useModel(m.api,m.model);
      case 'new': if (!rejectBusy()) { s.reset(s.root); pendingFocus=true; }break;
      case 'attach': return attach('choose');
      case 'suggest':
        if (['selection','file'].includes(m.kind) && !await attach(m.kind)) return;
        post({type:'draft',text:({selection:'解释这段代码的关键逻辑和边界条件。',file:'审阅这个文件，按影响列出具体问题和修改建议。',
          project:'请先阅读项目结构，说明它的入口、核心模块和本地启动方式。'})[m.kind] || ''});
        break;
      case 'remove':
        s.attachments=s.attachments.filter(a=>a.id!==m.id); update();break;
      case 'dismiss':s.error=''; update();break;
      case 'retry':reconnect();break;
      case 'settings':await commands.executeCommand('workbench.action.openSettings','apicode.cliPath');break;
      case 'terminal': {
        const cli=resolveCli(setting());
        const terminal=window.createTerminal({name:'Apicode · 配置模型',shellPath:process.execPath,
          shellArgs:[cli],cwd:s.root || s.options.empty,env:{ELECTRON_RUN_AS_NODE:'1',NODE_OPTIONS:null,NODE_PATH:null,APICODE_NO_AUTO_UPDATE:'1'}});
        terminal.show();
        break;
      }
      case 'copy': if (typeof m.text==='string') await vscode.env.clipboard.writeText(m.text.slice(0,500000));break;
    }
  }
  const media=Uri.joinPath(context.extensionUri,'media');
  use(window.registerWebviewViewProvider('apicode.chat',{
    resolveWebviewView(next) {
      view=next; online=false;
      ensure();
      const web=next.webview;
      web.options={enableScripts:true,localResourceRoots:[media],enableCommandUris:false};
      const nonce=randomBytes(20).toString('hex');
      const resource=name=>web.asWebviewUri(Uri.joinPath(media,name)).toString();
      const listener=web.onDidReceiveMessage(m=>{if(view===next) void handle(m).catch(error);});
      next.onDidDispose(()=>{
        listener.dispose();
        if (view===next) { view=undefined;online=false; }
      });
      next.onDidChangeVisibility(()=>{if (next.visible) { shownSession=undefined; update(); }});
      web.html=fs.readFileSync(path.join(context.extensionPath,'media','chat.html'),'utf8')
        .replaceAll('{{nonce}}',nonce).replaceAll('{{source}}',web.cspSource)
        .replace('{{css}}',resource('chat.css')).replace('{{js}}',resource('chat.js'))
        .replace('{{effort}}',resource('effort.js')).replace('{{input}}',resource('input.js'))
        .replace('{{top}}',resource('top.js')).replace('{{effects}}',resource('effects.js'));
    }
  },{webviewOptions:{retainContextWhenHidden:true}}));
  const command=(name,fn)=>use(commands.registerCommand('apicode.'+name,async()=>{
    try { await fn(); } catch(e) { error(e); }
  }));
  command('openChat',show);
  command('newChat',async()=>{if (!rejectBusy()) {const s=ensure(); s.reset(s.root);await show();}});
  command('history',async()=>{ openHistory=true;await show(); });
  command('resetApprovals',async()=>{
    await context.workspaceState.update(ruleKey,undefined);
    void window.showInformationMessage('已清除本工作区中记住的 Apicode 授权。');
  });
  command('addSelection',async()=>{await attach('selection');await show();});
  command('selectModel',async()=>{
    await show();
    if (session?.ready && session.model) session.send('/model',true);
    else await pickModel();
  });
  use(workspace.onDidChangeWorkspaceFolders(()=>{
    if (!session) return;
    if (!folders().some(f=>f.uri.fsPath===session.root)) session.reset(folders()[0]?.uri.fsPath || '');
  }));
  use(workspace.onDidChangeConfiguration(e=>{
    if (e.affectsConfiguration('apicode.rememberChats') && !remember()) void context.workspaceState.update(historyKey,undefined);
    if (e.affectsConfiguration('apicode.cliPath') && session) { session.stop(false); reconnect(); }
  }));
  use({dispose(){clearTimeout(timer);session?.dispose();}});
  return {state:()=>session?.state(),handle,history,isReady:()=>online};
}
module.exports={registerChat};

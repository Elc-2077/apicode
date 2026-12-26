'use strict';
const path = require('node:path');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { resolveCli } = require('./cli');

const maxFiles = 6;
const maxChars = 48000;
const makeId = () => randomUUID();
const clipped = (s, n) => String(s || '').slice(0,n);

function launch(setting, cwd, project) {
  const cli = resolveCli(setting);
  const env = {...process.env, ELECTRON_RUN_AS_NODE:'1', APICODE_NO_AUTO_UPDATE:'1'};
  for (const key of ['NODE_OPTIONS','NODE_PATH','VSCODE_IPC_HOOK_CLI','VSCODE_INSPECTOR_OPTIONS']) delete env[key];
  return fork(path.join(__dirname,'chat-worker.js'),[cli,project?'project':'empty'],{
    cwd, env, execArgv:[], windowsHide:true, stdio:['ignore','ignore','ignore','ipc']
  });
}

function historyOf(turns) {
  let budget = 72000;
  const messages = [];
  for (const t of turns.slice(-24).reverse()) {
    if (t.status !== 'done' || !t.answer) continue;
    budget -= t.question.length+t.answer.length;
    if (budget<0) break;
    messages.unshift({role:'user',content:t.question},{role:'assistant',content:t.answer});
  }
  return messages;
}

// 历史中仅保留已完成的文字问答。附件内容、工具参数和授权请求均为会话内数据。
function archive(session) {
  const messages = historyOf(session.turns);
  if (!messages.length) return null;
  const turns = [];
  for (let i=0;i<messages.length;i+=2) {
    turns.push({id:makeId(), question:messages[i].content, answer:messages[i+1].content,
      files:[], tools:[], notes:[], status:'done'});
  }
  return {id:session.recordId, root:session.root, when:Date.now(), title:clipped(turns[0].question,70).replace(/\s+/g,' '),
    api:session.api,model:session.model,turns};
}

class ChatSession {
  constructor(options) {
    this.options = options;
    this.mode = 'agent';
    this.reset(options.root || '');
  }
  reset(root, record) {
    this.stop(false);
    this.shutdown();
    // 历史记录可以反复打开，每次都分配新的消息通道，丢弃旧视图里迟到的操作。
    this.id = makeId();
    this.recordId = record?.id || this.id;
    this.root = root;
    this.turns = record?.turns.slice() || [];
    this.attachments = [];
    this.error = '';
    this.prompt = null;
    this.replay = true;
    if (record) {
      this.api = record.api;
      this.model = record.model;
      this.mode = 'read';
    }
    this.connect();
  }
  connect() {
    if (this.worker) return;
    this.setup = '';
    this.ready = false;
    this.profiles = [];
    try {
      const w = this.worker = launch(this.options.setting(),this.root || this.options.empty,!!this.root);
      const disconnected = () => {
        if (this.worker !== w) return;
        this.shutdown();
        this.setup = 'Apicode 进程已断开，请重新连接。';
        this.finish('error',this.setup);
      };
      w.on('error',disconnected);
      w.on('exit',disconnected);
      w.on('message',m => {
        if (this.worker !== w) return;
        this.event(m);
      });
      this.startTimer = setTimeout(disconnected,15000);
    } catch (e) {
      this.setup = e.message;
    }
    this.notify();
  }
  shutdown() {
    clearTimeout(this.startTimer);
    this.pendingList?.([]);
    this.pendingList = null;
    this.ready = false;
    this.replay = true;
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    if (w.connected) w.disconnect();
    const timer = setTimeout(() => { if (w.exitCode === null && w.signalCode === null) w.kill(); },1500);
    timer.unref();
    w.once('exit',()=>clearTimeout(timer));
  }
  dispose() {
    this.disposed = true;
    this.stop();
    this.shutdown();
  }
  post(data) {
    const w = this.worker;
    if (!w?.connected) return false;
    w.send(data,err=>{
      if (err && w===this.worker) {
        this.shutdown();
        this.setup = '与 Apicode 通信失败，请重新连接。';
        this.finish('error',this.setup);
      }
    });
    return true;
  }
  notify() {
    if (!this.disposed) this.options.change?.();
  }
  state() {
    return {id:this.id,ready:this.ready,busy:!!this.active,setup:this.setup,error:this.error,
      api:this.api || '',model:this.model || '',mode:this.root ? this.mode : 'read',
      folder:this.root ? path.basename(this.root) || this.root : '',
      attachments:this.attachments.map(({id,label})=>({id,label})), turns:this.turns,
      prompt:this.prompt && {...this.prompt,target:undefined,change:!!this.prompt.change}};
  }
  listModels(api) {
    const id = makeId();
    if (this.active || !this.ready || !this.profiles.some(p=>p.name===api)) return Promise.resolve([]);
    this.pendingList?.([]);
    return new Promise(resolve => {
      const done = models => {
        clearTimeout(timer);
        if (this.pendingList === done) this.pendingList = null;
        resolve(models);
      };
      const timer = setTimeout(()=>done([]),18000);
      this.pendingList = done;
      this.listId = id;
      if (!this.post({type:'models',api,id})) done([]);
    });
  }
  select(api,model) {
    if (this.active || !this.profiles.some(p=>p.name===api) || !model) return;
    if (api===this.api && model===this.model) return;
    this.api = api;
    this.model = model;
    this.shutdown();
    this.connect();
  }
  attach(item) {
    if (!item.content?.trim()) throw Error('没有可附加的文本。');
    const rest = this.attachments.filter(a=>a.key!==item.key);
    if (rest.length >= maxFiles || rest.reduce((n,x)=>n+x.content.length,item.content.length)>maxChars)
      throw Error('每条消息最多附加 6 项，共 48000 个字符。请缩小选区。');
    this.attachments = [...rest,{...item,id:makeId()}];
    this.error = '';
    this.notify();
  }
  send(raw) {
    if (this.active || this.disposed || typeof raw!=='string' || !raw.trim()) return false;
    if (!this.ready || !this.worker?.connected || !this.model || !this.api) {
      this.error = '请先连接 Apicode 并选择模型。'; this.notify(); return false;
    }
    if (raw.length>32000) { this.error='每条消息最多 32000 个字符。';this.notify();return false; }
    const id = makeId();
    const data = {type:'run',id,mode:this.root ? this.mode : 'read',api:this.api,model:this.model,
      text:raw.trim(),files:this.attachments.map(({label,language,content})=>({file:label,language,content})),
      history:this.replay ? historyOf(this.turns) : []};
    if (!this.post(data)) { this.error='连接已中断，请重新连接。';this.notify();return false; }
    this.replay = false;
    this.error = '';
    this.active = {id, question:raw.trim(), files:this.attachments.map(f=>f.label),
      answer:'',tools:[],notes:[],status:'running'};
    this.turns.push(this.active);
    this.attachments = [];
    this.notify();
    return true;
  }
  answer(qid,value) {
    if (!this.prompt || this.prompt.qid !== qid || !this.active) return;
    const question = this.prompt;
    let answer = question.kind==='confirm' ? value === true : clipped(value,4000);
    if (answer===true && question.target && this.options.dirty?.(question.target)) {
      answer=false;
      this.active.notes.push('文件有未保存的修改，已拒绝写入。请先保存再重试。');
    }
    this.prompt = null;
    this.post({type:'answer',id:this.active.id,qid,answer});
    this.notify();
  }
  stop(reconnect=true) {
    if (!this.active) return;
    this.post({type:'cancel',id:this.active.id});
    // 作废这个进程的后续事件，下一次只恢复成对的完整问答。
    this.shutdown();
    this.finish('stopped','已停止。已执行的操作会保留。');
    if (!this.disposed && reconnect) this.connect();
  }
  finish(status,note) {
    const turn = this.active;
    this.active = null;
    this.prompt = null;
    if (turn) {
      turn.status = status;
      for (const t of turn.tools) if (t.status==='running') t.status='stopped';
      if (note && !turn.notes.includes(note)) turn.notes.push(note);
      if (status==='done') this.options.store?.(archive(this));
      if (status==='error' && this.worker) { this.shutdown(); this.connect(); }
    }
    this.notify();
  }
  event(m) {
    if (m.type==='setup' || m.type==='config') {
      clearTimeout(this.startTimer);
      this.profiles=m.profiles || [];
      const selected=this.profiles.find(p=>p.name===(this.api || m.current));
      if (selected) { this.api=selected.name; this.model=this.model || selected.model; }
      else if (this.api) { this.api=''; this.model=''; }
      this.ready = this.profiles.length>0;
      this.setup = m.text || (this.ready ? '' : '请在终端运行 apicode，添加 API 并选择模型。');
      this.notify();
      return;
    }
    if (m.type==='models') {
      if (m.id===this.listId) this.pendingList?.(m.models);
      return;
    }
    const t=this.active;
    if (!t || m.id!==t.id) return;
    switch(m.type) {
      case 'delta':
        t.answer+=m.text;
        break;
      case 'notice':
        if (m.text.trim() && t.notes.length<12) t.notes.push(m.text.trim());
        break;
      case 'tool':
        t.tools.push({call:m.call,name:m.name,detail:m.detail,args:m.args,status:'running'});
        break;
      case 'result': {
        const tool=t.tools.find(item=>item.call===m.call && item.status==='running');
        if (tool) Object.assign(tool,{status:m.ok?'done':'error',output:m.output,files:m.files});
        break;
      }
      case 'prompt':
        this.prompt=m;
        break;
      case 'error': return this.finish('error',m.text);
      case 'done':
        t.answer=m.text || t.answer;
        t.tokens=m.tokens;
        return this.finish('done',m.warning);
      default:return;
    }
    this.notify();
  }
}
module.exports={ChatSession,archive,historyOf};

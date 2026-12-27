'use strict';
const path = require('node:path');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { resolveCli } = require('./cli');

const {mergeAttachments} = require('./attachments');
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
  for (const t of turns.filter(t=>!t.command && !t.replaced).slice(-24).reverse()) {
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
    this.queue=[];this.steering=[];this.paused=false;
    this.pendingEffort='';
    this.operations=[];this.recovery=[];
    this.preferences={};
    this.sharedMode=null;
    this.mode='agent';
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
    this.pendingMatch?.([]);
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
      autoPending:!!this.root && this.sharedMode==='auto' && this.mode!=='auto',
      folder:this.root ? path.basename(this.root) || this.root : '',
      attachments:this.attachments.map(({id,label,preview,dimensions})=>({id,label,preview,dimensions})), turns:this.turns,
      commands:this.commands || [],vim:this.vim,preferences:this.preferences,
      command:this.active?.command?this.active.question.split(/\s/)[0]:'',
      queue:this.queue.map(q=>({text:clipped(q.text,150),count:q.files.length})),paused:this.paused,
      prompt:this.prompt && {...this.prompt,target:undefined,targets:undefined,key:undefined,
        canRemember:!!this.prompt.key,change:!!this.prompt.change}};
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
    const items=Array.isArray(item)?item:[item];
    this.attachments=mergeAttachments(this.attachments,items.map(f=>({...f,id:makeId()})));
    this.error = '';
    this.notify();
  }
  matches(kind,query) {
    this.pendingMatch?.([]);
    if (!this.ready || !['file','slash'].includes(kind) || typeof query!=='string' || query.length>240) return Promise.resolve([]);
    const id=this.matchId=makeId();
    return new Promise(resolve=>{
      const done=items=>{
        clearTimeout(timer);
        if (this.pendingMatch===done) this.pendingMatch=null;
        resolve(items);
      };
      const timer=setTimeout(()=>done([]),4000);
      this.pendingMatch=done;
      if (!this.post({type:'complete',id,kind,query})) done([]);
    });
  }
  local(question,answer,error=false) {
    if (this.active) this.active.notes.push(answer);
    else this.turns.push({id:makeId(),command:true,question,answer,files:[],tools:[],notes:[],status:error?'error':'done'});
    this.notify();
    return true;
  }
  send(raw,fromControl=false) {
    if (this.disposed || typeof raw!=='string' || !raw.trim()) return false;
    const text=raw.trim();
    const reject=message=>{this.error=message;this.notify();return false;};
    if (text.length>32000) return reject('每条消息最多 32000 个字符。');
    // 拖动连续松手时，子进程可能仍在持久化上一档。只保留最新选择。
    if (fromControl && this.active?.command && !this.prompt && /^\/think(?:\s|$)/i.test(this.active.question)
        && /^\/think \w+$/.test(text)) {
      this.pendingEffort=text;
      return true;
    }
    if (this.prompt || this.active?.command) return false;
    this.error='';
    const cmd=text.split(/\s+/)[0].toLowerCase(), arg=text.slice(cmd.length).trim();
    if (cmd==='/clear' && !this.active) { this.reset(this.root); return true; }
    if (cmd==='/exit') return this.local(text,'已返回对话，当前上下文保留。');
    if (cmd==='/quit' && !this.active) {
      this.shutdown();this.setup='已退出 Apicode。重新连接可继续对话。';this.notify();return true;
    }
    if (cmd==='/vim' && !this.active) {
      this.vim=!this.vim;
      return this.local(text,this.vim?'Vim 已开启，Esc 进入普通模式，i 返回插入。':'Vim 已关闭。');
    }
    if (!this.ready || !this.worker?.connected || !this.model || !this.api)
      return reject('请先连接 Apicode 并选择模型。');
    if (cmd==='/queue') {
      if (arg==='clear') {this.queue=[];this.paused=false;}
      else if (arg==='run' && this.queue.length && !this.active) {
        this.paused=false;
        return this.drain();
      } else if (arg && arg!=='run') return this.enqueue(arg);
      return this.local(text,this.queue.map((q,i)=>(i+1)+'. '+q.text.slice(0,100)).join('\n') || '队列为空');
    }
    if (cmd==='/steer') {
      if (!this.active || !arg) return reject('任务执行中用 /steer 追加要求。');
      if (this.steering.length>=20) return reject('等待处理的追加要求过多。');
      if (!this.post({type:'steer',id:this.active.id,text:arg})) return reject('连接已中断。');
      this.steering.push(arg);
      this.active.notes.push('追加要求 · '+arg);
      this.notify();return true;
    }
    if (this.active) {
      if (cmd==='/progress') return this.post({type:'progress',id:this.active.id});
      if (text.startsWith('/')) return reject('执行中可用 /progress、/steer 或 /queue。');
      return this.enqueue(text);
    }
    let question=text, edit=false;
    if (cmd==='/retry' || cmd==='/edit') {
      const last=this.turns.findLast(t=>!t.command);
      if (!last) return reject('没有可重跑的消息。');
      if (cmd==='/edit' && !arg) { this.options.draft?.(last.question); return true; }
      question=cmd==='/retry'?last.question:arg;
      edit=cmd==='/edit' && last.status==='done';
    }
    const command=cmd!=='/retry' && cmd!=='/edit' && /^(\/|#\s)/.test(text);
    const started=this.start(question,this.attachments,command,edit);
    if (started && fromControl && ['/think','/style','/mod','/model'].includes(cmd)) this.active.control=cmd;
    return started;
  }
  enqueue(text) {
    if (this.queue.length>=20) {this.error='队列已满，请先处理或清空。';this.notify();return false;}
    this.queue.push({text,files:this.attachments});
    this.attachments=[];
    this.notify();return true;
  }
  drain() {
    if (!this.queue.length || this.active || this.paused || !this.ready) return false;
    const next=this.queue.shift();
    if (this.start(next.text,next.files,false)) return true;
    this.queue.unshift(next);
    this.paused=true;this.notify();return false;
  }
  start(text,files,command,edit=false) {
    const id=makeId();
    const data={type:'run',id,mode:this.root?this.mode:'read',sharedMode:this.sharedMode,api:this.api,model:this.model,command,edit,
      text,files:files.map(({label,language,content,mime})=>({file:label,language,content,mime})),
      history:this.replay ? historyOf(this.turns) : [],recovery:this.recovery};
    if (!this.post(data)) {this.error='连接已中断，请重新连接。';this.notify();return false;}
    this.replay=false;
    this.error='';
    this.active={id,question:text,files:files.map(f=>f.label),answer:'',tools:[],notes:[],
      status:'running',command,started:Date.now()};
    if (!command) {
      if (edit) {
        const last=this.turns.findLast(t=>!t.command);
        if (last) last.replaced=true;
      }
      this.turns.push(this.active);
      if (files===this.attachments) this.attachments=[];
    } else this.commandFiles=files.map(f=>f.id);
    this.notify();return true;
  }
  answer(qid,value) {
    if (!this.prompt || this.prompt.qid!==qid || !this.active) return;
    const p=this.prompt;
    let answer;
    if (p.kind==='pick') answer=Number.isInteger(value) && p.items[value] ? value:null;
    else if (p.kind==='question') {
      const text=clipped(value,4000);
      if (p.options.length && /^\d+$/.test(text) && !p.options[Number(text)-1]) {
        this.error='请选择有效编号或输入文字。';this.notify();return;
      }
      answer=/^\d+$/.test(text) && p.options[Number(text)-1] || text;
    } else {
      answer=value===true || value==='y' || p.kind==='confirm' && !!p.key && ['a','s'].includes(value);
      if (answer && [p.target,...(p.targets || [])].some(f=>f && this.options.dirty?.(f))) {
        answer=false;
        this.active.notes.push('文件有未保存的修改，已拒绝写入。请先保存再重试。');
      }
      if (answer && value==='a') this.allowTurn=this.active.id;
      if (answer && value==='s') this.options.rememberRule?.(p.key);
    }
    this.prompt=null;
    this.post({type:'answer',id:this.active.id,qid,answer});
    this.notify();
  }
  stop(reconnect=true) {
    if (!this.active) return;
    this.post({type:'cancel',id:this.active.id});
    this.shutdown();
    this.finish('stopped','已停止。已执行的操作会保留。');
    if (!this.disposed && reconnect) this.connect();
  }
  finish(status,note) {
    const turn=this.active;
    this.active=null;
    this.allowTurn=null;
    this.prompt=null;
    const pendingEffort=this.pendingEffort;
    this.pendingEffort='';
    if (turn) {
      turn.status=status;
      turn.elapsed=Date.now()-turn.started;
      for (const t of turn.tools) if (t.status==='running') t.status='stopped';
      if (note && !turn.notes.includes(note)) turn.notes.push(note);
      if (turn.command) {
        turn.files=[];
        if (turn.answer || turn.notes.length) this.turns.push(turn);
      } else {
        if (this.steering.length) this.queue.unshift(...this.steering.splice(0).map(text=>({text,files:[]})));
        const interrupted=status!=='done' || !!turn.verification;
        if (interrupted && this.queue.length) this.paused=true;
        if (this.operations.length) {
          this.recovery.push(...this.operations.splice(0));
          turn.notes.push('有操作结果待核实，使用 /progress 查看。');
        }
        if (status==='done') this.options.store?.(archive(this));
        if (!interrupted && !this.paused) this.drain();
      }
      if (status==='error' && this.worker && !turn.command) { this.shutdown();this.connect(); }
    }
    if (pendingEffort && status==='done' && !this.disposed) this.send(pendingEffort,true);
    this.notify();
  }
  syncMode(mode) {
    if (!mode || mode===this.sharedMode) return;
    // 恢复历史时先保持只读。另一个窗口开启 auto 不能替本工作区授权。
    const restored=this.sharedMode===null && this.mode==='read';
    this.sharedMode=mode;
    if (!this.root || restored || mode==='plan') this.mode='read';
    else if (mode==='default') this.mode='agent';
  }
  event(m) {
    if (m.type==='preferences') {
      const oldMode=this.mode,oldEffort=this.preferences.effort;
      this.syncMode(m.mode);
      if (m.effort) this.preferences.effort=m.effort;
      const changes=[];
      if (this.mode!==oldMode) changes.push(this.mode==='read'?'计划模式':'逐项确认');
      if (m.effort && oldEffort!==m.effort) changes.push(m.effort);
      if (changes.length) this.options.flash?.('已同步 · '+changes.join(' · '));
      const p=this.prompt;
      if (p?.menu==='mode' || p?.menu==='effort') {
        const value=p.menu==='mode' ? ({agent:'default',read:'plan',auto:'auto'})[this.mode] : this.preferences.effort;
        p.current=p.items.findIndex(x=>x.label===value);
      }
      this.notify();
      return;
    }
    if (m.type==='setup' || m.type==='config') {
      clearTimeout(this.startTimer);
      this.syncMode(m.mode);
      this.effects=m.effects;
      this.profiles=m.profiles || [];
      this.preferences=m.preferences || {};
      this.commands=m.commands || [];
      this.vim ??= !!m.vim;
      const selected=this.profiles.find(p=>p.name===(this.api || m.current));
      if (selected) { this.api=selected.name; this.model=this.model || selected.model; }
      else if (this.api) { this.api=''; this.model=''; }
      this.ready = this.profiles.length>0;
      this.setup = m.text || (this.ready ? '' : '请在终端运行 apicode，添加 API 并选择模型。');
      this.notify();
      return;
    }
    if (m.type==='matches') {
      if (m.id===this.matchId) this.pendingMatch?.(m.items);
      return;
    }
    if (m.type==='models') {
      if (m.id===this.listId) this.pendingList?.(m.models);
      return;
    }
    const t=this.active;
    if (!t || m.id!==t.id) return;
    if (m.preferences) this.preferences=m.preferences;
    if (m.recovery) this.recovery=m.recovery;
    switch(m.type) {
      case 'command':
        t.answer=m.text;
        if (t.control && t.answer && !m.failed && !t.answer.includes('失败')) {
          const label=({'/think':'思考强度 · '+this.preferences.effort,'/model':'模型 · '+m.model,
            '/style':'表达风格 · '+this.preferences.style,
            '/mod':({read:'已切换到计划模式',auto:'已开启自动执行',agent:'已切换到逐项确认'})[m.mode]})[t.control];
          if (label) {this.options.flash?.(label);t.answer='';}
        }
        if (m.mode) {
          this.mode=m.mode;
          if (!m.failed) this.sharedMode=({agent:'default',read:'plan',auto:'auto'})[m.mode];
        }
        if (m.model) this.model=m.model;
        if (m.fork) this.recordId=makeId();
        this.finish(m.failed?'error':'done');
        return;
      case 'expanded':
        t.command=false;
        if (m.notice) t.notes.push(m.notice);
        this.attachments=this.attachments.filter(f=>!this.commandFiles.includes(f.id));
        this.turns.push(t);
        break;
      case 'operations':this.operations=m.operations;return;
      case 'steered':this.steering.splice(0,m.count);break;
      case 'reasoning':
        t.reasoning=((t.reasoning || '')+m.text).slice(0,30000);
        break;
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
        if (m.todos) this.preferences.todos=m.todos;
        const tool=t.tools.find(item=>item.call===m.call && item.status==='running');
        if (tool) Object.assign(tool,{status:m.ok?'done':'error',output:m.output,files:m.files});
        break;
      }
      case 'prompt':
        this.prompt=m;
        if (m.kind==='confirm' && m.key && (this.mode==='auto' || this.allowTurn===t.id || this.options.hasRule?.(m.key))) {
          this.answer(m.qid,true);return;
        }
        break;
      case 'error': return this.finish('error',m.text);
      case 'done':
        t.answer=m.text || t.answer;
        t.tokens=m.tokens;
        t.verification=m.verification;
        return this.finish('done',m.warning);
      default:return;
    }
    this.notify();
  }
}
module.exports={ChatSession,archive,historyOf};

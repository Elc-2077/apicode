'use strict';
// 只在单独的 Node 进程中加载用户安装的 CLI。模型配置和 SDK 对象不进入网页。
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const root = process.cwd();
const cli = path.dirname(path.dirname(process.argv[2]));
const project = process.argv[3] === 'project';
const read = ['read_file', 'list_dir', 'glob', 'grep'];
const write = ['write_file', 'edit_file', 'create_dir', 'run_tests', 'run_build', 'run_shell'];
const scan = ['list_dir', 'glob', 'grep'];
const source = file => require(path.join(cli, 'src', file));
let client, running, pending, saved, bridge, preferences, apiKeys = [];
function send(data) {
  if (process.connected) process.send(data, () => {});
}
function clean(value, limit = 6000) {
  const text = source('secrets').maskSecrets(String(value ?? ''), apiKeys);
  return text.length <= limit ? text : text.slice(0, limit) + '\n…（已截断）';
}
function profile(name) {
  return saved.apis.find(item => item.name === name);
}
function configure() {
  if (require(path.join(cli, 'package.json')).name !== 'api-code-cli' ||
      typeof source('sdk').createClient !== 'function') throw Error('CLI');
  saved = source('config').loadConfig();
  const apis = Array.isArray(saved.apis) ? saved.apis.filter(a => a?.name && a.baseUrl) : [];
  saved.apis = apis;
  apiKeys = apis.map(api => api.apiKey).filter(Boolean);
  const current = profile(process.env.APICODE_API) || profile(saved.lastApi) || apis[0];
  const profiles = apis.map(a => ({
    name: a.name,
    model: (a === current && (process.env.APICODE_MODEL || (a.name === saved.lastApi && saved.lastModel))) ||
      a.selectedModel || a.model || ''
  }));
  bridge=require('./cli-bridge').createBridge({source,root,project,clean,prompt,saved});
  saved.mode=source('modes').normalizeMode(saved.mode);
  // 旧 CLI 仍能打开侧栏。新版与终端共用监听器，仅在两轮之间更新引擎。
  if (fs.existsSync(path.join(cli,'src/cli/preferences.js'))) {
    preferences=source('cli/preferences').watchPreferences(saved,({mode,effort})=>{
      if (mode) saved.mode=mode;
      if (effort) {
        saved.reasoningEffort=effort;
        client?.engine.setReasoningEffort(effort);
      }
      send({type:'preferences',mode,effort});
    },()=>!!running && !['mode','effort'].includes(pending?.menu));
  }
  const wordmark=source('wordmark'), {SPINNER,PAL}=source('tui/dock-renderer');
  // 仅传一次 CLI 字形、色环和忙碌帧，动画时钟在网页内运行。
  const effects={rows:wordmark.plainBigRows('APICODE'),spinner:SPINNER,
    colors:Array.from({length:660},(_,i)=>wordmark.flowColor(i,0,{span:660})),
    accent:PAL.accent, idle:PAL.accent2, busy:PAL.cyan,
    animate:process.env.APICODE_NO_ANIM!=='1' && !process.env.NO_COLOR};
  send({type:'config',profiles,effects,current:current?.name || '',commands:bridge.commands,
    preferences:bridge.status(),mode:saved.mode,vim:!!saved.vim});
}

async function create(m) {
  const Engine = source('repl-agent-engine');
  // 不复用终端的免确认模式。保留用户的拒绝规则，对目录类工具另做项目边界核对。
  const permissions = source('permissions').loadRules(saved).filter(rule => rule.action !== 'allow');
  class SidebarEngine extends Engine {
    _composeMessage(text) {
      // 附件只进入本轮模型输入。任务目标和验收条件只从用户问题提取。
      const question = super._composeMessage(text);
      if (!this.files?.length) return question;
      return require('./attachments').compose(question,this.files,source('media'),this.agent.type==='anthropic');
    }
    _agentConfig() {
      const config = super._agentConfig();
      return {
        ...config, ...(project ? {} : {agentsMd:null, memory:null, memoryEnabled:false}),
        toolProfile:'full', maxParallelTools:1, autoLint:false, autoFormat:false,
        lsp:{enabled:false}, autoPlan:false, affectedTests:false, frontendCheck:false,
        permissions:[...permissions, ...[...scan,...write].map(tool => ({tool, action:'ask', pattern:null}))],
        requireReadBeforeWrite:true, allowOutsideProject:false, customTools:[], hooksEnabled:false
      };
    }
  }
  const api = profile(m.api);
  if (!api || !m.model) throw Error('CONFIG');
  const sdk = await source('sdk').createClient({
    api:m.api, model:m.model, cwd:root, EngineClass:SidebarEngine, mode:'default',
    permissionMode:'default', noHooks:true, mcp:false, skills:bridge.skills, maxSteps:40,
    savedConfig:{...saved, apis:[api], hooks:{}, customTools:[], autoMemory:false,
      allowOutsideProject:false, requireReadBeforeWrite:true}
  });
  if (m.history?.length) {
    // 已保存的消息只包含用户和助手文字，不能恢复工具调用、附加文件和授权状态。
    sdk.engine.loadMessages(m.history);
    sdk.engine.agent.taskState = source('task-state').createTaskState('');
  }
  if (m.recovery?.length) {
    const state=sdk.engine.agent.taskState ||= source('task-state').createTaskState('');
    source('task-reliability').restore(state,{operations:m.recovery});
  }
  return sdk;
}
function contained(p) {
  try {
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(path.resolve(root, p || '.')));
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
  } catch { return false; }
}
function prompt(job, detail) {
  if (job.controller.signal.aborted || pending) return Promise.resolve(null);
  return new Promise(resolve => {
    const qid = randomUUID();
    pending = {qid, resolve, menu:detail.menu};
    send({type:'prompt', id:job.id, qid, ...detail});
  });
}
// 对比内容只给扩展宿主的只读差异编辑器。等待确认期间文件若已变化，原授权作废。
function snapshot(file) {
  let cursor = file;
  for (;;) {
    try {
      const stat = fs.statSync(cursor,{bigint:true});
      if (!contained(cursor)) return null;
      const real = fs.realpathSync.native(cursor);
      if (cursor!==file) return {key:'new:'+real,before:''};
      if (!stat.isFile()) return null;
      return {key:[real,stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':'),
        before:stat.size<=1500000n ? fs.readFileSync(file,'utf8') : null};
    } catch (err) {
      if (err.code!=='ENOENT' || cursor===path.dirname(cursor)) return null;
      try { if (fs.lstatSync(cursor).isSymbolicLink()) return null; } catch {}
      cursor=path.dirname(cursor);
    }
  }
}
function compare(name,args,before) {
  if (before==null || before.includes('\u0000')) return;
  let after;
  if (name==='write_file') after=String(args.content ?? '');
  else {
    const {applyEdit,replaceLines}=source('edit-match');
    const value=String(args.new_string ?? '');
    const match=applyEdit(before,args.old_string ?? '',value,{replaceAll:!!args.replace_all});
    if (match.ok) after=match.content;
    else if (args.start_line && match.reason!=='ambiguous')
      after=replaceLines(before,args.start_line,args.end_line || args.start_line,value);
  }
  if (typeof after==='string' && after!==before && after.length<=1500000) return {before,after};
}
async function confirm(job, request) {
  const {name, args = {}, preview} = request;
  if (!project || job.controller.signal.aborted) return false;
  if (scan.includes(name)) {
    if (!contained(args.path)) return false;
    if (source('permissions').evaluatePermission(saved.permissions, name, args, {rootDir:root}).action !== 'ask') return true;
  }
  const external=name.startsWith('mcp__');
  if (job.mode==='read' && !read.includes(name)) return false;
  if (!external && ![...read,...write].includes(name)) return false;
  // 超长命令不允许只展示一部分就执行。
  const raw = String(preview || JSON.stringify(args,null,2));
  if (name.startsWith('run_') && (raw.length > 16000 || clean(raw,16000) !== raw)) {
    send({type:'notice', id:job.id, text:'命令过长或含有敏感字段，未执行。'});
    return false;
  }
  const edit = ['write_file','edit_file'].includes(name);
  if (edit && (typeof args.path!=='string' || !args.path)) return false;
  const target = edit ? path.resolve(root,args.path) : '';
  const initial = edit && snapshot(target);
  if (edit && !initial) return false;
  const change = edit ? compare(name,args,initial.before) : undefined;
  // 工作区的记住选项只匹配同一项目、同一工具和完整参数，避免生成宽泛的 CLI 权限规则。
  const policy=source('permissions').evaluatePermission(saved.permissions,name,args,{rootDir:root}).action;
  if (policy==='deny') return false;
  const key=policy==='ask' || external ? '' :
    createHash('sha256').update(JSON.stringify([root,name,args])).digest('hex');
  const result = await prompt(job,{kind:'confirm',name,preview:clean(raw,16000),target,change,key});
  if (result!==true || job.controller.signal.aborted) return false;
  if (edit) {
    const current=snapshot(target);
    if (current?.key!==initial.key || current.before!==initial.before) {
      send({type:'notice',id:job.id,text:'确认期间目标文件发生了变化，已取消写入。请重新读取并核对修改。'});
      return false;
    }
  }
  return true;
}
function fail(id, err) {
  const status = Number(err?.status);
  const text = err?.message === 'CONFIG' ? '请选择已配置的 API 和模型。'
    : status === 401 || status === 403 ? '模型服务拒绝了请求，请在 Apicode 中核对凭据和模型权限。'
    : status === 429 ? '模型服务繁忙或额度不足，请稍后重试。'
    : '请求未完成' + (Number.isInteger(status) ? '（HTTP ' + status + '）' : '') + '，请检查模型、网络和 Apicode CLI 版本。';
  send({type:'error',id,text});
}
function recovery() {
  return (client?.engine.agent.taskState?.uncertain || []).map(({name,key,at})=>({name,key,at}));
}
async function turn(m) {
  preferences?.refresh();
  // 接收消息和配置变动可能同时发生，使用最新的计划模式，绝不从磁盘授予免确认权限。
  if (m.sharedMode!==saved.mode) {
    if (saved.mode==='plan') m.mode='read';
    else if (saved.mode==='default' || m.mode==='auto') m.mode='agent';
  }
  const job = running = {id:m.id,api:m.api,mode:project && ['agent','auto'].includes(m.mode) ? m.mode : 'read',
    controller:new AbortController(),inbox:new (source('turn-inbox').TurnInbox)()};
  const post = (type, extra) => {
    if (!job.controller.signal.aborted) send({type,id:m.id,...extra});
  };
  try {
    if (!client) client = await create(m);
    if (job.controller.signal.aborted) return;
    const {engine} = client;
    const writing=job.mode!=='read';
    // 工具保持显式 ask，自动模式也要经过未保存文档检查、路径和快照复核。
    engine.setMode(writing ? 'default' : 'plan');
    if (m.command) {
      const output=await bridge.execute(job,client,m.text);
      if (!output.message) {
        post('command',{...output,preferences:bridge.status(engine),recovery:recovery()});
        return;
      }
      m.text=output.message;
      post('expanded',{notice:output.text});
    }
    if (m.edit) {
      const previous=engine.editLastUser();
      if (previous.ok) engine.agent.messages.length=previous.index;
    }
    engine.files=m.files;
    const agent = engine.agent;
    const mcpTools=writing ? (engine.getMcp()?.status() || []).flatMap(s=>(s.tools || []).map(t=>t.tool)) : [];
    agent.allowedTools = ['ask_user', ...(project ? [...read, 'todo_write','load_skill'] : []),
      ...(writing ? [...write,...mcpTools] : [])];
    agent.acceptanceGate = writing && saved.acceptanceGate !== false;
    const operations=new Set();
    function changed() {
      post('operations',{operations:[...operations],recovery:recovery()});
    }
    const res = await client.run(m.text, {
      signal:job.controller.signal,
      confirm:req => confirm(job, req),
      askUser:async req => {
        const answer = await prompt(job, {kind:'question', question:clean(req.question,500),
          options:(req.options || []).map(x => clean(x,120))});
        return typeof answer === 'string' ? answer.slice(0,4000) : '';
      },
      hasSteering:()=>job.inbox.steering.length>0,
      takeSteering:()=>{
        const extra=job.inbox.take();
        if (extra.length) post('steered',{count:extra.length});
        return extra;
      },
      onOperationStart:op=>{operations.add(op);changed();},
      onOperationEnd:op=>{operations.delete(op);changed();},
      onText:text => post('delta',{text}),
      onReasoning:text=>post('reasoning',{text:clean(text,4000)}),
      onNotice:(text,meta) => { if (!meta?.verification) post('notice',{text:clean(text,900)}); },
      onToolStart:({id,name,args}) => post('tool',{call:id, name,
        detail:clean(args?.path || args?.command || args?.pattern || '', 200),
        args:clean(JSON.stringify(args,null,2),4000)}),
      onToolResult:({id,name,result,diffs}) => post('result',{call:id,name,
        ok:!/^(\u274c|⛔|⏱|命令退出码|未执行)/.test(String(result)), output:clean(result),
        todos:bridge.status(engine).todos,
        files:(diffs || []).map(d => path.relative(root,d.path || root)).filter(Boolean)})
    });
    const check=res.verification;
    post('done',{text:res.content || '',tokens:res.usage?.totalTokens || 0,preferences:bridge.status(engine),
      recovery:recovery(),verification:check?.ok===false ? check.status || 'failed' : '',
      warning:check?.ok===false && !/待核实 ·|待验证 ·|⚠️/.test(res.content || '')
        ? clean(source('task-reliability').pendingNotice(agent.taskState) || check.reasons?.[0] || '',400) : ''});
  } catch (e) {
    if (!job.controller.signal.aborted) {
      if (m.command) post('command',{text:'命令执行失败，请检查 CLI 版本、配置和项目权限。',failed:true});
      else fail(job.id, e);
    }
  } finally {
    if (client) client.engine.files=undefined;
    pending?.resolve(null);
    pending = undefined;
    running = undefined;
    preferences?.refresh();
    if (job.controller.signal.aborted) send({type:'cancelled',id:m.id});
  }
}
function abort() {
  running?.controller.abort();
  pending?.resolve(null);
  pending = undefined;
}
process.on('message', m => {
  if (m.type === 'complete' && bridge) {
    let items=[];
    try { items=bridge.complete(client?.engine,m.kind,m.query); } catch {}
    send({type:'matches',id:m.id,items});
    return;
  }
  if (m.type==='steer' && running?.id===m.id) running.inbox.submit('/steer '+m.text,true);
  if (m.type==='progress' && running?.id===m.id)
    send({type:'notice',id:m.id,text:clean(source('task-progress').describe(client?.engine.agent.taskState))});
  if (m.type === 'run' && !running) void turn(m);
  if (m.type === 'answer' && running?.id === m.id && pending && pending.qid === m.qid) {
    pending.resolve(m.answer);
    pending = undefined;
  }
  if (m.type === 'cancel' && running?.id === m.id) abort();
  if (m.type === 'models' && !running) {
    bridge.models(m.api).then(models=>send({type:'models',id:m.id,models}));
  }
});
process.on('disconnect', () => { preferences?.close(); abort(); client?.close(); process.exit(0); });
try { configure(); }
catch { send({type:'setup',text:'无法加载 Apicode SDK，请确认用户设置中的 CLI 路径并安装 api-code-cli 1.25.9 或更高版本。'}); }

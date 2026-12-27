'use strict';
// 在 CLI 子进程中复用命令处理、参数校验、技能队列和选项列表。网页只接收显示字段及选中序号。
const { stripVTControlCharacters } = require('node:util');

function createBridge({source, root, project, clean, prompt, saved}) {
  const cli = source('cli/commands');
  const aliases = {'/reasoning':'/think','/mode':'/mod','/resume':'/history','/plugins':'/plugin','/creat':'/create'};
  const modes = source('modes').listModes();
  const levels = source('reasoning').listReasoningLevels();
  const styles = source('styles').listStyles();
  const builtin = [...cli.DOCK_SLASH_COMMANDS, {cmd:'/api',desc:'切换已配置的 API 和模型'}];
  const custom = project ? source('commands').loadCustomCommands(root)
    .filter(c=>/^\/[^\s/]+$/.test(c.command) && !builtin.some(b=>b.cmd===c.command.toLowerCase())
      && !Object.hasOwn(aliases,c.command.toLowerCase())) : [];
  const commands = builtin.concat(custom.map(c=>({cmd:c.command,desc:clean(c.description,180)})));
  const skills = project ? source('skills').discoverSkills({rootDir:root}) : [];
  const plain = (value,n) => clean(stripVTControlCharacters(String(value ?? '')),n);
  const modeId = value => ({agent:'default',read:'plan',auto:'auto'})[value] || 'plan';
  function status(engine) {
    return {
      effort:engine?.getReasoningEffort() || source('reasoning').normalizeReasoningEffort(saved.reasoningEffort),
      style:engine?.getStyle() || (source('styles').isValidStyle(saved.style) ? saved.style : 'code'),
      pendingSkills:engine?.getPendingSkills().map(s=>s.name) || [],
      totalTokens:engine?.getSessionStats().totalTokens || 0,
      todos:(engine?.getTodos() || []).slice(0,40).map(t=>({status:t.status,content:clean(t.content,180)}))
    };
  }
  function complete(engine,kind,query) {
    if (kind==='file') {
      if (!project) return [];
      return source('tui/file-completion').listFiles(root,query).map(f=>({type:'file',label:f.rel,desc:''}));
    }
    const pending=engine?.getPendingSkills().map(s=>s.name) || [];
    const loaded=engine?.getLoadedSkills() || [];
    const result=source('skill-panel').buildItems({skills:engine?.getSkills() || skills,commands,query});
    return result.items.map(({cmd,desc,skill})=>skill
      ? {type:'skill',label:skill.name,desc:pending.includes(skill.name)?'待发送':loaded.includes(skill.name)?'已在上下文':plain(skill.description,160)}
      : {type:'cmd',label:cmd,desc});
  }
  async function models(api) {
    const entry=saved.apis.find(a=>a.name===api);
    if (!entry) return [];
    try {
      const {models}=await source('api').fetchModelsForConfig(entry);
      return [...new Set(models.filter(id=>typeof id==='string' && id.trim() &&
        !/[\x00-\x1f\x7f]/.test(id) && plain(id,240)===id))].slice(0,5000);
    } catch {return [];}
  }
  async function execute(job,client,raw) {
    const {engine,config} = client;
    const memory=source('memory').parseHashMemory(raw);
    const input=memory ? '/memory add '+memory : raw.replace(/^(\S+)\s+/, '$1 ');
    const name=input.split(' ')[0], arg=input.slice(name.length).trim();
    const cmd=aliases[name.toLowerCase()] || name.toLowerCase();
    const lines=[];
    const result={};
    const print=s=>lines.push(plain(s,24000));
    const warn=s=>{ result.failed=true; print(s); };
    const currentMode=modeId(job.mode);
    function finish() {return {...result,text:lines.join('\n').trim().slice(0,60000)};}
    async function pick(items,title,current,kind='list',subtitle='') {
      if (!items.length) return null;
      const index=await prompt(job,{kind:'pick',title:plain(title,120),subtitle:plain(subtitle,140),menu:kind,
        current:items.findIndex(x=>x.id===current),
        items:items.map(x=>({label:plain(x.label || x.name || x.id,240),desc:plain(x.desc,280)}))});
      return Number.isInteger(index) ? items[index] || null : null;
    }
    const consent=async (title,preview,targets=[])=>await prompt(job,{
      kind:'action',name:title,preview:plain(preview,16000),targets
    })===true;
    // 仅显式请求的管理操作可调用 CLI 管理功能。工作区写入、全局安装和外部发布单独确认。
    const protectedCommands=['/plugin','/hub','/publish','/create','/rollback'];
    const reload=cmd==='/mcp' && /^(reload|restart|reconnect)(?:\s|$)/i.test(arg);
    const remember=cmd==='/memory' && /^add\s+/i.test(arg);
    if (!project && (protectedCommands.includes(cmd) || ['/skills','/memory','/mcp','/agents','/map'].includes(cmd))) {
      warn('请先打开项目文件夹。');return finish();
    }
    if (currentMode==='plan' && (protectedCommands.includes(cmd) || reload || remember)) {
      warn('当前是计划模式，切换到 /mod default 后再执行此操作。');return finish();
    }
    // 共享 CLI 的选项定义，但不要调用会写 config.json 的终端动作。
    if (cmd==='/think') {
      const number=/^\d+$/.test(arg);
      const choice=!arg ? await pick(levels,'思考强度',engine.getReasoningEffort(),'effort')
        : number ? levels[Number(arg)-1] : levels.find(x=>x.id===arg.toLowerCase());
      if (!choice) {
        if (arg) warn((number?'编号超出范围，可选：1-'+levels.length:'未知思考强度，可选：')+'（'+levels.map(x=>x.id).join(' / ')+'）');
        return finish();
      }
      engine.setReasoningEffort(choice.id);
      result.effort=choice.id;
      print('侧栏思考强度已设为 '+choice.id+' · '+choice.desc);
      return finish();
    }
    if (cmd==='/mod') {
      if (!project) {warn('未打开文件夹时只能对话。');return finish();}
      const choice=arg ? modes.find((m,i)=>m.id===arg.toLowerCase() || String(i+1)===arg)
        : await pick(modes,'运行模式',currentMode,'mode');
      if (!choice) {if(arg) warn('可选模式：default / auto / plan');return finish();}
      if (choice.id==='auto' && !await consent('开启自动模式？',
        '本次对话将自动允许写文件、运行命令和测试。命令可能影响工作区外的文件。只对当前侧栏对话生效，不改变终端设置。')) return finish();
      result.mode={default:'agent',plan:'read',auto:'auto'}[choice.id];
      engine.setMode(choice.id==='plan'?'plan':'default');
      print('运行模式已设为 '+choice.id);
      return finish();
    }
    if (cmd==='/help') {
      print('输入 / 搜索命令和技能，@ 补全项目文件。↑↓ 选择，Tab 补全，Enter 确认，Esc 关闭。');
      print('Shift+Enter 或 Ctrl+J 换行。执行时 Enter 排队，/steer 追加，Esc 中断。');
      print('工具确认：Y 允许 · N 拒绝 · A 本轮允许 · S 本工作区记住相同操作。');
      for (const c of commands) print(c.cmd+'  '+c.desc);
      return finish();
    }
    if (!builtin.some(c=>c.cmd===cmd)) {
      const match=custom.find(c=>c.command===name);
      if (!match) warn('未知命令 '+name+'，输入 /help 查看可用命令。');
      else result.message=source('commands').expandCommand(match,arg);
      return finish();
    }
    if (cmd==='/rollback') {
      if (arg && !/^(step-)?\d+$/.test(arg)) {warn('用法：/rollback 或 /rollback step-N');return finish();}
      const steps=engine.agent.checkpoints?.list() || [];
      const start=steps.findIndex(x=>x.id===arg || String(x.seq)===arg);
      const files=arg ? (start<0 ? [] : steps.slice(start).flatMap(x=>x.files)) : engine.listBackups().map(x=>x.path);
      if (arg && start<0) { warn('未找到 checkpoint：'+arg);return finish(); }
      if (files.length && !await consent('确认回滚？','将覆盖文件并删除新建文件，后续手动改动也会丢失。\n'+
        [...new Set(files)].join('\n'),files)) return finish();
    }
    if (['/plugin','/publish','/create'].includes(cmd) || reload || remember) {
      const detail=remember?'写入项目长期记忆':reload?'启动配置中的外部 MCP 程序'
        :cmd==='/publish'?'允许发布到 GitHub 或安装到本机'
        :cmd==='/create'?'创建项目文件并发给当前模型继续制作':'允许 CLI 加载本地插件代码并执行该管理操作';
      if (!await consent(detail,input,remember ? [source('memory').memoryPaths(root).project] : [])) return finish();
    }
    const ui={
      config, print, showInfo:print, showError:warn, drawInputLine(){}, setBusy(){}, setUiStyle(){}, setSessionUpdate(){},
      pick:async(items,hint)=>{
        const choice=await pick(items,hint.split(' · ')[0],null,'list');
        if (choice && ['uninstall','market','global','local'].includes(choice.id) &&
            !await consent('执行所选操作？',choice.label+'\n'+(choice.desc || hint))) return null;
        return choice;
      },
      pickEffort:async(items,current,meta)=>{
        const choice=await pick(items,meta.title,current,meta.kind,meta.subtitle);
        if (choice && ['install','on'].includes(choice.id) && !await consent(choice.name,choice.desc)) return null;
        return choice;
      },
      confirm:async r=>await consent(r.name,r.preview)?'y':'n'
    };
    const actions=source('cli/actions');
    const hooks={
      report:r=>cli.reportDockSkillQueue(r,ui),
      async pickStyle(){
        const x=await pick(styles.map(s=>({...s,label:[s.tag,s.name].filter(Boolean).join(' '),desc:s.summary})),
          '表达风格',engine.getStyle(),'style');
        if (x) actions.applyStyleChoice(x.id,engine,ui,config);
        return true;
      },
      async pickModel(){
        const names=await models(job.api);
        source('cli/setup').setLastModelList(names);
        if (!names.length) {
          warn('未获取到 '+job.api+' 的模型列表。请检查服务商配置或网络后重试。');
          return;
        }
        const choice=await pick(names.map(id=>({id})),'选择模型',config.model,'model',job.api);
        if (!choice || choice.id===config.model) return;
        engine.switchModel(choice.id);
        print('已切换到模型: '+choice.id);
      },
      async pickUpdate(){
        const menu=source('cli/update').createUpdateMenu(ui,config,()=>true);
        try { await menu.open(); } finally { menu.close(); }
      },
      async reloadMcp(){
        const info=await engine.reloadMcp();
        print('MCP 已连接 '+info.connected+' 个服务，共 '+info.tools+' 个工具。');
      }
    };
    const prev=engine.agent.taskState;
    if (cmd==='/model' && arg && !/^\S{1,240}$/.test(arg)) {warn('模型 ID 无效。');return finish();}
    if (cmd==='/model' && /^\d+$/.test(arg) && !source('cli/setup').getLastModelList()[Number(arg)-1]) {
      warn('请先用 /model 获取列表并选择有效编号。');return finish();
    }
    const next=await cli.handleFixedCommand(cmd+(arg?' '+arg:''),engine,ui,config,null,hooks);
    if (typeof next==='string' && next) result.message=next;
    if (cmd==='/model' || cmd==='/fork') {
      if (prev) engine.agent.taskState=prev;
      if (cmd==='/model') result.model=config.model;
      else result.fork=!result.failed;
    }
    return finish();
  }
  return {skills,models,commands:commands.map(c=>c.cmd).concat(Object.keys(aliases)),status,complete,execute};
}

module.exports={createBridge};

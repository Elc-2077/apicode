'use strict';
(() => {
  const vscode=acquireVsCodeApi();
  const el=id=>document.getElementById(id);
  const input=el('input'), thread=el('thread'), send=el('send'), modes=el('modes');
  let state, sending=false, composing=false, sticky=true, activeQuestion='', filesKey='';
  const turns=new Map();
  const post=(type,extra={})=>vscode.postMessage({type,session:state?.id,...extra});
  const node=(tag,cls,text)=>{
    const item=document.createElement(tag);
    if (cls) item.className=cls;
    if (text!=null) item.textContent=text;
    return item;
  };
  const icons={
    folder:'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18',
    down:'m6 9 6 6 6-6', close:'M6 6l12 12M6 18 18 6', add:'M5 12h14M12 5v14',
    history:'M3 5v5h5M3 10a9 9 0 1 1 1.7 7.4M12 7v5l3 2',
    new:'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M10 14l.8-3.4L18.3 3a2 2 0 0 1 2.7 2.8l-7.5 7.5-3.5.7Z',
    blocks:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    arrow:'M5 19 18 6M7 6h11v11', code:'m7 7-5 5 5 5M17 7l5 5-5 5m-3-13-4 16',
    file:'M6 3h8l5 5v13H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM14 3v6h5M9 13h6M9 17h5',
    agent:'M6 3h6v6H6zM3 16h6v5H3zM15 16h6v5h-6zM9 9v3.5M6 16v-3.5h12V16',
    book:'M12 6q-4-3-10-1v14q5-2 10 1 5-3 10-1V5q-6-2-10 1v14',
    send:'M12 20V4m-7 7 7-7 7 7',latest:'M12 4v16m-7-7 7 7 7-7',
    stop:'M6 6h12v12H6Z',copy:'M8 8h12v13H8zM5 16H3V3h12v2',
    check:'m5 12 4 4 10-10', again:'M4 10a8 8 0 1 1 1.4 7M4 4v6h6'
  };
  function paint(item,key) {
    const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const shape=document.createElementNS(ns,'path');
    shape.setAttribute('d',icons[key]);
    if (key==='stop') shape.setAttribute('fill','currentColor');
    svg.append(shape);item.replaceChildren(svg);item.dataset.icon=key;
    return item;
  }
  document.querySelectorAll('[data-icon]').forEach(i=>paint(i,i.dataset.icon));
  const icon=name=>paint(node('i'),name);
  function button(text,cls,run,title) {
    const item=node('button',cls,text);
    item.type='button';
    item.addEventListener('click',run);
    if (title) { item.title=title;item.setAttribute('aria-label',title); }
    return item;
  }
  function copy(text) {
    const i=icon('copy');
    const b=button('','square',()=>{
      post('copy',{text});paint(i,'check');setTimeout(()=>paint(i,'copy'),1250);
    },'复制');
    b.append(i);return b;
  }
  // 仅渲染常用的 Markdown。模型文本永不作为 HTML、命令或资源 URL 使用。
  function inline(parent,text) {
    const parts=text.split(/(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*)/g);
    parts.forEach((s,i)=>{
      if (i%2===0) parent.append(document.createTextNode(s));
      else if (s.startsWith('**')) parent.append(node('strong','',s.slice(2,-2)));
      else parent.append(node('code','',s.slice(1,-1)));
    });
  }
  function markdown(target,text) {
    const doc=document.createDocumentFragment();
    let block,prev='',fence='',lang='',lines=[];
    function codeBlock(){
      const code=lines.join('\n'), box=node('div','snippet'),row=node('div','row');
      row.append(node('span','',lang || 'code'),copy(code));
      box.append(row,node('pre','',code)); doc.append(box);
      fence=''; prev='';lines=[];
    }
    for(const line of text.replace(/\r\n/g,'\n').split('\n')) {
      if (fence) {
        if (line.trim()===fence) codeBlock();
        else lines.push(line);
        continue;
      }
      const start=/^\s*(\x60{3,}|~{3,})\s*(.*)$/.exec(line);
      if (start) { fence=start[1];lang=start[2].slice(0,35); continue; }
      if (!line.trim()) {prev='';continue;}
      const title=/^#{1,6}\s+/.exec(line), list=/^\s*([-*+]|\d+[.)])\s+/.exec(line);
      if (title) {
        const h=node('h'+Math.min(4,title[0].trim().length+1));
        inline(h,line.slice(title[0].length));doc.append(h);prev='';
      } else if (list) {
        const tag=/^\d/.test(list[1])?'ol':'ul';
        if (prev!==tag) {block=node(tag);doc.append(block);}
        const li=node('li');inline(li,line.slice(list[0].length));block.append(li);prev=tag;
      } else {
        const kind=line.startsWith('> ')?'blockquote':'p';
        if (prev!==kind) {block=node(kind);doc.append(block);}
        else block.append(document.createTextNode('\n'));
        inline(block,kind==='p'?line:line.slice(2));prev=kind;
      }
    }
    if (fence) codeBlock();
    target.replaceChildren(doc);
  }
  function updateSend() {
    const busy=!!state?.busy;
    send.disabled=!busy && (!input.value.trim() || sending || !state?.ready || !state.model);
    if (busy!==send.classList.contains('busy')) {
      send.classList.toggle('busy',busy);
      send.setAttribute('aria-label',busy?'停止':'发送');
      send.title=busy?'停止 (Esc)':'发送 (Enter)';
      paint(send.firstElementChild,busy?'stop':'send');
    }
  }
  function resize() {
    input.style.height='auto';
    input.style.height=Math.max(54,input.scrollHeight)+'px';
  }
  function draft(value,focus=true) {
    input.value=value;
    resize();updateSend();
    if (focus) {input.focus();input.setSelectionRange(value.length,value.length);}
  }
  function submit() {
    if (send.disabled || sending || composing || !state || state.busy) return;
    sending=true;sticky=true;updateSend();
    post('send',{text:input.value});
  }
  function toggleMode(show) {
    modes.hidden=!show;el('mode').setAttribute('aria-expanded',String(show));
    if (show) modes.querySelector('[aria-checked=true]')?.focus();
  }
  el('mode').onclick=()=>toggleMode(modes.hidden);
  document.addEventListener('pointerdown',e=>{if (!el('modeControl').contains(e.target)) toggleMode(false);});
  document.addEventListener('keydown',ev=>{
    if (!modes.hidden && ['ArrowDown','ArrowUp'].includes(ev.key)) {
      ev.preventDefault();
      const next=modes.querySelector('button:not(:focus)');next?.focus();
    }
    if (ev.key==='Escape' && !ev.isComposing) {
      if (!modes.hidden) { toggleMode(false);el('mode').focus(); }
      else if (state?.busy) post('stop');
      else input.focus();
    }
  });
  for (const b of modes.querySelectorAll('button')) b.onclick=()=>{
    post('mode',{value:b.dataset.mode});toggleMode(false);input.focus();
  };
  for (const key of ['folder','history','new','attach','model','retry','settings','terminal','dismiss']) el(key).onclick=()=>post(key);
  for (const b of document.querySelectorAll('[data-suggest]')) b.onclick=()=>post('suggest',{kind:b.dataset.suggest});
  input.addEventListener('input',()=>{resize();updateSend();});
  input.addEventListener('compositionstart',()=>{composing=true;});
  input.addEventListener('compositionend',()=>{composing=false;});
  input.addEventListener('keydown',ev=>{
    if (ev.key==='Enter' && !ev.shiftKey && !ev.isComposing && !composing && ev.keyCode!==229) {
      ev.preventDefault();submit();
    }
  });
  send.onclick=()=>state?.busy?post('stop'):submit();
  function toEnd() {
    sticky=true;
    thread.scrollTop=thread.scrollHeight;
    el('latest').hidden=true;
  }
  thread.addEventListener('scroll',()=>{
    sticky=thread.scrollHeight-thread.clientHeight-thread.scrollTop<42;
    el('latest').hidden=sticky || !state?.turns.length;
  });
  el('latest').onclick=toEnd;
  window.addEventListener('resize',()=>{resize();if(sticky)toEnd();});
  function chip(label,id) {
    const tag=id ? button('','chip',()=>post('remove',{id}),'移除 '+label) : node('span','chip');
    tag.append(icon('file'),node('span','',label));
    if (id) tag.append(icon('close'));
    return tag;
  }
  function newTurn(t) {
    const section=node('article','turn');
    const attached=node('div','attached');
    t.files.forEach(f=>attached.append(chip(f)));
    if (t.files.length) section.append(attached);
    const user=node('div','user',t.question);
    const assistant=node('div','assistant'),tools=node('div','tools'), body=node('div','body');
    const notes=node('div','notes'),meta=node('div','meta');
    assistant.append(tools,body,notes,meta);
    section.append(user,assistant);
    el('turns').append(section);
    return {section,tools,body,notes,meta,items:[]};
  }
  function showTools(ui,t) {
    if (!t.tools.length) return;
    if (!ui.group) {
      ui.group=node('details');ui.title=node('summary');
      ui.group.append(ui.title);ui.tools.append(ui.group);
    }
    const errors=t.tools.filter(x=>x.status==='error').length;
    ui.title.textContent=t.tools.length+' 项操作'+(errors?' · '+errors+' 项未完成':'');
    t.tools.forEach((tool,i)=>{
      if (!ui.items[i]) {
        const d=node('details'),title=node('summary'),flag=node('span');
        const label=node('span','',(toolNames[tool.name] || tool.name)+(tool.detail?'  '+tool.detail:''));
        label.title=label.textContent;
        title.append(flag,label);
        const pre=node('pre','',tool.args);
        d.append(title,pre);ui.group.append(d);ui.items[i]={flag,pre};
      }
      const {flag,pre}=ui.items[i];
      if (flag.className===tool.status) return;
      flag.textContent=({running:'…',done:'✓',error:'!',stopped:'–'})[tool.status];
      flag.className=tool.status;
      pre.textContent=tool.args+(tool.output?'\n\n'+tool.output:'');
    });
  }
  function renderTurn(t) {
    if (!turns.has(t.id)) turns.set(t.id,newTurn(t));
    const ui=turns.get(t.id);
    if (ui.ended) return;
    if (t.answer!==ui.answer) {
      ui.answer=t.answer;
      markdown(ui.body,t.answer);
    }
    showTools(ui,t);
    if (t.notes.length!==ui.count || t.status!=='running') {
      ui.count=t.notes.length;
      ui.notes.replaceChildren(...t.notes.filter(n=>n && !t.answer.includes(n)).map(n=>node('p','',n)));
    }
    if (t.status!=='running') {
      ui.ended=true;ui.section.classList.add(t.status);
      const files=new Set(t.tools.flatMap(tool=>tool.files || []));
      for (const file of files) {
        const link=button('','changed',()=>post('openChange',{turn:t.id,file}),'打开改动文件 '+file);
        link.append(icon('file'),node('span','',file));ui.tools.append(link);
      }
      if (t.answer) ui.meta.append(copy(t.answer));
      if (t.status==='error' || t.status==='stopped') {
        const b=button('重新编辑','again',()=>draft(t.question),'将问题放回输入框，附件请重新添加');
        b.prepend(icon('again'));ui.meta.append(b);
      }
      if (t.tokens) ui.meta.append(node('span','',t.tokens.toLocaleString()+' tokens'));
    }
  }
  const toolNames={edit_file:'修改文件',write_file:'写入文件',create_dir:'创建目录',run_build:'构建项目',
    run_tests:'运行测试',run_shell:'执行命令',read_file:'读取文件',list_dir:'查看目录',glob:'查找文件',grep:'搜索内容',
    ask_user:'询问用户',todo_write:'更新任务清单'};
  function renderPrompt(p) {
    const host=el('approval');
    if ((p?.qid || '')===activeQuestion) return;
    activeQuestion=p?.qid || '';host.hidden=!p;host.replaceChildren();
    if (!p) return;
    const row=node('div','actions');
    function respond(answer) {
      host.querySelectorAll('button,input').forEach(el=>{el.disabled=true;});
      post('answer',{qid:p.qid,answer});input.focus();
    }
    if (p.kind==='confirm') {
      host.append(node('strong','','允许'+(toolNames[p.name] || p.name)+'？'),node('pre','',p.preview));
      if (p.change) row.append(button('查看差异','diff',()=>post('preview',{qid:p.qid})));
      row.append(button('拒绝','',()=>respond(false)),button('仅允许这次','primary',()=>respond(true)));
    } else {
      host.append(node('strong','',p.question));
      const opts=node('div','options');
      for (const item of p.options) opts.append(button(item,'',()=>respond(item)));
      const field=node('input');field.maxLength=4000;field.placeholder='输入补充说明';
      const reply=()=>{if(field.value.trim())respond(field.value.trim());};
      field.onkeydown=e=>{if(e.key==='Enter' && !e.isComposing)reply();};
      host.append(opts,field);row.append(button('跳过','',()=>respond('')),button('回答','primary',reply));
    }
    host.append(row);
  }
  function render(next) {
    const fresh=state?.id!==next.id;
    const wasBusy=state?.busy;
    state=next;
    if (fresh) {
      turns.clear();el('turns').replaceChildren();draft('',false);
      sticky=true;toggleMode(false);sending=false;
    }
    if (!state.busy) sending=false;
    el('project').textContent=state.folder || '打开文件夹';
    el('folder').title=state.folder || '选择工作目录';
    el('welcome').hidden=!!state.turns.length;
    el('projectAction').hidden=!state.folder;
    state.turns.forEach(renderTurn);
    el('setup').hidden=!state.setup;
    el('setupText').textContent=state.setup;
    el('terminal').hidden=!state.setup?.includes('添加 API');
    el('error').hidden=!state.error;
    el('error').firstElementChild.textContent=state.error;
    el('model').querySelector('span').textContent=state.model || (state.ready?'选择模型':state.setup?'未连接':'正在连接…');
    el('model').title=[state.api,state.model].filter(Boolean).join(' · ') || '选择对话模型';
    const key=state.attachments.map(a=>a.id).join();
    if (key!==filesKey) {
      filesKey=key;
      el('files').replaceChildren(...state.attachments.map(f=>chip(f.label,f.id)));
      el('files').hidden=!state.attachments.length;
    }
    const isAgent=state.mode==='agent';
    el('mode').querySelector('span').textContent=state.folder ? (isAgent?'智能体':'只读') : '仅对话';
    paint(el('mode').firstElementChild,isAgent?'agent':'book');
    el('mode').title=isAgent?'修改文件和运行命令前确认':'只能查阅项目，不能写文件或执行命令';
    el('mode').disabled=state.busy || !state.folder;
    for(const b of modes.querySelectorAll('button')) b.setAttribute('aria-checked',String(b.dataset.mode===state.mode));
    for(const k of ['folder','new','history','model']) el(k).disabled=state.busy;
    input.placeholder=state.busy?'可以先写下一个问题…':isAgent?'询问代码，或描述要做的改动…':'输入问题…';
    el('hint').textContent=state.busy?'Esc 停止':isAgent?'改动前确认':'Shift + Enter 换行';
    const last=state.turns[state.turns.length-1];
    const tool=last?.tools.find(t=>t.status==='running');
    el('progress').hidden=!state.busy || !!state.prompt;
    el('progress').lastElementChild.textContent=tool ? (toolNames[tool.name] || tool.name)+'…' : last?.answer?'正在回复…':'正在思考…';
    renderPrompt(state.prompt);
    updateSend();
    if (sticky || fresh || !wasBusy && state.busy) toEnd();
  }
  window.addEventListener('message',event=>{
    const m=event.data;
    if (m.type==='state') {
      if (m.offset) {
        if (m.data.id!==state?.id || state.turns.length<m.offset) return post('ready');
        m.data.turns=state.turns.slice(0,m.offset).concat(m.data.turns);
      }
      render(m.data);
    }
    if (m.type==='focus') input.focus();
    if (m.type==='draft' && typeof m.text==='string') draft(input.value.trim() ? input.value : m.text);
    if (m.type==='sent' && m.session===state?.id) {
      sending=false;
      if (input.value===m.text) draft(''); else updateSend();
    }
  });
  post('ready');
})();

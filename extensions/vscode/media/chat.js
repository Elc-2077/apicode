'use strict';
(() => {
  const vscode=acquireVsCodeApi();
  const el=id=>document.getElementById(id);
  const input=el('input'), thread=el('thread'), send=el('send');
  let state, sending=false, sticky=true, activeQuestion='', filesKey='';
  const turns=new Map();
  let reading=0, sendAfterRead=null;
  const flash=node('div','flash');
  flash.setAttribute('role','status');
  flash.hidden=true;
  el('dock').prepend(flash);
  let flashTimer;
  const post=(type,extra={})=>vscode.postMessage({type,session:state?.id,...extra});
  function node(tag,cls,text) {
    const item=document.createElement(tag);
    if (cls) item.className=cls;
    if (text!=null) item.textContent=text;
    return item;
  }
  const icons={
    folder:'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18',
    down:'m6 9 6 6 6-6', close:'M6 6l12 12M6 18 18 6', add:'M5 12h14M12 5v14',
    history:'M3 5v5h5M3 10a9 9 0 1 1 1.7 7.4M12 7v5l3 2',
    new:'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M10 14l.8-3.4L18.3 3a2 2 0 0 1 2.7 2.8l-7.5 7.5-3.5.7Z',
    blocks:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    arrow:'M5 19 18 6M7 6h11v11', code:'m7 7-5 5 5 5M17 7l5 5-5 5m-3-13-4 16',
    file:'M6 3h8l5 5v13H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM14 3v6h5M9 13h6M9 17h5',
    server:'M4 4h16v6H4zM4 14h16v6H4zM7 7h1M7 17h1',
    power:'M12 3v9M6 6a9 9 0 1 0 12 0',
    effort:'M4 19v-3m5 3v-7m5 7V8m5 11V4',
    auto:'M13 2 4 14h7l-1 8 10-13h-8l1-7Z',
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
    const busy=!!state?.busy && state?.prompt?.kind!=='pick';
    send.disabled=!!state?.prompt || !busy && (!input.value.trim() || sending || !!reading || !state?.ready || !state.model);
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
    if (!input.value.trim() || sending || !state?.ready || state.command || state.prompt) return;
    if (reading) {sendAfterRead=input.value;return;}
    controls.hide();
    sending=true;sticky=true;updateSend();
    post('send',{text:input.value});
  }
  const controls=bindComposer({el,node,icon,post,draft,submit,getState:()=>state,resize,updateSend});
  const compose=input.closest('.compose');
  function received(ok) {
    if (!ok) sendAfterRead=null;
    reading=Math.max(0,reading-1);
    el('reading').hidden=!reading;
    updateSend();
    if (!reading && sendAfterRead!==null) {
      const text=sendAfterRead;
      sendAfterRead=null;
      if (text===input.value) submit();
    }
  }
  async function readFile(file) {
    const item={name:file.name,bytes:await file.arrayBuffer()};
    if (/^image\/(png|jpeg|gif|webp)$/i.test(file.type)) {
      let bitmap;
      try {
        bitmap=await createImageBitmap(file);
        item.width=bitmap.width;item.height=bitmap.height;
        const canvas=node('canvas');
        const scale=Math.min(1,42/Math.max(bitmap.width,bitmap.height));
        canvas.width=Math.max(1,Math.round(bitmap.width*scale));
        canvas.height=Math.max(1,Math.round(bitmap.height*scale));
        canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
        item.preview=canvas.toDataURL('image/png');
      } catch { /* 缩略图失败不影响宿主校验原文件。 */ }
      finally { bitmap?.close(); }
    }
    return item;
  }
  async function addFiles(transfer) {
    const files=Array.from(transfer.files || []);
    if (!files.length) for (const item of transfer.items || []) {
      if (item.kind==='file') files.push(item.getAsFile());
    }
    const session=state?.id;
    if (!session) return;
    reading++;el('reading').hidden=false;updateSend();input.focus();
    try {
      if (!files.length || files.some(f=>!f)) throw Error('未读到文件，请用 + 选择。');
      if (files.length>6 || files.some(f=>f.size>5*1024*1024)) throw Error('最多附加 6 项，每项不超过 5 MiB。');
      const items=[];
      for (const file of files) items.push(await readFile(file));
      if (state?.id===session) post('pasteFiles',{files:items});
    } catch (err) {
      if (state?.id!==session) return;
      received(false);
      clearTimeout(flashTimer);
      flash.textContent=err.message || '无法读取附件，请用 + 选择。';
      flash.hidden=false;
      flashTimer=setTimeout(()=>{flash.hidden=true;},3500);
    }
  }
  const hasFiles=data=>data && (data.files?.length || Array.from(data.types || []).includes('Files'));
  input.addEventListener('paste',e=>{
    if (!hasFiles(e.clipboardData)) return;
    e.preventDefault();void addFiles(e.clipboardData);
  });
  compose.addEventListener('dragover',e=>{
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();e.dataTransfer.dropEffect='copy';compose.classList.add('dropping');
  });
  compose.addEventListener('dragleave',e=>{if (!compose.contains(e.relatedTarget)) compose.classList.remove('dropping');});
  compose.addEventListener('drop',e=>{
    compose.classList.remove('dropping');
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();void addFiles(e.dataTransfer);
  });
  el('syncAuto').onclick=()=>controls.command('/mod auto');
  const topMenu=bindTopMenu({el,node,post});
  const effects=bindEffects(el);
  for (const key of ['folder','new','attach','retry','settings','terminal','dismiss']) el(key).onclick=()=>post(key);
  for (const b of document.querySelectorAll('[data-suggest]')) b.onclick=()=>post('suggest',{kind:b.dataset.suggest});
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
  function chip(label,id,preview,dimensions) {
    const tag=id ? button('','chip',()=>post('remove',{id}),'移除 '+label) : node('span','chip');
    if (preview) {
      const img=node('img');img.src=preview;img.alt='';tag.append(img);
    } else tag.append(icon('file'));
    tag.append(node('span','',label));
    if (dimensions) tag.append(node('small','',dimensions));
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
    const reasoning=node('details','reasoning');
    reasoning.hidden=true;
    reasoning.append(node('summary','','思考过程'),node('pre'));
    assistant.append(reasoning,tools,body,notes,meta);
    if (t.command) section.classList.add('command');
    section.append(user,assistant);
    el('turns').append(section);
    return {section,tools,body,notes,meta,reasoning,items:[]};
  }
  function showTools(ui,t) {
    if (!t.tools.length) return;
    if (!ui.group) {
      ui.group=node('details');ui.title=node('summary');
      ui.group.append(ui.title);ui.tools.append(ui.group);
    }
    const errors=t.tools.filter(x=>x.status==='error').length;
    const busy=t.tools.filter(x=>x.status==='running').length;
    ui.title.textContent='run '+t.tools.length+' shell…'+(errors?' · '+errors+' 项异常':'')+(busy?' · '+busy+' 执行中':'');
    t.tools.forEach((tool,i)=>{
      if (!ui.items[i]) {
        const d=node('details'),title=node('summary'),flag=node('span');
        const label=node('span','',tool.name+(tool.detail?'  '+tool.detail:''));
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
      if (t.command) ui.body.textContent=t.answer;
      else markdown(ui.body,t.answer);
    }
    if (t.reasoning && ui.reasoningText!==t.reasoning) {
      ui.reasoning.hidden=false;ui.reasoningText=t.reasoning;
      ui.reasoning.lastElementChild.textContent=t.reasoning;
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
      if (!t.command && t.elapsed) {
        const status=t.status==='stopped'?'已中断':t.status==='error'?'请求未完成':
          ({pending:'待核实',failed:'检查未通过',unverified:'待验证',stopped:'已停止'})[t.verification] || '已完成';
        ui.meta.append(node('span','duration','✻ '+status+' · '+(t.elapsed/1000).toFixed(1)+'s'));
      }
      if (t.answer && (!t.command || t.answer.length>100)) ui.meta.append(copy(t.answer));
      if (t.status==='error' && t.command && t.question.toLowerCase()==='/model') {
        ui.meta.append(button('重新获取','again',()=>{if(!state.busy) controls.command('/model');}));
      } else if (t.status==='error' || t.status==='stopped') {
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
    const hadPrompt=!!activeQuestion;
    activeQuestion=p?.qid || '';
    host.hidden=!p || p.kind==='pick';host.replaceChildren();
    const kept=controls.selectPrompt(p);
    if (!p) {if(hadPrompt && !kept) input.focus();return;}
    if (p.kind==='pick') return;
    const row=node('div','actions');
    function respond(answer) {
      host.querySelectorAll('button,input').forEach(b=>{b.disabled=true;});
      post('answer',{qid:p.qid,answer});
    }
    if (p.kind!=='question') {
      const action=p.kind==='action';
      host.append(node('strong','',action?p.name:'允许'+(toolNames[p.name] || p.name)+'？'),node('pre','',p.preview));
      if (p.change) host.append(button('查看差异','diff',()=>post('preview',{qid:p.qid})));
      const choices=[['y',action?'确认':'允许一次'],['n',action?'取消':'拒绝']];
      if (p.canRemember) choices.push(['a','本轮允许'],['s','记住此项']);
      for (const [key,label] of choices) {
        const b=button(label,key==='y'?'primary':'',()=>respond(key),
          ({a:'允许本轮后续操作，不影响排队的下一条消息',s:'本工作区仅记住相同工具和参数'})[key]);
        b.dataset.answer=key;b.prepend(node('kbd','',key.toUpperCase()));row.append(b);
      }
      host.append(row);
      // 正在撰写下一条消息时不抢走键盘焦点。管理操作默认落在取消上。
      if (!input.value && document.hasFocus()) row.children[action?1:0].focus({preventScroll:true});
    } else {
      host.append(node('strong','',p.question));
      const opts=node('div','options');
      for (const [i,item] of p.options.entries()) opts.append(button((i+1)+'. '+item,'',()=>respond(item)));
      const field=node('input');field.maxLength=4000;field.placeholder=p.options.length?'输入编号或文字':'输入内容';
      const reply=()=>{
        const text=field.value.trim();
        if (!text) return;
        if (p.options.length && /^\d+$/.test(text) && !p.options[Number(text)-1]) {
          field.setCustomValidity('请选择有效编号或输入文字');field.reportValidity();return;
        }
        respond(text);
      };
      field.oninput=()=>field.setCustomValidity('');
      field.onkeydown=e=>{if(e.key==='Enter' && !e.isComposing){e.preventDefault();reply();}};
      host.append(opts,field);row.append(button('跳过','',()=>respond('')),button('回答','primary',reply));
      host.append(row);
      if (document.hasFocus()) field.focus({preventScroll:true});
    }
  }
  let queueKey='',tasksKey='';
  function renderExtras(state) {
    const queue=el('pending'),tasks=el('tasks');
    const {pendingSkills=[],todos=[]}=state.preferences;
    const key=JSON.stringify([state.queue,state.paused,state.busy,pendingSkills]);
    if (queueKey!==key) {
      queueKey=key;queue.replaceChildren();
      for (const name of pendingSkills) queue.append(node('span','chip','技能 · '+name));
      if (state.queue.length) {
        const label=(state.paused?'已暂停':'待发送')+' · '+state.queue.length;
        const summary=node('span','queued',label+'  '+state.queue[0].text);
        summary.title=state.queue.map((x,i)=>(i+1)+'. '+x.text+(x.count?' · '+x.count+' 个附件':'')).join('\n');
        queue.append(summary);
        if (!state.busy) queue.append(button('继续','',()=>controls.command('/queue run')));
        queue.append(button('清空','',()=>controls.command('/queue clear')));
      }
      queue.hidden=!queue.children.length;
    }
    if (tasksKey!==JSON.stringify(todos)) {
      tasksKey=JSON.stringify(todos);
      tasks.hidden=!todos.length;
      tasks.firstElementChild.textContent='任务清单 · '+todos.filter(t=>t.status==='completed').length+' / '+todos.length;
      tasks.lastElementChild.replaceChildren(...todos.map(t=>node('div',t.status,
        (t.status==='completed'?'✓ ':t.status==='in_progress'?'◉ ':'○ ')+t.content)));
    }
  }
  function render(next) {
    const fresh=state?.id!==next.id;
    const wasBusy=state?.busy;
    state=next;
    if (fresh) {
      reading=0;sendAfterRead=null;el('reading').hidden=true;
      turns.clear();el('turns').replaceChildren();draft('',false);
      sticky=true;controls.reset(state);sending=false;
    }
    if (!state.busy) sending=false;
    if (!state.vim || !el('hint').textContent) controls.setNormal(false);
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
    el('model').title='选择模型 (/model) · '+[state.api,state.model].filter(Boolean).join(' · ');
    const key=state.attachments.map(a=>a.id).join();
    if (key!==filesKey) {
      filesKey=key;
      el('files').replaceChildren(...state.attachments.map(f=>chip(f.label,f.id,f.preview,f.dimensions)));
      el('files').hidden=!state.attachments.length;
    }
    const {effort='off',style='code',totalTokens=0}=state.preferences;
    const mode=({agent:['逐项确认','default','agent'],read:['计划模式','plan','book'],auto:['自动执行','auto','auto']})[state.mode];
    el('mode').querySelector('span').textContent=state.folder?mode[0]:'仅对话';
    if (el('mode').firstElementChild.dataset.icon!==mode[2]) paint(el('mode').firstElementChild,mode[2]);
    el('mode').dataset.mode=state.mode;
    el('syncAuto').hidden=!state.autoPending || state.busy || !state.ready;
    el('mode').title='点击切换运行模式 · '+mode[1]+' (/mod)';
    el('mode').setAttribute('aria-label','切换运行模式 (/mod) · '+mode[0]);
    el('effort').querySelector('span').textContent=effortNames[effort] || effort;
    el('effort').title='思考强度 · '+effort+' (/think)';
    el('effort').setAttribute('aria-label',el('effort').title);
    el('effort').dataset.effort=effort;
    el('style').querySelector('span').textContent=({code:'代码风格',neko:'猫娘风格'})[style] || style;
    el('context').querySelector('span').textContent=totalTokens ? (totalTokens>=1000?(totalTokens/1000).toFixed(1)+'k':totalTokens)+' tokens' : '上下文';
    el('context').title='会话累计 '+totalTokens.toLocaleString()+' tokens · 查看上下文 (/context)';
    for(const k of ['folder','new','history','model','style','effort','context','mode']) {
      const picking=state.prompt?.kind==='pick' && ['/model','/mod','/think','/style'].includes(state.command);
      el(k).disabled=(state.busy && !(picking && ['model','style','effort','context','mode'].includes(k))) || (!state.ready && !['folder','new','history','model'].includes(k)) || k==='mode' && !state.folder;
    }
    el('api').disabled=state.busy || !state.ready;
    el('api').querySelector('span').textContent=state.api || '服务商';
    el('api').title='更换服务商 (/api) · '+(state.api || '未选择');
    if (fresh || state.busy) topMenu.close();
    el('commands').disabled=!state.ready || state.prompt?.kind!=='pick' && (!!state.prompt || !!state.command);
    input.placeholder=state.busy && !state.command?'Enter 排队 · /steer 追加 · Esc 停止':'描述任务，@ 引用文件，/ 使用命令';
    const last=state.turns[state.turns.length-1];
    const tool=last?.tools.find(t=>t.status==='running');
    el('progress').hidden=!state.busy || !!state.prompt;
    effects.update(!el('progress').hidden, last?.status==='running' ? last.started : 0);
    el('progress').lastElementChild.textContent=state.command ? (state.command==='/model'?'正在获取模型…':'正在处理 '+state.command+'…')
      :tool ? (toolNames[tool.name] || tool.name)+'…' : last?.answer?'正在回复…':'正在思考…';
    renderExtras(state);
    if (fresh || state.prompt || state.busy && !state.command) flash.hidden=true;
    renderPrompt(state.prompt);
    controls.refresh(state);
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
    if (m.type==='effects') effects.start(m.data);
    if (m.type==='focus') input.focus();
    if (m.type==='top' && m.session===state?.id && !state.busy) topMenu.open(m);
    if (m.type==='filesReceived' && m.session===state?.id) received(m.ok);
    if (m.type==='flash' && m.session===state?.id) {
      clearTimeout(flashTimer);
      flash.textContent=m.text;flash.hidden=false;
      flashTimer=setTimeout(()=>{flash.hidden=true;},1800);
    }
    if (m.type==='matches') controls.matches(m);
    if (m.type==='unlock' && activeQuestion===m.qid)
      el('approval').querySelectorAll('button,input').forEach(b=>{b.disabled=false;});
    if (m.type==='rejected' && m.session===state?.id) {sending=false;updateSend();}
    if (m.type==='draft' && typeof m.text==='string')
      draft(m.replace ? m.text : m.append ? (input.value+m.text).slice(0,32000) : (input.value.trim() || m.text));
    if (m.type==='sent' && m.session===state?.id) {
      sending=false;
      controls.remember(m.text);
      if (input.value===m.text) draft(''); else updateSend();
    }
  });
  post('ready');
})();

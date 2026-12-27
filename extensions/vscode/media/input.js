'use strict';
// 命令补全、文件补全和二级选择共用一份键盘/鼠标逻辑。选择器不借用消息草稿。
function bindComposer({el,node,icon,post,draft,submit,getState,resize,updateSend}) {
  const input=el('input'),panel=el('palette'),list=el('choices'),search=el('filter');
  let seq=0,menu,request,history=[],cursor=-1,scratch='',normal=false,operator='',ime=false;
  panel.tabIndex=-1;
  let nextControl='',submitAfterClose='';
  const shortcuts={mode:'/mod',effort:'/think',model:'/model',style:'/style',context:'/context',commands:'/'};
  const compactLabels={
    mode:[['逐项确认','允许后再写文件或运行命令'],['自动执行','本次对话自动允许写入和命令'],['计划模式','只读分析，给出实施计划']]
  };
  const isComposing=e=>ime || e.isComposing || e.keyCode===229;
  const compact=kind=>['effort','mode','update'].includes(kind);
  const slider=bindEffortSlider(el,i=>{menu.selected=i;},commitEffort);
  // 首次松手答复 CLI 的选择请求。弹层继续显示，之后的调整直接走同一个 /think 命令。
  function commitEffort(index) {
    if (menu?.kind!=='effort' || !menu.items[index]) return;
    const value=menu.items[index].label;
    if (menu.qid) {
      post('answer',{qid:menu.qid,answer:index});
      menu.qid=null;
      menu.live=true;
    } else if (index!==menu.current) {
      post('command',{text:'/think '+value});
    }
    menu.current=index;
  }
  const setActive=(index,scroll=true)=>{
    if (!menu?.items.length) return;
    const i=Math.max(0,Math.min(menu.items.length-1,index));
    if (menu.kind==='effort') return slider.preview(i);
    if (menu.kind==='mode') el('modeDetail').textContent=compactLabels.mode[i]?.[1] || menu.items[i].desc;
    const old=list.children[menu.selected];
    old?.classList.remove('selected');
    menu.selected=i;
    const row=list.children[i];
    row.classList.add('selected');
    if (scroll) row.scrollIntoView({block:'nearest'});
    const field=search.hidden?input:search;
    field.setAttribute('aria-activedescendant',row.id);
    el('counter').textContent=(i+1)+' / '+menu.items.length;
  };
  function hide() {
    if (menu?.kind==='effort') slider.stop();
    seq++;request=null;menu=null;
    panel.hidden=true;
    list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    search.removeAttribute('aria-activedescendant');
    document.querySelectorAll('[aria-haspopup]').forEach(b=>b.setAttribute('aria-expanded','false'));
  }
  function close(focus=true) {
    if (menu?.qid) post('answer',{qid:menu.qid,answer:null});
    hide();if(focus) input.focus();
  }
  function command(text) {
    hide();
    post('command',{text});
    input.focus();
  }
  function accept(index=menu?.selected,fillOnly=false) {
    const x=menu?.items[index];
    if (!x) return;
    if (menu.kind==='effort') {
      commitEffort(index);hide();input.focus();return;
    }
    const {qid,at,launcher}=menu;
    hide();
    if (qid) post('answer',{qid,answer:x.index});
    else if (x.type==='file') {
      input.setRangeText('@'+x.label+' ',at.start,at.end,'end');resize();updateSend();
    } else if (x.type==='skill') {
      if (!launcher) draft('');
      command('/skills '+x.label);
    } else if (!fillOnly && ['/mod','/think','/model','/style'].includes(x.label)) {
      if (!launcher) draft('');
      command(x.label);
    } else if (launcher) {
      if (['/edit','/create','/resolve','/steer'].includes(x.label)) draft(x.label+' '+input.value);
      else command(x.label);
    } else draft(x.label);
    input.focus();
  }
  function populate(filter='') {
    const term=filter.trim().toLowerCase();
    menu.items=term ? menu.all.filter(x=>(x.label+' '+x.desc).toLowerCase().includes(term)) : menu.all;
    const fragment=document.createDocumentFragment();
    const selected=menu.items.findIndex(x=>x.index===menu.current);
    menu.selected=-1;
    for (const [i,x] of menu.items.entries()) {
      const row=node('button','option');
      row.tabIndex=-1;
      row.type='button';row.id='option-'+i;row.setAttribute('role','option');
      row.setAttribute('aria-selected',String(x.index===menu.current));
      if (menu.kind==='mode') {
        row.dataset.mode=x.label;
        row.append(icon(['agent','auto','book'][i]));
      } else if (menu.qid && i<9 && !term) row.append(node('kbd','',String(i+1)));
      else if (x.type==='skill') row.append(node('small','kind','技能'));
      const copy=node('span','description');
      const short=compactLabels[menu.kind]?.[x.index];
      copy.append(node('b','',short ? short[0] : x.label));
      if (x.desc) copy.append(node('small','',short ? x.label : x.desc));
      row.title=x.label+(x.desc?' · '+x.desc:'');
      row.append(copy);
      if (menu.kind!=='mode' && x.index===menu.current) row.append(node('span','chosen','✓'));
      row.onpointermove=()=>{if (menu && menu.selected!==i) setActive(i,false);};
      row.onmousedown=e=>e.preventDefault();
      row.onclick=()=>accept(i);
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    if (!menu.items.length) {
      list.append(node('div','no-options','没有匹配的选项'));
      el('counter').textContent='';
    } else setActive(Math.max(0,selected));
  }
  function open(kind,items,opts={}) {
    hide();
    menu={kind,...opts,all:items.map((x,index)=>({...x,index}))};
    panel.dataset.kind=kind;
    el('heading').textContent=opts.title || (kind==='file'?'项目文件':'命令和技能');
    el('heading').title=opts.subtitle || '';
    el('keys').textContent=compact(kind)?'← → 切换 · 数字直选 · Enter 确认 · Esc 取消':
      opts.qid || opts.launcher?'↑ ↓ 选择 · Enter 确认 · Esc 取消':'↑ ↓ 选择 · Tab 补全 · Esc 关闭';
    search.hidden=!(opts.launcher || kind==='model' || opts.qid && items.length>9);
    search.value='';search.placeholder=kind==='model'?'搜索模型'+(opts.subtitle?' · '+opts.subtitle:''):'搜索…';
    panel.hidden=false;
    const trigger=({slash:'commands',model:'model',mode:'mode',effort:'effort',style:'style'})[kind];
    if (trigger) el(trigger).setAttribute('aria-expanded','true');
    const sliding=kind==='effort';
    el('intensity').hidden=!sliding;
    list.hidden=sliding;
    el('modeDetail').hidden=kind!=='mode';
    if (sliding) {
      menu.items=menu.all;
      el('keys').textContent='拖动后松开生效 · 方向键预览 · Enter 确认 · Esc 关闭';
      slider.open(menu.items,Math.max(0,menu.current),getState().model);
      return;
    }
    populate();
    if (!search.hidden) search.focus({preventScroll:true});
    else if (opts.qid) panel.focus({preventScroll:true});
  }
  function complete(launcher=false) {
    hide();
    const state=getState();
    if (!state?.ready || state.command || state.prompt || ime || normal) return;
    const text=input.value,caret=input.selectionStart;
    if (launcher || text.startsWith('/')) {
      // /mod 是 /model 的前缀。完整输入后仍可点选，回车只执行 /mod。
      if (!launcher && !state.busy && text.toLowerCase()==='/mod') {
        open('slash',[{type:'cmd',label:'/mod',desc:'切换运行模式（逐项确认 / 自动执行 / 计划模式）'}]);
        return;
      }
      if (!launcher && (/\s/.test(text) || state.commands.some(k=>k.toLowerCase()===text.toLowerCase()))) return;
      request={kind:'slash',query:launcher?'':text.slice(1),launcher};
    } else {
      const m=/(?:^|\s)@([^\s@]*)$/.exec(text.slice(0,caret));
      if (!m || !state.folder || caret!==input.selectionEnd) return;
      request={kind:'file',query:m[1],at:{start:caret-m[1].length-1,end:caret}};
    }
    post('complete',{seq,kind:request.kind,query:request.query});
  }
  function matches(m) {
    if (!request || seq!==m.seq || m.session!==getState()?.id) return;
    const opts=request;
    const items=getState().busy?m.items.filter(x=>['/queue','/steer','/progress'].includes(x.label) || x.type==='file'):m.items;
    if (!items.length) {hide();if (opts.acceptOnArrival && !opts.fillOnly) submit();return;}
    open(opts.kind,items,opts);
    if (opts.acceptOnArrival) accept(menu.selected,opts.fillOnly);
  }
  function selectPrompt(p) {
    if (!p && menu?.live) return true;
    if (p?.kind==='pick') open(p.menu,p.items,{qid:p.qid,title:p.title,subtitle:p.subtitle,current:p.current});
    else hide();
  }
  el('closePanel').onclick=()=>close();
  el('effortModel').onclick=()=>launch('/model');
  function launch(cmd) {
    if (menu?.live && cmd==='/think') {close();return;}
    if (menu?.live && getState().busy) {nextControl=cmd;close();return;}
    if (menu?.qid) {
      nextControl=getState().command===cmd?'':cmd;
      close();return;
    }
    if (cmd==='/') {if (menu?.launcher) close();else complete(true);}
    else command(cmd);
  }
  function refresh(state) {
    if (menu?.live && (!state.ready || state.busy && state.command!=='/think')) hide();
    const prompt=state.prompt;
    if (menu?.qid && menu.qid===prompt?.qid && menu.current!==prompt.current && prompt.current>=0 &&
        !el('intensity').classList.contains('dragging')) {
      menu.current=prompt.current;
      if (menu.kind==='mode') populate();
      if (menu.kind==='effort') slider.preview(menu.current);
    }
    if (menu?.live && !state.busy && !el('intensity').classList.contains('dragging')) {
      const current=menu.items.findIndex(x=>x.label===state.preferences.effort);
      if (current>=0 && menu.current!==current) slider.preview(menu.current=current);
    }
    if (submitAfterClose && !state.busy) {
      const text=submitAfterClose;
      submitAfterClose='';
      if (state.ready && text===input.value) submit();
      return;
    }
    if (!state.busy && nextControl) {
      const cmd=nextControl;
      nextControl='';
      if (state.ready) launch(cmd);
    }
  }
  for (const [id,cmd] of Object.entries(shortcuts)) el(id).onclick=()=>launch(cmd);
  search.oninput=()=>{if (menu) populate(search.value);};
  document.addEventListener('pointerdown',e=>{
    if (!menu || panel.contains(e.target) || Object.hasOwn(shortcuts,e.target.closest('button')?.id)) return;
    close(false);
  });
  panel.addEventListener('wheel',e=>{
    if (!menu || !compact(menu.kind) || !e.deltaY || list.scrollHeight>list.clientHeight) return;
    e.preventDefault();setActive(menu.selected+Math.sign(e.deltaY));
  },{passive:false});
  function keyMenu(e) {
    const key=e.key, i=menu.selected;
    const single=compact(menu.kind);
    if (menu.kind==='effort' && (key==='Enter' || key===' ') && e.target.tagName==='BUTTON') return false;
    if (menu.kind==='effort' && key==='Tab') return false;
    const step=Math.max(1,Math.floor(list.clientHeight/(list.firstElementChild?.offsetHeight || 36)));
    if (menu.kind==='effort' && (key==='PageUp' || key==='PageDown')) setActive(i+(key==='PageUp'?1:-1));
    else if (menu.kind==='effort' && (key==='ArrowUp' || key==='ArrowDown'))
      setActive(i+(key==='ArrowUp'?1:-1));
    else if (key==='Escape') close();
    else if (key==='Home' && (search.hidden || !search.value)) setActive(0);
    else if (key==='End' && (search.hidden || !search.value)) setActive(menu.items.length-1);
    else if (key==='ArrowUp' || single && key==='ArrowLeft') setActive(i-1);
    else if (key==='ArrowDown' || single && key==='ArrowRight') setActive(i+1);
    else if (key==='PageUp') setActive(i-step);
    else if (key==='PageDown') setActive(i+step);
    else if (key==='Tab' && single) setActive(i+(e.shiftKey?-1:1));
    else if (key==='Enter' && !e.shiftKey || key==='Tab' || key===' ' && menu.kind==='effort') accept(menu.selected,key==='Tab');
    else if ((menu.qid || menu.live) && /^[1-9]$/.test(key) && (search.hidden || !search.value && menu.kind==='model')) accept(Number(key)-1);
    else return false;
    return true;
  }
  function change() {
    cursor=-1;resize();updateSend();complete();
  }
  function recall(dir) {
    if (!history.length || dir>0 && cursor<0) return false;
    if (cursor===-1) {scratch=input.value;cursor=history.length;}
    cursor=Math.max(0,cursor+dir);
    if (cursor>=history.length) {cursor=-1;draft(scratch);}
    else draft(history[cursor]);
    hide();return true;
  }
  function remember(text) {
    if (text && history.at(-1)!==text) history=history.slice(-99).concat(text);
    cursor=-1;scratch='';
  }
  function setNormal(enabled) {
    normal=enabled;operator='';
    el('input').classList.toggle('normal',normal);
    el('hint').textContent=getState()?.vim ? (normal?'NORMAL':'INSERT') : '';
  }
  function edit(e) {
    const pos=input.selectionStart, end=input.selectionEnd, text=input.value;
    const a=pos ? text.lastIndexOf('\n',pos-1)+1 : 0;
    const b=text.indexOf('\n',end)<0?text.length:text.indexOf('\n',end);
    const move=n=>input.setSelectionRange(Math.max(0,n),Math.max(0,n));
    const put=(s,l=pos,r=end)=>{input.setRangeText(s,l,r,'end');change();};
    const prev=pos-(Array.from(text.slice(0,pos)).at(-1)?.length || 0);
    const next=end+(text.codePointAt(end)>65535?2:1);
    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      switch(e.key.toLowerCase()) {
        case 'j': put('\n');break;
        case 'a': move(a);break;
        case 'e': move(b);break;
        case 'k': put('',pos,b);break;
        case 'u': put('',a,end);break;
        case 'w': put('',text.slice(0,pos).replace(/\S+\s*$/,'').length,end);break;
        case 'd': put('',pos,pos===end?next:end);break;
        default:return false;
      }
      return true;
    }
    if (!normal || e.key.length!==1 || e.metaKey || e.altKey) return false;
    const key=operator+e.key;
    operator='';
    switch(key) {
      case 'i':setNormal(false);break;
      case 'a':move(next);setNormal(false);break;
      case 'I':move(a);setNormal(false);break;
      case 'A':move(b);setNormal(false);break;
      case 'o':put('\n',b,b);setNormal(false);break;
      case 'O':put('\n',a,a);move(a);setNormal(false);break;
      case 'h':move(prev);break;
      case 'l':move(next);break;
      case 'j':if(b<text.length)move(Math.min(b+1+pos-a,text.indexOf('\n',b+1)<0?text.length:text.indexOf('\n',b+1)));break;
      case 'k':if(a)move(Math.min(a-1,(a>1?text.lastIndexOf('\n',a-2)+1:0)+pos-a));break;
      case 'g':case 'd':case 'c':operator=key;break;
      case 'gg':move(0);break;
      case 'G':move(text.length);break;
      case '0':move(a);break;
      case '$':move(b);break;
      case 'x':put('',pos,next);break;
      case 'dd':put('',a,Math.min(text.length,b+1));break;
      case 'cc':put('',a,b);setNormal(false);break;
      case 'D':put('',pos,b);break;
      case 'w':move(pos+(text.slice(pos).match(/^\S*\s*/)?.[0].length || 1));break;
      case 'b':move(text.slice(0,pos).replace(/\S+\s*$/,'').length);break;
    }
    return true;
  }
  input.addEventListener('input',change);
  input.addEventListener('compositionstart',()=>{ime=true;hide();});
  input.addEventListener('compositionend',()=>{ime=false;change();});
  input.addEventListener('click',()=>complete());
  input.addEventListener('keyup',e=>{if (!menu?.qid && ['ArrowLeft','ArrowRight'].includes(e.key)) complete();});
  document.addEventListener('keydown',e=>{
    if (e.defaultPrevented || isComposing(e)) return;
    const state=getState();
    if (!state) return;
    if (menu?.live && e.target===input) hide();
    if (menu && keyMenu(e)) {e.preventDefault();return;}
    if (state.prompt) {
      const p=state.prompt;
      if (p.kind==='pick') {
        // 关闭菜单后宿主的状态回执可能晚一帧到达，保留这一次显式回车。
        if (!menu && e.target===input && e.key==='Enter' && !e.shiftKey && !e.repeat) {
          e.preventDefault();submitAfterClose=input.value;
        }
        return;
      }
      const buttons=[...el('approval').querySelectorAll('[data-answer]')];
      if (e.key==='Escape') {
        e.preventDefault();
        if (p.kind==='question' && !state.command) post('stop');
        else post('answer',{qid:p.qid,answer:p.kind==='question'?'':false});
      } else if (p.kind!=='question' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const index=buttons.indexOf(document.activeElement);
        if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)) {
          e.preventDefault();
          const step=['ArrowLeft','ArrowUp'].includes(e.key)?-1:1;
          buttons[(index+buttons.length+step)%buttons.length]?.focus();
        } else if (!e.repeat && (index>=0 || e.target===input && !input.value)) {
          const choice=buttons.find(b=>b.dataset.answer===e.key.toLowerCase());
          if (choice) {e.preventDefault();choice.click();}
        }
      }
      return;
    }
    if (e.key==='Escape') {
      e.preventDefault();
      if (request) hide();
      else if (state.busy) post('stop');
      else {input.focus();if (state.vim) setNormal(true);}
      return;
    }
    if (e.target!==input) return;
    if (e.key==='Enter' && !e.shiftKey) {
      e.preventDefault();
      if (request) {request.acceptOnArrival=true;return;}
      if (!e.repeat) submit();return;
    }
    if (e.key==='Tab' && request) {e.preventDefault();request.acceptOnArrival=true;request.fillOnly=true;return;}
    if (e.key==='ArrowUp' && !e.shiftKey && !input.value.slice(0,input.selectionStart).includes('\n') && recall(-1) ||
        e.key==='ArrowDown' && !e.shiftKey && !input.value.slice(input.selectionEnd).includes('\n') && recall(1) ||
        edit(e)) e.preventDefault();
  });
  function reset(state) {
    nextControl='';submitAfterClose='';hide();history=state.turns.filter(t=>!t.command).map(t=>t.question);
    cursor=-1;scratch='';setNormal(false);
  }
  return {reset,hide,matches,selectPrompt,remember,command,setNormal,refresh};
}

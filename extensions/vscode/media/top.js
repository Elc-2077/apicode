'use strict';
// 仅接收历史标题和服务商名称，模型列表由宿主按需获取。
function bindTopMenu({el,node,post}) {
  const menu=el('topMenu'), search=el('topSearch'), list=el('topList');
  const triggers=['history','api'];
  let kind='',api='',items=[],matches=[],index=-1;
  function close(focus=false) {
    if (!kind) return;
    const trigger=kind==='history'?'history':'api';
    kind='';api='';items=[];matches=[];menu.hidden=true;
    list.replaceChildren();
    el(trigger).setAttribute('aria-expanded','false');
    if (focus) el(trigger).focus();
  }
  function activate(i,scroll=true) {
    if (!matches.length) return;
    list.children[index]?.classList.remove('selected');
    index=Math.max(0,Math.min(matches.length-1,i));
    const row=list.children[index];
    row.classList.add('selected');
    search.setAttribute('aria-activedescendant',row.id);
    if (scroll) row.scrollIntoView({block:'nearest'});
  }
  function load(name) {
    api=name;
    open({kind:'loading',api,items:[],empty:'正在获取模型…'});
    post('providerModels',{api:name});
  }
  function choose(i) {
    const item=matches[i];
    if (!item) return;
    if (kind==='api') return load(item.key);
    if (kind==='history') post('history',{key:item.key});
    else if (kind==='models') post('chooseModel',{api,model:item.key});
    close();el('input').focus();
  }
  function age(when) {
    const min=Math.max(0,Math.floor((Date.now()-when)/60000));
    if (min<1) return '刚刚';
    if (min<60) return min+' 分钟';
    if (min<1440) return Math.floor(min/60)+' 小时';
    return Math.floor(min/1440)+' 天';
  }
  function render() {
    const query=search.value.trim().toLowerCase();
    matches=items.filter(x=>x.label.toLowerCase().includes(query));
    search.removeAttribute('aria-activedescendant');
    index=-1;
    list.replaceChildren(...matches.map((x,i)=>{
      const row=node('button','option');
      row.id='top-item-'+i;row.tabIndex=-1;
      row.setAttribute('role','option');
      row.setAttribute('aria-selected',String(!!x.current));
      row.append(node('span','',x.label));
      row.title=x.label;
      if (x.when) {
        row.append(node('small','',age(x.when)));
        row.title+=' · '+new Date(x.when).toLocaleString();
      } else if (x.current) row.append(node('small','','✓'));
      row.onpointermove=()=>activate(i,false);
      row.onmousedown=e=>e.preventDefault();
      row.onclick=()=>choose(i);
      return row;
    }));
    el('topEmpty').hidden=!!matches.length;
    if (items.length && !matches.length) el('topEmpty').textContent='没有匹配的结果';
    activate(Math.max(0,matches.findIndex(x=>x.current)));
  }
  function open(data) {
    if (data.kind==='models' && (kind!=='loading' || api!==data.api)) return;
    kind=data.kind;api=data.api || '';items=data.items;
    const history=kind==='history';
    for (const id of triggers) el(id).setAttribute('aria-expanded',String(id===(history?'history':'api')));
    el('backApi').hidden=!api;
    el('clearHistory').hidden=!history || !items.length;
    el('topRetry').hidden=kind!=='models' || !!items.length;
    el('topEmpty').textContent=data.empty || '尚未配置服务商';
    search.placeholder=history?'搜索历史对话…':api?'搜索模型 · '+api:'搜索服务商…';
    search.setAttribute('aria-label',search.placeholder);
    list.setAttribute('aria-label',search.placeholder);
    search.value='';menu.hidden=false;render();
    search.focus({preventScroll:true});
  }
  search.oninput=render;
  menu.addEventListener('keydown',e=>{
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key==='Escape') close(true);
    else if (e.target!==search) return;
    else if (e.key==='ArrowDown') activate(index+1);
    else if (e.key==='ArrowUp') activate(index-1);
    else if (e.key==='Enter') choose(index);
    else return;
    e.preventDefault();
  });
  for (const id of triggers) el(id).onclick=()=>{
    if (el(id).getAttribute('aria-expanded')==='true') close(true);
    else post(id);
  };
  el('backApi').onclick=()=>post('api');
  el('topRetry').onclick=()=>load(api);
  el('clearHistory').onclick=()=>{close();post('history',{key:'clear'});};
  const outside=e=>{
    if (kind && !menu.contains(e.target) && !triggers.includes(e.target.closest('button')?.id)) close();
  };
  document.addEventListener('pointerdown',outside);
  document.addEventListener('focusin',outside);
  return {open,close};
}

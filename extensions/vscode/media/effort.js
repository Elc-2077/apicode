'use strict';

// 颜色、刻度和两颗白球在同一坐标系中绘制。输入与焦点保留给原生控件。
const effortNames = {off:'关闭',low:'轻度',medium:'中',high:'高',xhigh:'极高',ultra:'Ultra',persistent:'Persistent'};

function bindEffortSlider(el, select, commit) {
  const root=el('intensity'), rail=el('power'), field=el('range'), infinity=el('persistent');
  const canvas=el('powerCanvas'), ctx=canvas.getContext('2d');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const clamp=(x,min=0,max=1)=>Math.min(max,Math.max(min,x));
  const mix=(a,b,t)=>a+(b-a)*t;
  const ease=x=>x*x*(3-2*x);
  let items, steps, original, current, drag, hover=false, frame, last, time=0;
  let width=0, height=0, ratio=1, gap=44, radius=18, center=0;
  let goal=0, position=0, size=1, magic=0, merged=0, shine=0;
  // 位置固定的种子避免重绘时闪烁。每颗星各自漂移，不平移整张纹理。
  let seed=4321;
  const rand=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
  const stars=Array.from({length:62},(_,i)=>({
    x:((i*23)%62+rand())/62, y:rand(), phase:rand()*Math.PI*2, v:.38+rand()*.64, r:.65+rand()*.94
  }));

  function resize() {
    if (!items) return;
    width=rail.clientWidth;
    height=rail.clientHeight;
    ratio=window.devicePixelRatio || 1;
    if (!width || !height) return;
    canvas.width=Math.round(width*ratio);
    canvas.height=Math.round(height*ratio);
    ctx.setTransform(ratio,0,0,ratio,0,0);
    radius=Math.min(18,height/2-3,width/10);
    gap=steps.end>=0 ? 2*radius+8 : 0;
    center=width-radius;
    root.style.setProperty('--end-width',gap+'px');
    if (!drag) position=goal=at(current)/width;
    draw();
  }
  const observer=new ResizeObserver(resize);
  function tick(index) {
    return mix(radius,center-gap,(index-steps.first)/Math.max(1,steps.last-steps.first));
  }
  function at(index) {
    if (index===steps.end) return center;
    return tick(Math.max(index,steps.first));
  }
  function circle(x,y,r,color) {
    ctx.fillStyle=color; ctx.beginPath(); ctx.arc(x,y,r,0,Math.PI*2); ctx.fill();
  }
  function pill(x,y,w,h) {
    ctx.beginPath();ctx.roundRect(x,y,w,h,h/2);
  }
  function sky(x,y,w,h) {
    const gradient=ctx.createLinearGradient(0,0,w,0);
    const gradient2=ctx.createLinearGradient(0,0,w,0);
    ['#1443ce','#765cf5','#bb82ff','#7751f4'].forEach((c,i)=>gradient.addColorStop([0,.37,.63,1][i],c));
    ['#29154f','#68428e','#9061bb','#412367'].forEach((c,i)=>gradient2.addColorStop([0,.35,.56,1][i],c));
    ctx.globalAlpha=magic;
    ctx.fillStyle=gradient;
    ctx.fillRect(0,y,x,h);
    ctx.globalAlpha=magic*merged;
    ctx.fillStyle=gradient2;
    ctx.fillRect(0,y,x,h);
    // 到达 Ultra 时由右向左扫入一层亮光。
    if (shine>0) {
      const peak=(1.45*shine-.22)*w;
      const wash=ctx.createLinearGradient(peak-w/3,0,peak+w/3,0);
      wash.addColorStop(0,'#fff0');wash.addColorStop(.5,'#fff8');wash.addColorStop(1,'#fff0');
      ctx.globalAlpha=magic*.65;ctx.fillStyle=wash;ctx.fillRect(0,y,x,h);
    }
    for (const s of stars) {
      const a=time*s.v+s.phase;
      const sx=((s.x+time*s.v*.022)%1)*w+Math.sin(a)*3;
      if (sx>x || s.y>mix(.64,1,merged)) continue;
      const sy=y+h*(.5+(s.y/mix(.64,1,merged)-.5)*.82)+Math.sin(a*1.4)*3.1;
      ctx.globalAlpha=magic*(.49+.34*Math.sin(a*2.3));
      circle(sx,sy,s.r,'#fff');
    }
    ctx.globalAlpha=1;
  }
  // 两圆靠近时，在切点之间画一对平滑曲线；拉开时连接自然变细。
  function join(x,y,r,s) {
    const d=center-x, strength=clamp((r+s+4-d)/10);
    if (!strength || d<r*.6) return;
    const angle=.34+strength*.62;
    const c=Math.cos(angle), t=Math.sin(angle);
    const a=x+r*c, b=center-s*c;
    if (b<=a) return;
    const span=(b-a)*.46, lift=Math.min(t*r*.88,span*c/t);
    ctx.beginPath();
    ctx.moveTo(a,y-r*t);
    ctx.bezierCurveTo(a+span,y-r*t+lift,b-span,y-s*t+lift,b,y-s*t);
    ctx.lineTo(b,y+s*t);
    ctx.bezierCurveTo(b-span,y+s*t-lift,a+span,y+r*t-lift,a,y+r*t);
    ctx.closePath();ctx.fillStyle='#fff';ctx.fill();
  }
  function draw() {
    if (!width || !height || !items) return;
    const y=height/2, h=radius*5/3, top=y-h/2;
    const x=position*width, w=width-gap*(1-merged);
    const light=document.body.matches('.vscode-light,.vscode-high-contrast-light');
    ctx.clearRect(0,0,width,height);
    ctx.save();
    pill(0,top,w,h);
    ctx.fillStyle=light?'#00000019':'#ffffff19';ctx.fill();
    ctx.clip();
    if (x>radius+.1 || magic>0) {
      ctx.fillStyle='#0285ff';ctx.fillRect(0,top,x,h);
      if (magic>0) sky(x,top,w,h);
    }
    ctx.globalAlpha=1-magic;
    for (let i=steps.first;i<=steps.last;i++) {
      const cx=tick(i);
      circle(cx,y,2.45,cx<x?'#ffffff55':light?'#00000047':'#ffffff44');
    }
    ctx.restore();
    const r=radius*size;
    ctx.save();
    ctx.shadowColor='#0002';ctx.shadowBlur=2*ratio;ctx.shadowOffsetY=ratio;
    if (steps.end>=0) circle(center,y,radius,'white');
    if (current!==steps.off) circle(x,y,r,'white');
    else circle(x,y,radius*.55,light?'#73777c':'#9b9da0');
    ctx.restore();
    if (steps.end>=0) {
      join(x,y,r,radius);
      ctx.save();ctx.translate(center,y);ctx.scale(radius/18,radius/18);
      ctx.strokeStyle=merged>.5?'#53219d':'#494949';ctx.lineWidth=1.55;ctx.lineCap='round';
      ctx.beginPath();ctx.moveTo(0,0);
      ctx.bezierCurveTo(-12,-13,-12,13,0,0);ctx.bezierCurveTo(12,-13,12,13,0,0);
      ctx.stroke();ctx.restore();
    }
  }
  function animate(now) {
    frame=0;
    if (!items || document.hidden || !width) return;
    const dt=Math.min(.05,Math.max(0,(now-(last || now-16))/1000));
    last=now;
    const stationary=reduced.matches;
    if (!stationary) time+=dt;
    let again=false;
    function follow(value,target,rate) {
      if (stationary || Math.abs(value-target)<.001) return target;
      again=true;
      return mix(value,target,1-Math.exp(-rate*dt));
    }
    const special=current===steps.end || current===steps.ultra;
    position=drag ? goal : follow(position,goal,30);
    size=follow(size,drag || hover ? 1.12:1,23);
    magic=follow(magic,special?1:0,special?13:22);
    merged=follow(merged,current===steps.end?1:0,19);
    shine=stationary?0:Math.max(0,shine-dt*2.2);
    draw();
    if (again || special && !stationary) schedule();
  }
  function schedule() {
    if (!frame && items && !document.hidden) frame=requestAnimationFrame(animate);
  }
  function preview(index,initial=false) {
    const label=items[index].label, text=effortNames[label] || label;
    const special=index===steps.ultra;
    if (special && current!==index && !initial) shine=1;
    current=index;
    root.dataset.level=label;
    field.value=String(index);
    field.setAttribute('aria-valuetext',text+' · '+items[index].desc);
    el('level').textContent=text;
    el('effortWarning').setAttribute('aria-hidden',String(!special));
    el('effortModel').setAttribute('aria-label',text+' · '+el('levelModel').textContent+' · 选择模型');
    el('effortOff').setAttribute('aria-pressed',String(index===steps.off));
    infinity.setAttribute('aria-pressed',String(index===steps.end));
    select(index);
    goal=at(index)/width;
    if (initial) {
      position=goal; magic=Number(special || index===steps.end);
      merged=Number(index===steps.end);shine=0;size=1;draw();
    }
    schedule();
  }
  function open(options,index,model) {
    items=options;
    const find=id=>items.findIndex(x=>x.label===id);
    const end=find('persistent'),off=find('off');
    steps={off,first:off===0?1:0,last:end<0?items.length-1:end-1,end,ultra:find('ultra')};
    original=index;
    infinity.hidden=end<0;
    el('effortOff').hidden=off<0;
    el('levelModel').textContent=model;
    el('effortModel').title='选择模型 · '+model;
    field.max=items.length-1;
    current=index;
    resize();observer.observe(rail);
    preview(index,true);
    field.focus({preventScroll:true});
  }
  function stop() {
    items=null;drag=null;hover=false;last=0;
    width=height=0;
    observer.disconnect();cancelAnimationFrame(frame);frame=0;
    root.classList.remove('dragging');
  }
  function move(e) {
    if (!drag || drag.id!==e.pointerId) return;
    const px=clamp(e.clientX-rail.getBoundingClientRect().left-drag.offset,radius,center);
    const last=tick(steps.last);
    const infinityZone=steps.end>=0 && px>last+gap*.5;
    const value=steps.first+Math.round(clamp((px-radius)/Math.max(1,last-radius))*(steps.last-steps.first));
    const index=infinityZone?steps.end:value;
    if (current!==index) preview(index);
    // 末端留出一小段吸附距离，让滑块接近 ∞ 时能先连起来。
    const extra=px-last;
    const adjusted=extra<=0 || !gap ? px : last+gap*ease(clamp(extra/gap));
    goal=position=adjusted/width;
    draw();
  }
  function pointerDown(e) {
    if (!items || !width || e.button!==0 || !e.isPrimary || drag) return;
    e.preventDefault();
    field.focus({preventScroll:true});
    const px=e.clientX-rail.getBoundingClientRect().left;
    const offset=px-position*width;
    drag={id:e.pointerId,offset:Math.abs(offset)<=radius && current!==steps.off ? offset:0,before:current};
    rail.setPointerCapture(e.pointerId);
    root.classList.add('dragging');
    move(e);schedule();
  }
  function release(e) {
    if (!drag || drag.id!==e.pointerId) return;
    move(e);
    drag=null;hover=false;root.classList.remove('dragging');
    preview(current);commit(current);
  }
  function cancel() {
    if (!drag) return;
    const before=drag.before;
    drag=null;root.classList.remove('dragging');hover=false;
    preview(before);
  }
  rail.onpointerdown=pointerDown;
  rail.onpointermove=e=>{
    if (drag) return move(e);
    const near=Math.abs(e.clientX-rail.getBoundingClientRect().left-position*width)<radius+2;
    if (near!==hover) {hover=near;schedule();}
  };
  rail.onpointerleave=()=>{hover=false;schedule();};
  rail.onpointerup=release;
  rail.onlostpointercapture=rail.onpointercancel=cancel;
  window.addEventListener('blur',cancel);
  document.addEventListener('visibilitychange',()=>{if (document.hidden) cancel();else schedule();});
  reduced.addEventListener('change',schedule);
  // 屏幕阅读器或键盘产生的点击不一定包含指针事件。
  infinity.onclick=e=>{if (!e.detail) {preview(steps.end);commit(current);}};
  el('effortOff').onclick=()=>{preview(steps.off);commit(current);};
  el('resetLevel').onclick=()=>{preview(original);commit(current);};
  field.oninput=()=>{if (!drag && items) preview(Number(field.value));};
  field.onchange=()=>{if (!drag && items) commit(current);};
  return {open,preview,stop};
}

'use strict';
// 与终端共用字形、色环和旋转符。大字每行错开 1.6 列，输入框字标流速为页头的两倍。
function bindEffects(el) {
  const logo=el('wordmark'), ctx=logo.getContext('2d'), rail=el('rail');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const chars=Array.from(logo.getAttribute('aria-label'),ch=>{
    const span=document.createElement('span');
    span.textContent=ch;
    rail.children[1].append(span);
    return span;
  });
  let data,timer,busy=false,started=0,origin=performance.now();
  function draw() {
    clearTimeout(timer);
    if (!data || document.hidden) return;
    const motion=data.animate && !reduced.matches && !document.body.classList.contains('vscode-reduce-motion');
    const t=motion?(performance.now()-origin)/1000:0;
    const color=phase=>data.colors[Math.floor((phase-Math.floor(phase))*data.colors.length)];
    if (!el('welcome').hidden) {
      ctx.clearRect(0,0,logo.width,logo.height);
      data.rows.forEach((line,y)=>{
        for (let x=0;x<line.length;x++) if (line[x]!==' ') {
          ctx.fillStyle=color((x+1.6*y)/22-t*.45);
          ctx.fillRect(x*10,y*20,10,20);
        }
      });
    }
    chars.forEach((span,i)=>{span.style.color=color(i/12-t*.9);});
    rail.firstElementChild.style.color=busy?data.busy:data.accent;
    const track=rail.lastElementChild;
    const width=track.clientWidth, span=width+140;
    const p=t*(busy?210:77)%(2*span);
    const pos=(p<=span?p:2*span-p)-70;
    track.style.background=motion?'radial-gradient(70px 2px at '+pos+'px center,'+(busy?data.busy:data.idle)+',transparent)':'none';
    if (busy) {
      el('spinner').textContent=data.spinner[Math.floor(t*14)%data.spinner.length];
      const seconds=started?Math.max(0,Date.now()-started)/1000:0;
      el('elapsed').textContent=seconds ? seconds.toFixed(1)+'s' : '';
    }
    if (motion || busy) timer=setTimeout(draw,motion?60:500);
  }
  document.addEventListener('visibilitychange',draw);
  reduced.addEventListener('change',draw);
  new MutationObserver(draw).observe(document.body,{attributes:true,attributeFilter:['class']});
  return {
    start(next) {
      data=next;logo.hidden=rail.hidden=false;
      document.body.classList.toggle('animated',data.animate);
      draw();
    },
    update(active,since) {
      if (busy===active && started===since) return;
      busy=active;started=since;draw();
    }
  };
}

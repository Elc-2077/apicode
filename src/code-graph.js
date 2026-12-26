// 静态检索索引仅缓存词项、调用位置和导入别名，不保存完整源码。
const path = require('node:path');
const { termFreq, tokenize } = require('./memory-vector');
const { testFile } = require('./task-evidence');
const { performance } = require('node:perf_hooks');
const entry = /(?:^|\/)(?:main|cli|app|index|server|manage|start|__main__)\.[^.]+$/i;

function metadata(text, ast) {
  const freq = Object.entries(termFreq(text.slice(0,200000)))
    .filter(([k]) => k.length >= 2 && k.length <= 64)
    .sort((a,b) => b[1]-a[1]).slice(0,1000);
  const aliases = new Map();
  const calls = [];
  let line = 0;
  for (const raw of text.split(/\r?\n/)) {
    line++;
    const src = raw.trim();
    if (!src || /^(?:\/\/|#|\*)/.test(src)) continue;
    if (/^(?:import|from|use|(?:let|const|var)\s*\{)/.test(src)) {
      for (const [,orig,alias] of src.matchAll(/\b(\w+)\s*(?:\s+as\s+|:\s*)(\w+)\b/g)) aliases.set(alias,orig);
    }
    if (ast || calls.length >= 700) continue;
    const code = src.replace(/(["'])(?:\\.|(?!\1)[^\\])*\1|\/\/.*$|#.*$/g, '');
    for (const m of code.matchAll(/\b([a-zA-Z_$]\w*)\s*\(/g)) {
      if (/^(?:if|while|for|switch|catch|func|function|match|return|require|def|print)$/.test(m[1])) continue;
      if (/(?:def|fn|func|function|class|new)\s+$/.test(code.slice(0,m.index))) continue;
      calls.push({name:m[1],line});
      if (calls.length >= 700) break;
    }
  }
  if (ast) for (const c of ast.calls.slice(0,700)) calls.push({name:c.callee,line:c.line});
  for (const call of calls) if (aliases.has(call.name)) call.name = aliases.get(call.name);
  return { freq, calls };
}

function edges(files, basic) {
  const imports = new Map(), defs = new Map(), names = new Map(), links = [], seen = new Set();
  const group = lang => ['js','ts'].includes(lang) ? 'js' : lang;
  const add = (m,k,v) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(v); };
  for (const {from,to} of basic) add(imports,from,to);
  for (const f of files) {
    names.set(f.rel,f);
    for (const sym of f.symbols) {
      const k = group(f.lang) + ':' + sym.name.split('.').at(-1);
      add(defs,k,f.rel);
    }
  }
  for (const f of files) for (const c of f.calls || []) {
    const providers = defs.get(group(f.lang) + ':' + c.name);
    if (!providers || providers.has(f.rel)) continue;
    const explicit = [...imports.get(f.rel) || []].filter(k => providers.has(k));
    let target = explicit.length === 1 ? explicit[0] : null;
    // Go 同包及其他静态模块只在目标唯一时推断，不能把同名函数当成同一实现。
    if (!target && !explicit.length && providers.size < 25) {
      const inferred = [...providers].filter(v => {
        const base = path.posix.dirname(v), stem = path.posix.parse(v).name;
        if (f.lang === 'go' && path.posix.dirname(f.rel) === base) return true;
        return f.imports.some(spec => {
          if (f.lang === 'go') return base !== '.' && (spec === base || spec.endsWith('/'+base));
          if (f.lang === 'rs') return spec.split('::').includes(stem);
          if (f.lang === 'py' || f.lang === 'java') return spec.split('.').at(-1) === stem;
          return false;
        });
      });
      if (inferred.length === 1) target = inferred[0];
    }
    if (!target) continue;
    const key = [f.rel,target,c.name].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    const def = names.get(target).symbols.find(s => s.name.split('.').at(-1) === c.name);
    links.push({ from:f.rel, to:target, symbol:c.name, line:c.line, definition:def?.line, inferred:!explicit.length });
  }
  return links;
}

// 先对缓存的稀疏词频做 IDF 加权，再加入入口、调用方与测试关系。只读取入选文件的具体行。
function select(map, query, limit) {
  const arch = require('./architecture');
  const graph = arch.buildGraph(map);
  const terms = arch.tokens(query);
  const words = new Set(tokenize([query,...terms].join(' ')));
  const df = new Map();
  const rows = map.files.map(f => {
    const matches = (f.freq || []).filter(([k]) => words.has(k));
    for (const [k] of matches) df.set(k,(df.get(k) || 0)+1);
    return { f, matches, score:0, semantic:0, why:'' };
  });
  const byPath = new Map(rows.map(r => [r.f.rel,r]));
  const weight = k => Math.log(1+rows.length/(1+(df.get(k) || 0)));
  const norm = [...words].reduce((n,k)=>n+weight(k),0) || 1;
  const askTests = /测试|单测|\btests?\b/i.test(query);
  const askEntry = /入口|启动|\bentr(?:y|ypoint)\b/i.test(query);
  const askCallers = /调用方|调用者|哪里调用|\bcallers?\b/i.test(query);
  for (const r of rows) {
    const {f} = r;
    r.semantic = r.matches.reduce((n,[k,v]) => n + weight(k)*(1+Math.log(Math.min(v,10))),0) / norm;
    const relevance = arch.relevance(f,terms);
    r.score = r.semantic + Math.min(5, relevance/3);
    if (r.score && testFile.test(f.rel)) r.score *= askTests ? 1.6 : 0.76;
    r.why = relevance ? '路径或定义' : '正文';
  }
  const top = rows.filter(r => r.score > 0).sort((a,b)=>b.score-a.score).slice(0,4).map(r => [r.f,r.score]);
  for (const [f,score] of top) {
    const impact = arch.trace(graph,f.rel);
    for (const file of [...impact.callers,...impact.tests]) {
      const target = byPath.get(file);
      if (!target) continue;
      const test = testFile.test(file), main = entry.test(file);
      const bonus = (askTests && test || askEntry && main || askCallers && !test) ? 1.25 : (test ? 0.64 : main ? 0.59 : 0.71);
      if (target.score < score*bonus) {
        target.score = score*bonus;
        target.why = (test ? '关联测试' : main ? '调用入口' : '引用方') + ' · ' + f.rel;
      }
    }
  }
  return { graph, terms, ranked:rows.filter(r=>r.score>0.04)
    .sort((a,b)=>b.score-a.score || a.f.rel.localeCompare(b.f.rel)).slice(0,limit) };
}
function search(map, query, options) {
  const fs = require('node:fs');
  const arch = require('./architecture');
  const started = performance.now();
  const {graph,terms,ranked} = select(map,query,Math.max(1,Math.min(30,Number(options.limit)||8)));
  const results = [];
  for (const {f,score,semantic,why} of ranked) {
    let lines;
    try {
      const st = fs.lstatSync(f.file);
      if (!st.isFile() || st.size>2*1024*1024 || st.ctimeMs !== f.ctimeMs || st.mtimeMs !== f.mtimeMs) continue;
      lines = fs.readFileSync(f.file,'utf8').split(/\r?\n/);
    } catch { continue; }
    const impact = arch.trace(graph,f.rel);
    const marks = new Set(f.symbols.filter(s=>terms.some(t=>s.name.toLowerCase().includes(t))).map(s=>s.line));
    const hits = [];
    for (let i=0;i<lines.length && hits.length<100;i++) {
      const low = lines[i].toLowerCase();
      if (marks.has(i+1) || terms.some(k=>low.includes(k)))
        hits.push({line:i+1,text:lines[i].trim().slice(0,200)});
    }
    hits.sort((a,b)=>Number(marks.has(b.line))-Number(marks.has(a.line)));
    results.push({file:f.rel,why,impact,score:Number(score.toFixed(3)),semantic:Number(semantic.toFixed(3)),hits:hits.slice(0,4)});
  }
  return {ok:true,query,results,elapsedMs:Number((performance.now()-started).toFixed(3)),scanned:map.scanned,reused:map.reused};
}
module.exports = { metadata, edges, select, search, entry };

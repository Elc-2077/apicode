// Rank local symbols/paths first, then walk importers to explain the change surface.
const isTestFile = file => require('./task-evidence').testFile.test(file);
const path = require('node:path');
const hints = { 登录:'login auth', 注册:'register signup', 支付:'payment checkout', 订单:'order',
  用户:'user', 权限:'permission auth', 会话:'session', 缓存:'cache', 消息:'message',
  模型:'model', 任务:'task', 提示词:'prompt', 测试:'test', 配置:'config', 路由:'router route',
  浏览器:'browser', 前端:'frontend client', 数据库:'database db', 验收:'acceptance verification' };

function tokens(query) {
  const text = String(query || '').toLowerCase();
  const extra = Object.entries(hints).filter(([word]) => text.includes(word)).map(([,words]) => words);
  return [...new Set([text, ...extra].join(' ').split(/[^\p{L}\p{N}_./-]+/u).filter(t => t.length > 1))].slice(0, 20);
}

function relevance(f, terms) {
  const rel = f.rel.toLowerCase(), base = path.parse(rel).name;
  const symbols = f.symbols || [];
  let score = 0;
  for (const term of terms) {
    if (rel === term || base === term) score += 12;
    else if (rel.includes(term)) score += 4;
    if (symbols.some(s => s.name.toLowerCase() === term)) score += 10;
    else if (symbols.some(s => s.name.toLowerCase().includes(term))) score += 3;
  }
  return score;
}

function endpoints(text) {
  const out = [];
  const re = /\b(fetch|(?:axios|api|client|app|router|server)\.(?:get|post|put|patch|delete))\s*\(\s*['"`](\/[^'"`?#\s]{1,150})/g;
  for (const m of text.matchAll(re)) {
    const role = /^(app|router|server)\./.test(m[1]) ? 'server' : 'client';
    const route = m[2].replace(/\/(?:\$\{[^}]+\}|:[\w]+)/g, '/:id').replace(/\/$/,'');
    out.push({ route, role, verb: m[1].split('.')[1] || '?', line: text.slice(0,m.index).split('\n').length });
    if (out.length >= 50) break;
  }
  return out;
}

function buildGraph(map) {
  const incoming = new Map(), outgoing = new Map(), routes = new Map(), pairs = [], groups = new Map();
  const add = (m, k, v) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(v); };
  for (const f of map.files) {
    const segs = f.rel.split('/');
    const group = segs.length < 2 ? '.' : segs.slice(0, segs.length > 2 ? 2 : 1).join('/');
    add(groups,group,f.rel);
    for (const e of f.endpoints || []) add(routes, e.route, { ...e, file: f.rel });
  }
  for (const e of [...map.edges, ...(map.calls || [])]) { add(incoming,e.to,e.from); add(outgoing,e.from,e.to); }
  for (const [route, items] of routes) {
    const servers = [...items].filter(e => e.role === 'server').slice(0,10);
    for (const c of items) if (c.role === 'client') for (const s of servers) {
      if (c.verb !== '?' && c.verb !== s.verb) continue;
      pairs.push({ route, client: c.file, server: s.file,
        text: s.verb.toUpperCase() + ' ' + route + ' · ' + c.file + ':' + c.line + ' → ' + s.file + ':' + s.line });
    }
  }
  return { incoming, outgoing, groups, pairs, calls: map.calls || [] };
}

function trace(graph, file, depth = 3) {
  const seen = new Set([file]), chain = [], tests = [];
  let level = [file];
  for (let i=0; i<depth && level.length; i++) {
    const next = [];
    for (const target of level) for (const source of graph.incoming.get(target) || []) {
      if (seen.has(source)) continue;
      seen.add(source);
      if (isTestFile(source)) tests.push(source);
      else chain.push(source);
      next.push(source);
    }
    level = next;
  }
  return { dependencies: [...(graph.outgoing.get(file) || [])], callers: chain, tests };
}

function describe(map, focus, max = 4000) {
  const graph = buildGraph(map);
  const terms = tokens(focus);
  const ranked = map.files.map(f => ({ f, score: relevance(f,terms) }))
    .sort((a,b) => b.score - a.score || b.f.score - a.f.score);
  const picks = ranked.filter(x => !terms.length || x.score > 0).slice(0,5);
  const lines = ['模块 · ' + [...graph.groups].sort((a,b) => b[1].size-a[1].size)
    .slice(0,12).map(([k,g]) => k + ' (' + g.size + ')').join('  ')];
  const entries = map.files.filter(f => !isTestFile(f.rel) && /(^|\/)(main|index|cli|app|server|start)\.[^.]+$/i.test(f.rel));
  if (entries.length) lines.push('可能入口 · ' + entries.slice(0,6).map(f => f.rel).join(', '));
  const pairs = graph.pairs.filter(e => !terms.length || terms.some(t => e.text.toLowerCase().includes(t))
    || picks.some(x => x.f.rel === e.client || x.f.rel === e.server));
  if (pairs.length) lines.push('前后端接口候选（静态推断）', ...pairs.slice(0,5).map(e => e.text));
  const calls = graph.calls.filter(c => !terms.length || terms.some(t => c.symbol.toLowerCase().includes(t)) ||
    picks.some(x => x.f.rel === c.to || x.f.rel === c.from));
  if (calls.length) lines.push('跨文件调用（静态推断）', ...calls.slice(0,6).map(c =>
    c.from + ':' + c.line + ' → ' + c.to + ':' + c.definition + ' · ' + c.symbol));
  if (!picks.length) lines.push('没有匹配的路径或符号，可改用 search_code 搜索正文。');
  for (const { f } of picks) {
    const info = trace(graph, f.rel);
    const names = f.symbols.filter(s => !terms.length || terms.some(t => s.name.toLowerCase().includes(t)));
    lines.push(f.rel + ' · ' + names.slice(0,6).map(s => s.name + ':' + s.line).join(', '));
    for (const [key, label] of [['dependencies','直接依赖'],['callers','引用方（含间接）'],['tests','相关测试']])
      if (info[key].length) lines.push('  ' + label + ' · ' + info[key].slice(0,6).join(', '));
  }
  return lines.join('\n').slice(0,max);
}
module.exports = { tokens, relevance, endpoints, buildGraph, trace, describe };

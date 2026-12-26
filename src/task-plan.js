// 从仓库路径和用户要求生成可更新的依赖图。扫描有上限，跳过链接、隐藏目录和构建产物。
const fs = require('node:fs');
const path = require('node:path');
const ev = require('./task-evidence');

const layers = {
  data: { label: '数据库结构与迁移', request: /数据库|表结构|迁移|数据层|建表|schema|database|\bsql\b/i,
    file: /(?:^|\/)(?:db|database|models?|migrations?|prisma|schema)(?:[./_-]|$)|\.(sql|prisma)$/i },
  api: { label: '接口契约与后端实现', request: /接口|后端|路由|服务端|登录|支付|\b(api|endpoint|backend|routes?)\b/i,
    file: /(?:^|\/)(?:api|routes?|controllers?|services?|backend|server|handlers?|endpoints?)(?:[./_-]|$)/i },
  ui: { label: '前端页面与接口联调', request: /页面|前端|布局|响应式|移动端|网页|网站|界面|样式|浏览器|frontend|webpage|layout|\b(css|html|ui|responsive)\b/i,
    file: /(?:^|\/)(?:web|front(?:end)?|views?|pages?|client|components?|ui)(?:[./_-]|$)|\.(?:[jt]sx|html?|vue|svelte|css|scss)$/i }
};
const skip = /^(?:node_modules|dist|out|build|coverage|venv|target|vendor|__pycache__|bin-debug)$/;
const commerce = /商城|电商|购物网站|网上商店|e[- ]?commerce|online shop/i;
const entry = /(?:^|\/)(?:index|app|server|main|cli|manage)\.\w+$|^(?:package.json|pyproject.toml|go.mod|Cargo.toml|pom.xml)$/;
const role = f => ev.testFile.test(f) ? 'test' : Object.keys(layers).find(k => layers[k].file.test(f)) || 'other';

function inventory(root, query) {
  const found = { entry: [], data: [], api: [], ui: [], test: [], other: [] };
  if (!root) return found;
  const queue = [''];
  const terms = require('./architecture').tokens(query);
  let seen = 0;
  for (let i = 0; i < queue.length && i < 90 && seen < 1400; i++) {
    const dir = queue[i];
    let list;
    try { list = fs.readdirSync(path.join(root,dir), { withFileTypes: true }); } catch { continue; }
    for (const ent of list) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink() || skip.test(ent.name)) continue;
      if (++seen > 1400) break;
      const name = dir ? dir + '/' + ent.name : ent.name;
      if (ent.isDirectory()) { if (queue.length < 120) queue.push(name); continue; }
      if (!ent.isFile() || /[\x00-\x1f]/.test(name) || name.length > 140) continue;
      if (entry.test(name)) found.entry.push(name);
      if (/\.(?:[cm]?[jt]sx?|html?|css|scss|vue|svelte|py|go|rs|java|php|rb|cs|kt|c|cpp|sql|prisma)$/i.test(name))
        found[role(name)].push(name);
    }
  }
  const score = f => terms.reduce((n,t) => n + Number(f.toLowerCase().includes(t)), 0);
  for (const group of Object.values(found)) {
    group.sort((a,b) => score(b) - score(a) || a.length - b.length || a.localeCompare(b));
    group.splice(3);
  }
  return found;
}
function ordered(nodes) {
  const remaining = [...nodes], out = [], known = new Set(nodes.map(n => n.id));
  if (known.size !== nodes.length) throw new Error('计划节点重复');
  const ready = new Set();
  while (remaining.length) {
    const pos = remaining.findIndex(n => n.after.every(id => ready.has(id)));
    if (pos < 0) throw new Error('计划存在循环或未知前置步骤');
    const [node] = remaining.splice(pos,1);
    out.push(node);
    ready.add(node.id);
  }
  return out;
}
function format(plan) {
  plan.stages = plan.nodes.map(n => (n.status === 'done' ? '✓ ' : '') + n.id + ' · ' + n.title +
    (n.files.length ? ' [' + n.files.join(', ') + ']' : '') +
    (n.after.length ? ' ← ' + n.after.join(', ') : ''));
}

function rebuild(plan, evidence, root) {
  const text = [plan.goal, ...plan.constraints].join('\n');
  const repo = inventory(root, text);
  const full = commerce.test(text) && !/(?:只|仅)(?:做|要|实现)?(?:后端|页面|前端|数据库)|仅限|front[- ]?end only/i.test(text);
  const complete = (plan.nodes || []).filter(n => n.status === 'done');
  const nodes = complete.map(n => ({ ...n }));
  const add = (id,title,after=[],files=[]) => {
    if (!nodes.some(n => n.id === id)) nodes.push({ id, title, after: [...new Set(after)], files, status: 'todo' });
    return id;
  };
  const inspect = add('inspect', '定位入口与依赖', [], repo.entry);
  let base = [inspect];
  for (let i = 0; i < plan.constraints.length; i++) {
    base = [add('constraint' + (i+1), '核对追加约束 · ' + plan.constraints[i].slice(0,140), base)];
  }
  const want = Object.keys(layers).filter(k => (full || layers[k].request.test(text) ||
    evidence.items.some(it => it.kind === 'edit' && it.files.some(f => role(f) === k))) &&
    !evidence.readonly && !plan.excluded.includes(k));
  const earlyUI = /(?:先|优先).{0,5}(?:前端|界面|页面)|(?:frontend|ui) first/i.test(plan.constraints.at(-1) || plan.goal);
  if (earlyUI && want.includes('ui')) want.splice(0,0,...want.splice(want.indexOf('ui'),1));
  plan.visual = want.includes('ui') || (evidence.readonly && layers.ui.request.test(text));
  let deps = base;
  const implementation = [];
  for (const key of want) {
    const title = earlyUI && key === 'ui' ? '先按接口约定实现前端，联调时复核' : layers[key].label;
    const id = add(key,title,deps,repo[key]);
    deps = [...base, id];
    implementation.push(id);
  }
  for (const [i,it] of evidence.items.entries()) {
    if (it.kind !== 'edit' || it.testCode || want.some(k => layers[k].request.test(it.text)) ||
        (full && commerce.test(it.text))) continue;
    const id = add('change' + (i+1),it.text.slice(0,150),base,it.files.length ? it.files.slice(0,3) : repo.other.slice(0,2));
    implementation.push(id);
  }
  deps = [...base, ...implementation];
  if (earlyUI && want.includes('ui') && want.includes('api')) deps = [add('connect','按最终接口重新联调前端',deps)];
  if (evidence.items.some(it => it.kind === 'build')) deps = [add('build','执行构建并检查产物',deps)];
  if (plan.visual) deps = [add('layout','验证手机、平板和桌面布局与交互',deps)];
  if (!evidence.omitTests && (!evidence.readonly || evidence.items.some(it => it.kind === 'test')))
    deps = [add('tests','执行相关测试与回归验证',deps,repo.test)];
  add('review','核对每条需求、改动、验证和剩余风险',deps);
  plan.nodes = ordered(nodes);
  format(plan);
  return plan;
}

function create(text, root, requirements = ev.requirements(text)) {
  const goal = String(text || '').trim();
  if (requirements.query || (!requirements.items.length && !/检查并|开发|设计|修复|实现|优化|测试项目/.test(goal))) return null;
  const plan = { phase:'定位', goal:goal.slice(0,1200), steps:0, adjustments:[], constraints:[], excluded:[],
    requirements:ev.split(goal).slice(0,40).map(t => t.slice(0,240)), nodes:[] };
  return rebuild(plan, requirements, root);
}

function update(s, name, ok, args = {}) {
  const p = s.plan;
  if (!p?.nodes) return;
  const verified = list => list.passed.some(t => t.revision === s.revision && t.evidence !== false);
  const review = ev.assess(s);
  for (const n of p.nodes) {
    const set = yes => { n.status = yes ? 'done' : 'todo'; };
    if (n.id === 'tests') set(verified(s.tests) && !s.tests.failed.length);
    else if (n.id === 'build') set(verified(s.builds) && !s.builds.failed.length);
    else if (n.id === 'layout') set([...s.builds.passed,...s.tests.passed].some(t => /^(frontend-check|browser_review|browser_flow)/.test(t.cmd) && t.revision === s.revision));
    else if (n.status !== 'done' && ok) {
      if (n.id === 'inspect') set(Boolean(s.evidence?.inspections.length || s.changedFiles.length));
      else if (n.id.startsWith('constraint')) set(Boolean(s.evidence?.inspections.length && name !== 'todo_write'));
      else if (layers[n.id]) set(s.changedFiles.some(f => role(f) === n.id));
      else if (n.id.startsWith('change')) set(review.rows[Number(n.id.slice(6))-1]?.ok);
      else if (n.id === 'connect') set(name === 'browser_flow' && !s.builds.failed.length);
      if (name === 'todo_write' && s.todos.some(t => t.status === 'completed' &&
        (t.content === n.title || (layers[n.id] && layers[n.id].request.test(t.content)))) && n.id !== 'review')
        set(true);
    }
  }
  format(p);
}
function steer(s, text, root) {
  const p = s.plan;
  if (!p) return;
  if (!p.nodes) Object.assign(p, { nodes: [], constraints: [], excluded: [], goal:s.goal });
  p.constraints.push(text.slice(0,300));
  p.requirements.push(text.slice(0,240));
  // 新约束之后必须重新安排尚未验证的结果，已实施的代码及历史证据保留。
  for (const n of p.nodes) if (['layout','build','tests','connect','review'].includes(n.id)) n.status = 'todo';
  const omit = /(?:不要|取消|跳过|不做|不改|保留原|保持原|无需|不需要|无需修改|不再改|不要修改|不要改).{0,6}/;
  for (const [key,layer] of Object.entries(layers)) {
    if (layer.request.test(text) && omit.test(text) && !p.excluded.includes(key)) p.excluded.push(key);
  }
  rebuild(p, s.evidence || ev.requirements(s.goal), root);
}
module.exports = { inventory, create, ordered, update, steer, format, role };

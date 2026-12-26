// 开源包中的单表达式回归题。只解释允许的纯表达式，不把模型输出传给 eval、vm 或子进程。
const acorn = require('acorn');
const crypto = require('node:crypto');
const source = require('./project-cases.json');
const sha = str => crypto.createHash('sha256').update(str).digest('hex');
const goals = {
  'has-flag':'命令行 -- 之后的参数必须忽略，之前的参数仍然可见。只修复返回值中的位置比较。',
  ms:'周数转毫秒的结果偏小，按自然周计算。只修改周常量初始化表达式。',
  'iota-array':'生成从 0 开始、恰好 n 个整数的数组。修复 for 循环的边界条件，不能多一项。',
  'is-fullwidth-code-point':'韩文辅音区下界 U+1100 也应计为全角。只修改下界判断，保留其他 Unicode 区间。'
};

function samples(name) {
  const all = [];
  if (name === 'has-flag') {
    for (const argv of [[],['-v'],['--','-v'],['-v','--'],['x','-v','y','--'],['x','--','y','-v'],['--'],['--','-v','--']]) {
      const position = argv.indexOf('-v'), terminatorPosition = argv.indexOf('--');
      if (position !== -1 && terminatorPosition !== -1) all.push([{position,terminatorPosition},argv.slice(0,terminatorPosition).includes('-v')]);
    }
  }
  if (name === 'ms') for (const d of [86400000,24,1440,1,0.5]) all.push([{d},d*7]);
  if (name === 'iota-array') for (const n of [0,1,3,9,21,100]) {
    for (const i of new Set([0,Math.max(0,n-1),n,n+1])) all.push([{i,n},i<n]);
  }
  if (name === 'is-fullwidth-code-point') for (const codePoint of [0,99,4351,4352,4353,4447,65536]) all.push([{codePoint},codePoint>=4352]);
  return all;
}
const operations = {
  '+':(a,b)=>a+b, '-':(a,b)=>a-b, '*':(a,b)=>a*b, '/':(a,b)=>a/b, '%':(a,b)=>a%b,
  '<':(a,b)=>a<b, '<=':(a,b)=>a<=b, '>':(a,b)=>a>b, '>=':(a,b)=>a>=b,
  '===':(a,b)=>a===b, '!==':(a,b)=>a!==b, '&&':(a,b)=>a&&b, '||':(a,b)=>a||b
};
function compute(node,vars,depth=0) {
  if (depth>20) throw Error('表达式嵌套过深');
  const next = value => compute(value,vars,depth+1);
  if (node.type==='Identifier' && Object.hasOwn(vars,node.name)) return vars[node.name];
  if (node.type==='Literal' && ['number','boolean'].includes(typeof node.value)) return node.value;
  if (node.type==='UnaryExpression' && node.operator==='!') return !next(node.argument);
  if (node.type==='UnaryExpression' && node.operator==='-') return -next(node.argument);
  if (node.type==='ConditionalExpression') return next(node.test)?next(node.consequent):next(node.alternate);
  if (['LogicalExpression','BinaryExpression'].includes(node.type) && Object.hasOwn(operations,node.operator))
    return operations[node.operator](next(node.left),next(node.right));
  throw Error('任务只允许纯算术、比较与布尔表达式');
}
function parse(s) { return acorn.parse(s,{ecmaVersion:2022}); }
function canonical(ast) { return JSON.stringify(ast,(k,v)=>['start','end','raw'].includes(k)?undefined:v); }

function prepare(fixture) {
  if (sha(fixture.source)!==fixture.sha256) throw Error('评测源版本不符');
  const broken = fixture.source.replace(fixture.after,fixture.before);
  const begin = broken.indexOf(fixture.before);
  const base = parse(broken);
  let path;
  const walk = (obj,trail) => {
    if (!obj || typeof obj!=='object' || path) return;
    if (obj.start===begin && obj.end===begin+fixture.before.length) { path=trail; return; }
    for(const k of Object.keys(obj)) walk(obj[k],trail.concat(k));
  };
  walk(base,[]);
  if (!path?.length) throw Error('无法定位题目表达式 '+fixture.name);
  const field=path.pop();
  const parent = ast=>path.reduce((node,k)=>node[k],ast);
  parent(base)[field]=null;
  const signature=canonical(base);
  const cases = samples(fixture.name);
  const verify = code => {
    try {
      if (typeof code!=='string'||code.length>fixture.source.length+1800) return false;
      const tree=parse(code);
      const node=parent(tree)[field];
      parent(tree)[field]=null;
      if (!node || canonical(tree)!==signature) return false;
      return cases.length>0 && cases.every(([vars,want])=>Object.is(compute(node,vars),want));
    } catch { return false; }
  };
  if (verify(broken)||!verify(fixture.source)) throw Error('评测判据自检失败 '+fixture.name);
  return { ...fixture,broken,taskId:sha(broken),goal:goals[fixture.name],verify,checks:cases.length };
}
function cases() { return Object.values(source).map(prepare); }

module.exports = { cases };

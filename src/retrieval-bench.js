// 每组包含入口、调用方、定义与测试。期望路径只交给评分函数，不写入检索输入。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const repo = require('./repo-map');
const fixtures = [
  ['typescript', 'chargeOrder', {
    'shop/main.ts': "import { submitCart } from './checkout';\nsubmitCart();",
    'shop/checkout.ts': "import { chargeOrder as pay } from './billing';\nexport function submitCart(){\n  return pay();\n}",
    'shop/billing.ts': 'export function chargeOrder(){ return 42; }',
    'shop/checkout.test.ts': "import { submitCart } from './checkout';\nsubmitCart();"
  }],
  ['python','issue_ticket',{
    'rail/main.py':'from service import reserve\nreserve()',
    'rail/service.py':'from .tickets import issue_ticket as issue\ndef reserve():\n    return issue()',
    'rail/tickets.py':'def issue_ticket():\n    return 9',
    'rail/test_service.py':'from service import reserve\ndef test_service():\n    assert reserve() == 9'
  }],
  ['go','ComputeTax',{
    'ledger/main.go':'package main\nfunc main(){\n  Invoice()\n}',
    'ledger/invoice.go':'package main\nfunc Invoice() int {\n  return ComputeTax()\n}',
    'ledger/tax.go':'package main\nfunc ComputeTax() int { return 7 }',
    'ledger/invoice_test.go':'package main\nimport "testing"\nfunc TestInvoice(t *testing.T){\n  Invoice()\n}'
  }],
  ['javascript','rotateKey',{
    'session/cli.js':"const { refresh } = require('./refresh');\nrefresh();",
    'session/refresh.js':"const { rotateKey } = require('./keys');\nfunction refresh(){\n  return rotateKey();\n}\nmodule.exports={refresh};",
    'session/keys.js':'function rotateKey() { return 3 }\nmodule.exports={rotateKey};',
    'session/refresh.spec.js':"const { refresh } = require('./refresh');\nrefresh();"
  }]
];
function runRetrievalBench() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-search-'));
  const root = path.join(base,'repo'), cacheDir = path.join(base,'cache');
  const write = (f,t) => {
    const p = path.join(root,f);
    fs.mkdirSync(path.dirname(p),{recursive:true});
    fs.writeFileSync(p,t);
  };
  const ms = start => Number((performance.now() - start).toFixed(3));
  try {
    for (const [,,files] of fixtures) for (const [f,src] of Object.entries(files)) write(f,src);
    for (let i=0;i<20;i++) write('misc/module'+i+'.js','function unrelated'+i+'(){ return '+i+'; }');
    const started = performance.now();
    const cold = repo.buildRepoMap(root,{cacheDir});
    const coldMs = ms(started), warm = performance.now();
    const map = repo.buildRepoMap(root,{cacheDir});
    const warmMs = ms(warm);
    const cases = [], graph = require('./architecture').buildGraph(map);
    const chains = [];
    for (const [lang,sym,files] of fixtures) {
      const [entry,caller,definition,test] = Object.keys(files);
      const trace = require('./architecture').trace(graph,definition);
      chains.push({lang,ok:map.calls.some(c=>c.from===caller && c.to===definition && c.symbol===sym) &&
        trace.callers.includes(entry) && trace.tests.includes(test)});
      for (const [kind,file] of Object.entries({入口:entry,调用方:caller,定义:definition,测试:test})) {
        const query = sym+' '+kind;
        const r = repo.searchCode(root,query,{map,limit:5});
        const top = r.results.map(x=>x.file);
        cases.push({lang,query,file,rank:top.indexOf(file)+1,top,ms:r.elapsedMs});
      }
    }
    const oldName = 'session/keys.js', newName = 'session/token.js';
    fs.renameSync(path.join(root,oldName),path.join(root,newName));
    write('session/refresh.js',fixtures[3][2]['session/refresh.js'].replace('./keys','./token'));
    const after = repo.buildRepoMap(root,{cacheDir});
    const renameOK = !after.files.some(f=>f.rel===oldName) && after.calls.some(c=>c.to===newName && c.symbol==='rotateKey')
      && after.reused === cold.scanned-2;
    const hits = cases.filter(c=>c.rank>0).length;
    return {mode:'retrieval',ok:hits===cases.length && renameOK && chains.every(c=>c.ok),
      hits,total:cases.length,hitAt5:hits/cases.length,coldMs,warmMs,files:map.scanned,reused:map.reused,
      meanQueryMs:Number((cases.reduce((n,x)=>n+x.ms,0)/cases.length).toFixed(3)),renameOK,chains,cases};
  } finally {
    fs.rmSync(base,{recursive:true,force:true});
  }
}
module.exports = { runRetrievalBench };

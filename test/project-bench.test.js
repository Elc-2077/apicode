const test = require('node:test');
const assert = require('node:assert/strict');
const os=require('node:os'),fs=require('node:fs'),path=require('node:path');
process.env.APICODE_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'apicode-hidden-test-'));
const bench=require('../src/project-bench');
const {cases}=require('../src/project-evaluation');

test('四个独立固定版本，38 条隐藏判据；支持等价补丁并拒绝修改任务外代码', () => {
  const tasks = cases();
  assert.equal(tasks.length,4);
  assert.equal(tasks.reduce((n,t)=>n+t.checks,0),38);
  for(const task of tasks){
    assert.equal(task.verify(task.source),true);
    assert.equal(task.verify(task.broken),false);
    assert.equal(task.verify(task.source+'\nconsole.log(1)'),false);
    assert.equal(task.verify(task.broken.replace(task.before,'other()')),false);
    assert.match(task.sha256,/^[a-f0-9]{64}$/);
  }
  const t=tasks.find(t=>t.name==='ms');
  assert.ok(t.verify(t.broken.replace(t.before,'7 * d')));
});

test('默认严格离线；两组复用题目、模型与预算，费用和 Token 不伪造为模型数据',async()=>{
  const r=await bench.runProjectBench({compare:true});
  assert.ok(r.ok,JSON.stringify(r.results));
  assert.equal(r.mode,'replay');
  assert.equal(r.results.length,8);
  for (let i=0;i<r.results.length;i+=2) {
    const a=r.results[i],b=r.results[i+1];
    assert.equal(a.taskId,b.taskId);
    assert.equal(a.promptSha256,b.promptSha256);
    assert.equal(a.accepted,true);
    assert.equal(b.hiddenPassed,true);
    assert.equal(a.tokens,null);
    assert.equal(a.costUSD,null);
    assert.equal(a.edits,1);
  }
  assert.match(bench.formatReport(r),/离线回放/);
  assert.throws(()=>bench.localConfig('https://example.org','x'),/回环地址/);
  await assert.rejects(bench.runProjectBench({live:true}),/模型/);
  await assert.rejects(bench.runProjectBench({limit:5}),/limit/);
});

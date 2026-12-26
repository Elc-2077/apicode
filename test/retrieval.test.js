const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const repo = require('../src/repo-map');
const code = require('../src/code-index');

test('TS/JS/Python/Go 入口、定义、调用方和测试均在前五，改名同步且命中热缓存', () => {
  const r = require('../src/retrieval-bench').runRetrievalBench();
  assert.ok(r.ok,JSON.stringify({fail:r.cases.filter(c=>!c.rank),chains:r.chains,rename:r.renameOK}));
  assert.equal(r.hits,16);
  assert.equal(r.reused,r.files);
  assert.ok(r.cases.every(c=>c.ms>=0 && c.top.length<=5));
});

test('同名歧义、别名调用、删除及改名同步，旧缓存不能再返回旧内容', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-index-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const opts = {cacheDir:path.join(root,'.cache')};
  for (const f of ['a.py','b.py']) fs.writeFileSync(path.join(root,f),'def login():\n    return 1\n');
  fs.writeFileSync(path.join(root,'main.py'),'from b import login as enter\nenter()');
  fs.writeFileSync(path.join(root,'unknown.py'),'login()');
  const m = repo.buildRepoMap(root,opts);
  assert.equal(m.calls.length,1);
  assert.equal(m.calls[0].to,'b.py');
  const idx = code.buildCodeIndex(root,opts);
  assert.equal(code.findDefinitions(idx,'login').defs.length,2);
  const src = path.join(root,'b.py');
  fs.renameSync(src,path.join(root,'auth.py'));
  fs.unlinkSync(path.join(root,'a.py'));
  assert.ok(!repo.searchCode(root,'login',{map:m}).results.some(r=>r.file==='a.py'||r.file==='b.py'));
  const m2 = repo.buildRepoMap(root,opts);
  assert.ok(!m2.calls.some(c=>c.to==='b.py'));
  assert.deepEqual(code.findDefinitions(code.buildCodeIndex(root,opts),'login').defs.map(d=>d.rel),['auth.py']);
  assert.ok(repo.formatSearchCode(repo.searchCode(root,'login',{map:m2}),200).length<=200);
});

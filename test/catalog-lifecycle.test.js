'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'apicode-market-test-'));
process.env.APICODE_HOME=path.join(root,'home');
process.env.USERPROFILE=process.env.HOME=path.join(root,'profile');
process.env.APICODE_NO_AUTO_UPDATE='1';
const mk=require('../src/marketplace');
const {discoverSkills}=require('../src/skills');
const {loadCustomTools,runCustomTool}=require('../src/custom-tools');
const {computeIntegrity}=require('../src/marketplace-integrity');
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
const version=require('../package.json').version;
const cli=(...args)=>{
  const r=cp.spawnSync(process.execPath,[path.resolve(__dirname,'../bin/cli.js'),...args],
    {encoding:'utf8',cwd:root,env:process.env,windowsHide:true,timeout:20000});
  assert.equal(r.status,0,r.stderr||String(r.error));
  return r.stdout;
};
const tools=()=>loadCustomTools(root).map(t=>t.name);
const skills=()=>discoverSkills({rootDir:root}).map(s=>s.name);

test('干净目录：随包插件搜索、安装、校验、执行、停用时升级、重启、卸载',async()=>{
  assert.ok(!tools().includes('custom_diff_review'));
  assert.match(cli('plugin','search','--bundled','diff'),/diff-review/);
  assert.match(cli('plugin','install','bundled:diff-review'),/已安装/);
  assert.ok(cli('plugin','verify','diff-review').includes(version));
  assert.ok(tools().includes('custom_diff_review'));
  const diff=['--- a/main.js','+++ b/main.js','@@ -3,1 +3,2 @@','-old','+console.log("private")','+debugger'].join('\n');
  const summary=await runCustomTool(loadCustomTools(root),'custom_diff_review',{diff},{});
  assert.match(summary,/main\.js.*\+2 −1.*3 行有调试输出/);
  assert.doesNotMatch(summary,/private/);
  cli('plugin','disable','diff-review');
  assert.ok(!tools().includes('custom_diff_review'));
  assert.equal(mk.loadPlugins(root,{includeDisabled:true}).find(p=>p.name==='diff-review').tools.length,0);
  cli('plugin','upgrade','diff-review');
  assert.ok(!tools().includes('custom_diff_review'));
  cli('plugin','enable','diff-review');
  assert.ok(tools().includes('custom_diff_review'));
  cli('plugin','remove','diff-review');
  assert.ok(!tools().includes('custom_diff_review'));
});
test('全局安装独立于项目，测试日志分类能定位且不泄露原文，本地篡改阻止加载与覆盖',async()=>{
  const opts={global:true,rootDir:root,type:'plugin'};
  const result=await mk.installPlugin('bundled:test-triage',opts);
  assert.equal(result.ok,true,result.error);
  assert.equal(mk.verifyInstalled(result.name,{...opts,global:false}).ok,false);
  const text=await runCustomTool(loadCustomTools(root),'custom_test_triage',
    {log:'AssertionError: sensitive input\n    at fn (app.test.js:20:7)'},{});
  assert.match(text,/断言不符.*app\.test\.js:20/);
  assert.doesNotMatch(text,/sensitive/);
  fs.appendFileSync(path.join(result.dir,'index.js'),'\n// local change\n');
  assert.equal(mk.verifyInstalled(result.name,opts).ok,false);
  assert.ok(!tools().includes('custom_test_triage'));
  assert.equal((await mk.upgradeInstalled(result.name,opts)).ok,false);
  assert.match(fs.readFileSync(path.join(result.dir,'index.js'),'utf8'),/local change/);
  assert.equal(mk.removePlugin(result.name,{...opts,global:false}).ok,false);
  assert.ok(mk.removePlugin(result.name,opts).ok);
});
test('随包技能在发现列表中真实启停，并保留升级前的禁用状态',async()=>{
  const name='form-review';
  assert.match(cli('skill','search','--bundled','form'),/form-review/);
  cli('skill','install','bundled:'+name);
  assert.ok(skills().includes(name));
  assert.ok(cli('skill','verify',name).includes(version));
  cli('skill','disable',name);
  assert.ok(!skills().includes(name));
  assert.match(cli('skill','list'),/✗ form-review/);
  cli('skill','upgrade',name);
  assert.ok(!skills().includes(name));
  cli('skill','enable',name);
  assert.ok(skills().includes(name));
  cli('skill','remove',name);
  assert.ok(!skills().includes(name));
  const r=await mk.installSkill('bundled:regression-check',{rootDir:root});
  assert.ok(r.ok,r.error);
  assert.ok(skills().includes('regression-check'));
  fs.appendFileSync(path.join(r.dir,'SKILL.md'),'\nA local change.');
  assert.ok(!skills().includes('regression-check'));
  assert.ok(mk.removeSkill('regression-check',{rootDir:root,global:false}).ok);
});

function catalog(ver,extra=false) {
  const name='upgrade-example';
  const files={
    'apicode-plugin.json':Buffer.from(JSON.stringify({name,version:ver,main:'index.js'})),
    'index.js':Buffer.from("exports.tools=[{name:'sample',run:()=>"+JSON.stringify(ver)+"}];")
  };
  if (extra) files['obsolete.txt']=Buffer.from('old');
  const item={name,version:ver,path:'plugins/'+name,files:Object.keys(files),
    integrity:computeIntegrity(Object.entries(files).map(([rel,content])=>({rel,content})))};
  const fetchImpl=async url=>url.endsWith('/index.json') ?
    {ok:true,json:async()=>({plugins:[item],skills:[]})} :
    {ok:true,arrayBuffer:async()=>files[url.split('/').at(-1)]};
  return {item,files,fetchImpl};
}
test('远程升级 1.0.0 → 当前版本，损坏包、降级和切换失败均保留可运行的旧版本',async t=>{
  const old=catalog('1.0.0',true),next=catalog(version),bad=catalog('1.1.0');
  const name=old.item.name;
  const options={type:'plugin',rootDir:root,indexUrl:'https://fixture.invalid/index.json'};
  const install=await mk.installFromCatalog(old.item,{...options,fetchImpl:old.fetchImpl});
  assert.ok(install.ok,install.error);
  const actual=()=>runCustomTool(loadCustomTools(root),'custom_sample',{}, {});
  assert.equal(await actual(),'1.0.0');
  bad.files['index.js']=Buffer.from('tampered');
  assert.match((await mk.upgradeInstalled(name,{...options,fetchImpl:bad.fetchImpl})).error,/完整性/);
  assert.equal(await actual(),'1.0.0');
  const move=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (path.basename(from)==='next' && to===install.dir) throw Error('模拟占用');
    return move(from,to);
  });
  const failure=await mk.upgradeInstalled(name,{...options,fetchImpl:next.fetchImpl});
  assert.match(failure.error,/模拟占用/);
  assert.equal(await actual(),'1.0.0');
  t.mock.restoreAll();
  const ok=await mk.upgradeInstalled(name,{...options,fetchImpl:next.fetchImpl});
  assert.equal(ok.previousVersion,'1.0.0');
  assert.equal(await actual(),version);
  assert.ok(!fs.existsSync(path.join(install.dir,'obsolete.txt')));
  const down=await mk.upgradeInstalled(name,{...options,fetchImpl:old.fetchImpl});
  assert.match(down.error,/降级/);
  assert.equal(await actual(),version);
  assert.equal(mk.removePlugin(name,options).ok,true);
});

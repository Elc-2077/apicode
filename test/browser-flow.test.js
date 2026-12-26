'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-flow-test-'));
process.env.APICODE_HOME = dir;
const { executeTool } = require('../src/agent-tools');
const { validate, runFlow, preview } = require('../src/browser-flow');
const args = {
  url: 'https://example.test/login?user=do-not-show',
  steps: [
    {action:'fill', selector:'#test', value:'private-test-value'},
    {action:'click', selector:'#login'},
    {action:'expect', selector:'#status', text:'OK'}
  ]
};
test.after(() => fs.rmSync(dir, {recursive:true, force:true}));
function mockBrowser() {
  const b = {
    inputs:[], clicks:[], cleared:0, visits:[], redirected:false,
    async send(method,params) {
      if (method === 'Emulation.setDeviceMetricsOverride') b.width = params.width;
      if (method === 'Emulation.clearDeviceMetricsOverride') b.cleared++;
    },
    async goto(url) { b.visits.push([url,b.width]); return {ok:true}; },
    onEvent(fn) { b.listener=fn; return () => {b.listener=null;}; },
    async eval(code) {
      if (code === 'location.href') return b.redirected ? 'https://other.test/' : args.url;
      if (code.includes('scrollWidth')) return {width:b.width,overflow:0,covered:[]};
      return 'ok';
    },
    async type(text) { b.inputs.push(text); },
    async click(sel) { b.clicks.push(sel); }
  };
  return b;
}
test('流程只接受测试地址和受限的操作，必须以业务断言结束', () => {
  assert.throws(() => validate({...args,url:'javascript:void(0)'},dir));
  assert.throws(() => validate({...args,url:'https://demo:pass@example.test/'},dir));
  assert.throws(() => validate({...args,url:pathToFileURL(__filename).href},dir), /不在项目内/);
  assert.throws(() => validate({...args,steps:args.steps.slice(0,2)},dir),/expect/);
  assert.throws(() => validate({...args,steps:[{action:'eval',selector:'body'}]},dir));
  assert.doesNotMatch(preview(args), /private-test-value|do-not-show/);
});
test('计划模式、拒绝确认和未提供确认途径时不会触发提交', async () => {
  const b = mockBrowser(), ctx = {rootDir:dir,config:{frontendBrowser:b}};
  assert.match(await executeTool('browser_flow',args,{...ctx,mode:'plan'}),/计划模式/);
  assert.match(await executeTool('browser_flow',args,{...ctx,confirm:({preview}) => {
    assert.match(preview,/3 次/);
    assert.doesNotMatch(preview,/private-test-value|do-not-show/);
    return false;
  }}),/拒绝/);
  assert.match(await executeTool('browser_flow',args,ctx),/确认/);
  assert.equal(b.visits.length,0);
});
test('完整流程独立访问三次，失败后复测沿用编号，报告不包含输入值和查询参数', async () => {
  const b=mockBrowser(), results=[];
  const ctx={rootDir:dir,config:{frontendBrowser:b},currentRevision:()=>5,recordTestResult:r=>results.push(r)};
  b.redirected=true;
  const fail=await runFlow(args,ctx);
  assert.equal(fail.report.ok,false);
  assert.match(fail.text,/其他来源/);
  assert.equal(b.inputs.length,0);
  b.redirected=false;
  const pass=await runFlow(args,ctx);
  assert.equal(pass.report.ok,true);
  assert.equal(pass.report.id,fail.report.id);
  assert.notEqual(pass.file,fail.file);
  assert.deepEqual(b.visits.slice(3).map(v=>v[1]),[390,768,1440]);
  assert.equal(b.cleared,6);
  assert.equal(b.listener,null);
  assert.equal(b.clicks.length,3);
  assert.equal(b.inputs.length,3);
  assert.doesNotMatch(fs.readFileSync(pass.file,'utf8'),/private-test-value|do-not-show/);
  assert.deepEqual(results.map(r=>[r.ok,r.revision]),[[false,5],[true,5]]);
});
test('取消后释放浏览器锁，异常信息不披露测试输入', async () => {
  const controller = new AbortController(), b = mockBrowser();
  const ctx = {rootDir:dir,config:{frontendBrowser:b}};
  b.type=async()=>controller.abort();
  await assert.rejects(runFlow(args,{...ctx,signal:controller.signal}), {name:'AbortError'});
  assert.equal(b.cleared,1);
  assert.equal(b.listener,null);
  b.type=async text=>{throw Error('error '+text);};
  const r=await runFlow(args,ctx);
  assert.equal(r.report.ok,false);
  assert.doesNotMatch(r.text,/private-test-value/);
});

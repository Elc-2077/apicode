// 用本机 Chrome / Edge 独立复现，再检查修复，所有账号与数据都在临时页面。
const assert = require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {pathToFileURL}=require('node:url');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apicode-form-check-'));
process.env.APICODE_HOME=path.join(dir,'state');
const flow=require('../src/browser-flow');
const state=require('../src/task-state');
const file=path.join(dir,'index.html');
const html=bad=>'<!doctype html><html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width">'+
  '<style>body{font:18px sans-serif;margin:20px}input,button{display:block;box-sizing:border-box;width:100%;max-width:340px;height:44px;margin:8px 0}'+
  (bad?'@media (max-width:500px){#cover{position:fixed;inset:0;background:rgba(0,0,0,.25);z-index:3}body{width:650px}}':'')+
  '</style></head><body><form id="login"><input id="account" required><input id="pwd" type="password" required><button id="submit">登录</button></form>'+
  '<form hidden id="contact"><strong id="greeting">已登录</strong><input id="message" required><button id="send">提交</button></form>'+
  '<div id="out" role="status"></div><div id="cover"></div><script>'+
  (bad?'console.error("故障注入")':'')+
  ';const el=id=>document.getElementById(id); el("login").onsubmit=e=>{e.preventDefault();if(el("account").value==="example" && el("pwd").value==="demo-only"){el("login").hidden=true;el("contact").hidden=false;}};'+
  'el("contact").onsubmit=e=>{e.preventDefault();if(el("message").value==="sample")el("out").textContent="已收到表单"};</script></body></html>';
const args={url:pathToFileURL(file).href,steps:[
  {action:'fill',selector:'#account',value:'example'},{action:'fill',selector:'#pwd',value:'demo-only'},
  {action:'click',selector:'#submit'},{action:'expect',selector:'#greeting',text:'已登录'},
  {action:'fill',selector:'#message',value:'sample'},{action:'click',selector:'#send'},
  {action:'expect',selector:'#out',text:'已收到表单'}
]};
async function main(){
  const s=state.createTaskState('表单验证');
  const ctx={rootDir:dir,config:{browserFlowStepMs:1200},currentRevision:()=>s.revision,recordTestResult:r=>state.recordTestResult(s,r)};
  fs.writeFileSync(file,html(true));
  state.recordEdit(s,'index.html');
  const failed=await flow.runFlow(args,ctx);
  console.log(failed.text);
  assert.equal(failed.report.ok,false);
  assert.match(failed.text,/遮挡/);
  assert.match(failed.text,/溢出/);
  assert.ok(failed.report.viewports.every(v=>v.consoleErrors>0));
  assert.equal(state.evaluateAcceptance(s).ok,false);
  fs.writeFileSync(file,html(false));
  state.recordEdit(s,'index.html');
  const fixed=await flow.runFlow(args,ctx);
  console.log(fixed.text);
  assert.ok(fixed.report.ok);
  assert.equal(fixed.report.id,failed.report.id);
  assert.notEqual(fixed.file,failed.file);
  assert.equal(fixed.report.viewports.length,3);
  assert.ok(fixed.report.viewports.every(v=>v.passedSteps===7 && v.checks===3));
  assert.doesNotMatch(fs.readFileSync(fixed.file,'utf8'),/demo-only|example|sample/);
  assert.ok(state.evaluateAcceptance(s).ok);
  if (process.argv[2]) {
    fs.writeFileSync(process.argv[2],JSON.stringify({before:failed.report,after:fixed.report},null,2)+'\n',{encoding:'utf8',flag:'wx'});
  }
}
main().catch(err=>{console.error(err);process.exitCode=1;});

'use strict';
// 以全新用户目录启动 VS Code 的扩展测试宿主，不读取或更改个人工作区配置。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const base = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-vscode-'));
const root = path.resolve(__dirname,'..');
const env={...process.env,APICODE_TEST_DIR:base,APICODE_HOME:path.join(base,'apicode'),
  APICODE_NO_AUTO_UPDATE:'1',NO_PROXY:'localhost,127.0.0.1'};
for (const key of ['APICODE_API','APICODE_MODEL','VSCODE_IPC_HOOK_CLI','ELECTRON_RUN_AS_NODE','NODE_OPTIONS','NODE_PATH']) delete env[key];
const code=process.argv[2] || (process.platform==='win32'
  ? path.join(process.env.LOCALAPPDATA,'Programs','Microsoft VS Code','Code.exe') : 'code');
const output=path.join(base,'result.json');
const settings=path.join(base,'data','User');
const workspace=path.join(base,'workspace');
fs.mkdirSync(workspace);
fs.mkdirSync(settings,{recursive:true});
fs.writeFileSync(path.join(settings,'settings.json'),JSON.stringify({
  'apicode.cliPath':path.join(root,'bin','cli.js'),
  'update.mode':'none','telemetry.telemetryLevel':'off','extensions.autoUpdate':false,
  'extensions.ignoreRecommendations':true,'extensions.autoCheckUpdates':false,
  'files.autoSave':'off','files.hotExit':'off','editor.detectIndentation':false,
  'workbench.editor.enablePreview':false,'workbench.editor.languageDetection':false,
  'workbench.startupEditor':'none','security.workspace.trust.enabled':false
}));
console.log('VS Code · '+base);
const child=spawn(code,[
  '--user-data-dir='+path.join(base,'data'),'--extensions-dir='+path.join(base,'extensions'),
  '--disable-gpu','--disable-extensions','--disable-workspace-trust','--disable-updates',
  '--skip-release-notes','--skip-welcome','--disable-telemetry','--new-window',
  '--extensionDevelopmentPath='+path.join(root,'extensions','vscode'),
  '--extensionTestsPath='+path.join(root,'extensions','vscode','test','integration.js'),
  workspace
],{env,stdio:'inherit',windowsHide:true,cwd:base});
const timer=setTimeout(()=>{child.kill();console.error('VS Code 宿主测试超时');process.exitCode=1;},100000);
child.once('error',err=>{console.error(err.message);process.exitCode=1;clearTimeout(timer);});
child.once('close',code=>{
  clearTimeout(timer);
  let result;
  try { result=JSON.parse(fs.readFileSync(output,'utf8')); } catch {}
  if (code!==0 || !result?.ok) {
    console.error('扩展测试未通过',code,result?.error||'未获取测试报告');
    process.exitCode=1;
  } else console.log(JSON.stringify(result));
});

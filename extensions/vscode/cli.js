'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

function resolveCli(setting) {
  // 不从打开的工作区、项目 node_modules 或 shell 搜索路径加载代码。
  const file='api-code-cli/bin/cli.js';
  const candidates = setting ? [setting] : [
    ...[process.env.APPDATA && path.join(process.env.APPDATA,'npm'),process.env.npm_config_prefix]
      .filter(Boolean).map(prefix=>path.join(prefix,'node_modules',file)),
    ...['/usr/local','/opt/homebrew','/usr',path.join(os.homedir(),'.npm-global')]
      .filter(base=>process.platform!=='win32' || path.isAbsolute(base) && !base.startsWith('/'))
      .map(prefix=>path.join(prefix,'lib/node_modules',file))
  ];
  for (const entry of candidates) {
    if (!path.isAbsolute(entry) || !/\.(?:js|cjs)$/i.test(entry)) continue;
    try { if (fs.statSync(entry).isFile()) return fs.realpathSync(entry); } catch {}
  }
  throw Error('找不到 Apicode CLI。请在用户设置 apicode.cliPath 填写 api-code-cli/bin/cli.js 的绝对路径。');
}

function propose(payload, setting, token) {
  const script = resolveCli(setting);
  if (token?.isCancellationRequested) return Promise.resolve(null);
  return new Promise((resolve,reject)=>{
    const env={...process.env,ELECTRON_RUN_AS_NODE:'1',APICODE_NO_AUTO_UPDATE:'1'};
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const child=spawn(process.execPath,[script,'ide-edit'],{
      cwd:path.dirname(script),stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true,env
    });
    let finished=false, subscription, data='', error='';
    const timer=setTimeout(()=>finish(Error('Apicode 请求超时，文档未修改。')),100000);
    function finish(e, result) {
      if (finished) return;
      finished=true;
      clearTimeout(timer);
      subscription?.dispose();
      if (child.exitCode===null) child.kill();
      if (e) reject(e);
      else resolve(result);
    }
    subscription=token?.onCancellationRequested(()=>finish(null,null));
    child.on('error',()=>finish(Error('Apicode CLI 启动失败。')));
    child.stdin.on('error',()=>finish(Error('Apicode 请求中断。')));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data',d=>{
      data+=d;
      if (data.length>1100000) finish(Error('Apicode 返回的数据过大。'));
    });
    child.stderr.on('data',d=>{if(error.length<500) error+=d.slice(0,500);});
    child.on('close',code=>{
      if (finished) return;
      if (code!==0) return finish(Error(error.match(/apicode: ([^\r\n]{1,200})/)?.[1] ||
        'Apicode 请求失败，请检查 CLI 版本和当前模型。'));
      try {
        const result=JSON.parse(data);
        if (result.version!==1 || !Array.isArray(result.hunks)) throw Error();
        finish(null,result.hunks);
      } catch { finish(Error('无法读取 Apicode 分块建议，请检查 CLI 版本。')); }
    });
    child.stdin.end(JSON.stringify(payload),'utf8');
  });
}
module.exports={propose,resolveCli};

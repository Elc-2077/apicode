'use strict';
// npm run test:package 验证真实 tarball。隔离运行目录、用户配置和依赖搜索路径。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const pkg = require('../package.json');
const src = path.resolve(__dirname,'..');
const base=fs.mkdtempSync(path.join(os.tmpdir(),'apicode-install-'));
const install=path.join(base,'install');
const project=path.join(base,'workspace');
const env={...process.env,APICODE_HOME:path.join(base,'home'),APICODE_NO_AUTO_UPDATE:'1',APICODE_NO_WHATS_NEW:'1'};
delete env.NODE_PATH;
delete env.NODE_OPTIONS;
// npm run 在部分版本会注入仅适用于全局安装的 allow-scripts 参数。
// 子进程只做禁用安装脚本的离线项目安装，不能继承该全局选项。
for (const key of Object.keys(env)) if (/^npm_config_allow_scripts$/i.test(key)) delete env[key];
function run(cwd,args) {
  return execFileSync(process.execPath,args,{cwd,env,encoding:'utf8',windowsHide:true,timeout:120000}).trim();
}
function npm(...args) {
  return run(src,[process.env.npm_execpath,...args,'--offline','--ignore-scripts','--no-audit','--no-fund','--json']);
}
try {
  fs.mkdirSync(install);
  fs.mkdirSync(project);
  const [pack]=JSON.parse(npm('pack','--pack-destination',base));
  npm('install','--omit=dev','--no-save','--prefix',install,path.join(base,pack.filename));
  const dir=path.join(install,'node_modules',pkg.name);
  const cli=(...args)=>run(project,[path.join(dir,'bin','cli.js'),...args]);
  assert.equal(cli('--version'),pkg.version);
  const notes = require(path.join(dir,'src/whats-new')).entryFor(pkg.version);
  assert.ok(cli('whats-new').includes('v' + pkg.version + ' — ' + notes.title));
  assert.ok(cli('whats-new',pkg.version).includes(notes.items[0].text));
  const core=JSON.parse(cli('bench','--json'));
  assert.ok(core.ok && core.results.some(r=>r.ok && r.name.includes('code-index: AST')));
  assert.ok(core.results.some(r=>r.ok && r.name.includes('仓库内置目录校验')));
  const search=JSON.parse(cli('bench','--retrieval','--json'));
  assert.ok(search.ok && search.renameOK && search.hitAt5===1);
  const replay=JSON.parse(cli('bench','--projects','--compare','--json'));
  assert.ok(replay.ok && replay.results.length===8);
  for(const [type,name] of [['plugin','diff-review'],['skill','form-review']]) {
    cli(type,'install','bundled:'+name);
    assert.ok(cli(type,'verify',name).includes(pkg.version));
    cli(type,'disable',name);
    assert.ok(cli(type,'list').includes('✗ '+name));
    cli(type,'upgrade',name);
    cli(type,'enable',name);
    assert.ok(cli(type,'list').includes('✓ '+name));
    cli(type,'remove',name);
    assert.ok(!fs.existsSync(path.join(project,'.apicode',type+'s',name)));
  }
  console.log(pack.filename,pack.integrity,'· 生产安装、核心检查、检索、项目回放和插件/技能验证通过');
} finally {
  fs.rmSync(base,{recursive:true,force:true});
}

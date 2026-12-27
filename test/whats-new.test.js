'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {spawnSync} = require('node:child_process');
const {stripVTControlCharacters: strip} = require('node:util');
const ansi = require('../src/tui/ansi');
const wn = require('../src/whats-new');
const {version} = require('../package.json');
const {handleFixedCommand} = require('../src/cli/commands');
const cli = path.join(__dirname,'../bin/cli.js');

function isolated(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-notes-'));
  const oldLevel=ansi.colorLevel();
  const flags=['APICODE_HOME','APICODE_NO_SPLASH','APICODE_NO_ANIM','APICODE_NO_WHATS_NEW','APICODE_WHATS_NEW_DURATION'];
  const saved=Object.fromEntries(flags.map(k=>[k,process.env[k]]));
  for(const key of flags) delete process.env[key];
  process.env.APICODE_HOME=home;
  ansi.setColorLevel(3);
  t.after(()=>{
    ansi.setColorLevel(oldLevel);
    for(const [key,val] of Object.entries(saved)) {
      if (val===undefined) delete process.env[key];
      else process.env[key]=val;
    }
    fs.rmSync(home,{recursive:true,force:true,maxRetries:4});
  });
  const writes=[];
  const out={isTTY:true,columns:80,rows:24,write:s=>writes.push(strip(s))};
  return {home,writes,out,inp:new EventEmitter(),duration:0.6,version};
}

test('当前版本与内置说明一致，1.25.11 补齐此前四版且没有把历史条目当作新内容',()=>{
  assert.equal(wn.CHANGELOG[0].version,version);
  const text=wn.formatPlain('1.25.11');
  assert.deepEqual(Array.from(text.matchAll(/^v(\S+) — /gm),m=>m[1]),['1.25.11','1.25.10','1.25.9','1.25.8','1.25.7']);
  for(const term of ['Claude','/mod','Ultra','Persistent','模型','VS Code']) assert.ok(text.includes(term),term);
  assert.equal(wn.entryFor('999.0.0'),undefined);
  assert.match(wn.formatPlain('999.0.0'),/未找到/);
  assert.doesNotMatch(wn.formatPlain('999.0.0'),/分组工具|Ultra/);
  assert.ok(!wn.shouldShow('999.0.0',{force:true}));
});

test('彩色开屏在最小窗口和短时长下也能读到全部重点及回看方式',t=>{
  isolated(t);
  for(const [w,h] of [[80,24],[95,25],[120,30],[165,44]]) {
    for(const level of [1,2,3]) {
      ansi.setColorLevel(level);
      for(const duration of [0.5,6]) {
        const rows=wn.renderWhatsNew(duration*0.65,w,h,{duration,version:'1.25.11'});
        assert.equal(rows.length,h);
        assert.ok(rows.every(s=>ansi.visWidth(s)===w));
        const frame=strip(rows.join('\n'));
        for(const s of ['v1.25.11','1.25.10','Claude','1.25.9','Persistent','/mod','1.25.8','选模型','1.25.7','VS Code','/whats-new 随时回看']) {
          assert.ok(frame.includes(s),w+'x'+h+' missing '+s);
        }
      }
    }
  }
});

test('1.25.10 曾经标记为已展示，升级后恢复更新页，重复启动不打扰，手动回看不修改记录',async t=>{
  const opts=isolated(t);
  wn.markShown('1.25.10');
  assert.equal(await wn.maybePlay(opts),true);
  const screen=opts.writes.join('');
  assert.ok(screen.includes(wn.entryFor(version).title));
  assert.equal(wn.readState().lastVersion,version);
  const state=fs.readFileSync(wn.stateFile(),'utf8');
  assert.equal(await wn.maybePlay(opts),false);
  wn.notifyIfNeeded(version,{showInfo:()=>assert.fail('重复提醒')});
  const feedback=[];
  for(const input of ['/whats-new','/whats-new v1.25.9','/whats-new 9.87.65']) {
    await handleFixedCommand(input,{}, {print:s=>feedback.push(strip(s)),drawInputLine(){}},{});
  }
  assert.match(feedback[0],/更新内容/);
  assert.match(feedback[1],/Persistent/);
  assert.doesNotMatch(feedback[1],/1\.25\.10|1\.25\.8/);
  assert.match(feedback[2],/未找到/);
  assert.equal(fs.readFileSync(wn.stateFile(),'utf8'),state);
});

test('过小或无色终端只给一次简短提示，大窗口仍能看完整内容，跳过后正常结束',async t=>{
  const opts=isolated(t);
  wn.markShown('1.25.10');
  const notices=[];
  const ui={showInfo:s=>notices.push(s)};
  opts.out.columns=69;
  assert.equal(await wn.maybePlay(opts),false);
  wn.notifyIfNeeded(version,ui);
  opts.out.columns=100;
  ansi.setColorLevel(0);
  assert.equal(await wn.maybePlay(opts),false);
  wn.notifyIfNeeded(version,ui);
  assert.equal(notices.length,1);
  assert.ok(notices[0].includes('/whats-new'));
  assert.equal(wn.readState().lastVersion,'1.25.10');
  ansi.setColorLevel(3);
  const playing=wn.maybePlay(opts);
  opts.inp.emit('data',' ');
  assert.equal(await playing,true);
  assert.equal(wn.readState().lastVersion,version);
  assert.equal(opts.inp.listenerCount('data'),0);
});

test('关闭提示、非终端及输出失败都不消耗首次展示，手动查询仍然可用',async t=>{
  const opts=isolated(t);
  for(const k of ['APICODE_NO_SPLASH','APICODE_NO_ANIM','APICODE_NO_WHATS_NEW']) {
    process.env[k]='1';
    assert.equal(await wn.maybePlay(opts),false);
    wn.notifyIfNeeded(version,{showInfo:()=>assert.fail('已关闭提示')});
    delete process.env[k];
  }
  assert.equal(await wn.maybePlay({...opts,out:{...opts.out,isTTY:false}}),false);
  assert.equal(await wn.maybePlay({...opts,out:{...opts.out,write(){throw new Error('closed');}}}),false);
  assert.equal(fs.existsSync(wn.stateFile()),false);
  assert.match(wn.formatPlain(version),/更新内容/);
});

test('独立终端命令无配置也能查看，不进入 REPL，不把无效版本替换为最新版本',t=>{
  const {home}=isolated(t);
  const run=(...args)=>spawnSync(process.execPath,[cli,...args],{
    env:{...process.env,APICODE_NO_AUTO_UPDATE:'1',APICODE_NO_WHATS_NEW:'1'},
    cwd:home,stdio:['ignore','pipe','pipe'],encoding:'utf8',windowsHide:true,timeout:15000
  });
  const recent=run('whats-new');
  assert.equal(recent.status,0,recent.stderr);
  assert.equal(recent.stdout.trim(),wn.formatPlain(version).trim());
  const single=run('--whats-new','1.25.7');
  assert.equal(single.status,0,single.stderr);
  assert.match(single.stdout,/VS Code/);
  assert.doesNotMatch(single.stdout,/1\.25\.8|1\.25\.6/);
  const missing=run('whats-new','9.99.99');
  assert.match(wn.formatPlain(version,'v'),/未找到/);
  assert.equal(missing.status,1);
  assert.match(missing.stdout,/未找到/);
  assert.equal(fs.existsSync(wn.stateFile()),false);
  assert.equal(fs.existsSync(path.join(home,'config.json')),false);
});

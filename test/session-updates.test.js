const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-update-session-'));
process.env.APICODE_HOME = home;
delete process.env.APICODE_NO_AUTO_UPDATE;
const updater = require('../src/updater');
const { watchUpdates, sessionUpdate, checkAndAutoUpdate, saveUpdateState } = updater;
const ansi = require('../src/tui/ansi');
const { drawStatsRow, PAL } = require('../src/tui/dock-renderer');
const statePath = name => path.join(home, name + '.json');
const currentVersion = '1.2.3';
const flush = () => new Promise(resolve => setImmediate(resolve));

test('会话运行期间发现发布，重新进入立即显示缓存，网络中断保留提示，退出停止轮询', async t => {
  const stateFile = statePath('watch');
  const received = [];
  let calls = 0, version = currentVersion, tick;
  const start = Date.now();
  let time = start;
  t.mock.method(Date, 'now', () => time);
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    assert.equal(ms, 60000);
    tick = fn;
    return { unref() {} };
  });
  const options = { currentVersion, stateFile, onChange: u => received.push(u),
    fetchLatest: async () => { calls++; if (!version) throw Error('offline'); return version; } };
  const stop = watchUpdates(options);
  await flush();
  assert.deepEqual(received, []);
  version = '1.2.4';
  time += 60000;
  await tick();
  assert.equal(calls,1);
  time = start + 15 * 60000;
  await tick();
  assert.deepEqual(received,[{version, status:'available'}]);
  stop();
  await tick();
  assert.equal(calls,2);
  const close = watchUpdates(options);
  assert.equal(received[1].version,version);
  await flush();
  assert.equal(calls,2);
  time += 16 * 60000;
  version = null;
  await tick();
  assert.equal(calls,3);
  assert.equal(received.length,2);
  version = currentVersion;
  time += 16 * 60000;
  await tick();
  assert.equal(received.at(-1),null);
  close();
});

test('禁用后台检查时不访问网络或显示缓存，关闭后忽略未返回的请求',async t=>{
  const stateFile = statePath('closed');
  const latestVersion = '2.0.0';
  saveUpdateState({latestVersion},stateFile);
  let changes = 0, calls = 0;
  const opts = {currentVersion,stateFile,onChange:()=>changes++,fetchLatest:async()=>{ calls++; return latestVersion; }};
  watchUpdates({...opts,enabled:false})();
  process.env.APICODE_NO_AUTO_UPDATE = '1';
  try { watchUpdates(opts)(); } finally { delete process.env.APICODE_NO_AUTO_UPDATE; }
  assert.equal(changes+calls,0);
  let finish;
  const stop = watchUpdates({...opts,fetchLatest:()=>new Promise(resolve=>{finish=resolve;})});
  stop();
  finish('2.1.0');
  await flush();
  assert.equal(changes,1);
  assert.equal(updater.loadUpdateState(stateFile).latestVersion,latestVersion);
  assert.equal(sessionUpdate({latestVersion:'2.0.0\x1b[2J'},currentVersion),null);
  assert.equal(sessionUpdate({latestVersion},latestVersion),null);
});

test('自动安装等待任务空闲，安装一次后提示重启，不会反复安装',async()=>{
  let busy = true, installed = 0;
  const version = '1.3.0', stateFile = statePath('busy');
  const opts = {currentVersion, stateFile, autoInstall:true, isBusy:()=>busy,
    fetchLatest:async()=>version, skipVerify:true, install:async()=>{installed++;return {ok:true};}};
  const first = await checkAndAutoUpdate(opts);
  assert.equal(sessionUpdate(first.state,currentVersion).status,'deferred');
  assert.equal(installed,0);
  busy = false;
  const done = await checkAndAutoUpdate(opts);
  assert.equal(sessionUpdate(done.state,currentVersion).status,'installed');
  await checkAndAutoUpdate({...opts,now:Date.now()+updater.CHECK_INTERVAL_MS+1});
  assert.equal(installed,1);
});

test('自动安装失败后保留手动命令，开启自动安装时重新核对已缓存的新版本',async()=>{
  const stateFile = statePath('failure');
  const opts = {currentVersion,stateFile,fetchLatest:async()=>'2.0.0'};
  await checkAndAutoUpdate(opts);
  const failed = await checkAndAutoUpdate({...opts,autoInstall:true,skipVerify:true,
    install:async()=>({ok:false,error:'offline'})});
  assert.equal(failed.ok,false);
  const update = sessionUpdate(failed.state,currentVersion);
  assert.equal(update.status,'failed');
  assert.match(ansi.stripAnsi(drawStatsRow(100,{status:{update}})),/自动安装失败 · \/update/);
});

test('更新提示在灰色会话统计旁使用橙色，长内容、窄窗口和无色模式不换行',t=>{
  const level = ansi.colorLevel();
  t.after(()=>ansi.setColorLevel(level));
  const status = {sessionTokens:'1,234',sessionCost:'0.0123',update:{version:'1.25.3',status:'available'}};
  ansi.setColorLevel(3);
  const row = drawStatsRow(100,{status});
  assert.ok(row.includes(ansi.fgSeq(PAL.accent)));
  assert.match(ansi.stripAnsi(row),/会话: 1,234 tokens \(\$0.0123\) 新版本 v1.25.3 · \/update/);
  for (const mode of [0,1,2,3]) {
    ansi.setColorLevel(mode);
    for (const width of [18,27,38,45,56,80,100]) {
      const text = drawStatsRow(width,{status});
      assert.equal(ansi.visWidth(text),width);
      if (mode === 0) assert.ok(!text.includes('\x1b'));
      assert.match(ansi.stripAnsi(text),/v1\.25\.3/);
    }
  }
  status.update.status='installed';
  assert.match(ansi.stripAnsi(drawStatsRow(90,{status})),/重启生效/);
  assert.doesNotMatch(ansi.stripAnsi(drawStatsRow(90,{})),/新版本|\/update/);
});

test('界面刷新费用、切换忙碌状态不清除新版提示，清理只执行一次',()=>{
  const Dock = require('../src/repl-dock-ui');
  let closed = 0;
  const ui = new Dock({model:'test'}, {term:{width:90,height:25},out:{write(){}},animate:false,
    intro:false,onCleanup:()=>closed++});
  ui.setSessionUpdate({version:'1.4.2',status:'available'});
  ui.setBusy(true);
  ui.updateStats({totalTokens:58,cost:0.01});
  ui._tick();
  assert.match(ansi.stripAnsi(ui._lastRows.at(-2)),/会话: 58.*新版本 v1.4.2/);
  ui.cleanup();
  ui.cleanup();
  assert.equal(closed,1);
});

test('autoupdate 在隔离配置中切换，保留原有设置且不会覆盖损坏的文件',()=>{
  const tmp = fs.mkdtempSync(path.join(home,'config-'));
  const file = path.join(tmp,'config.json');
  const run = action=>spawnSync(process.execPath,[path.resolve(__dirname,'../bin/cli.js'),'autoupdate',action],
    {env:{...process.env,APICODE_HOME:tmp},encoding:'utf8'});
  fs.writeFileSync(file,JSON.stringify({apis:[],autoUpdate:false,style:'code'}));
  assert.equal(run('on').status,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{apis:[],autoUpdate:true,style:'code',autoUpdateInstall:true});
  assert.match(run('status').stdout,/自动安装：开启/);
  assert.equal(run('off').status,0);
  assert.equal(JSON.parse(fs.readFileSync(file)).autoUpdateInstall,false);
  assert.equal(run('bad').status,1);
  fs.writeFileSync(file,'{invalid');
  assert.equal(run('on').status,1);
  assert.equal(fs.readFileSync(file,'utf8'),'{invalid');
});

test('/update 共用思考强度选择器，支持取消、键盘、鼠标、即时生效与持久化',async t=>{
  const { handleFixedCommand, DOCK_SLASH_COMMANDS } = require('../src/cli/commands');
  const { createUpdateMenu } = require('../src/cli/update');
  const Dock = require('../src/repl-dock-ui');
  const cfg = {model:'demo',autoUpdate:true,autoUpdateInstall:false};
  const file = require('../src/config').configPath();
  fs.writeFileSync(file,JSON.stringify({style:'code',apis:[]}));
  const frames = [], checks = [], watches = [];
  t.mock.method(updater,'watchUpdates',opts=>{
    const w = {opts,closed:false};
    watches.push(w);
    return ()=>{w.closed=true;};
  });
  t.mock.method(updater,'checkAndAutoUpdate',async opts=>{
    checks.push(opts);
    const state = {latestVersion:'99.0.0'};
    if(opts.autoInstall) state.installedVersion=state.latestVersion;
    return {ok:true,updated:opts.autoInstall,updateAvailable:true,latestVersion:state.latestVersion,state};
  });
  const ui = new Dock(cfg,{term:{width:86,height:25},out:{write(){}},intro:false,animate:false});
  ui.showInfo = s=>frames.push(s);
  const menu = createUpdateMenu(ui,cfg,()=>false);
  t.after(()=>{menu.close();ui.cleanup();});
  const open = ()=>handleFixedCommand('/update',{},ui,cfg,null,{pickUpdate:menu.open});
  assert.equal(DOCK_SLASH_COMMANDS.filter(c=>c.cmd==='/update').length,1);
  menu.start();
  let p=open();
  assert.equal(ui.effortState.kind,'update');
  assert.equal(ui.effortState.sel,0);
  assert.deepEqual(ui.effortState.items.map(it=>it.id),['check','install','notify','on']);
  const panel = ui._lastRows.slice(-11,-5).map(ansi.stripAnsi);
  assert.match(panel[0],/版本更新.*仅提醒/);
  assert.ok(panel.every(row=>ansi.visWidth(row)===86 && /[╮│╯]$/.test(row)));
  ui._handleKey('ESCAPE',null,{});
  await p;
  assert.equal(checks.length,0);
  assert.equal(watches.length,1);

  p=open();
  ui._handleKey('ENTER',null,{});
  await p;
  assert.equal(checks[0].autoInstall,false);
  assert.equal(checks[0].force,true);
  assert.equal(ui.sessionUpdate.status,'available');
  assert.match(frames.at(-1),/新版本.*\/update/);

  p=open();
  ui._handleKey('RIGHT',null,{});
  ui._tick();
  assert.match(ansi.stripAnsi(ui._lastRows.at(-9)),/立即更新 2\/4/);
  ui._handleKey('ENTER',null,{});
  await p;
  assert.equal(checks[1].autoInstall,true);
  assert.equal(ui.sessionUpdate.status,'installed');
  assert.equal(cfg.autoUpdateInstall,false);
  assert.match(frames.at(-1),/重启/);

  p=open();
  const rail = ansi.stripAnsi(ui._lastRows.at(-10));
  const x = ansi.visWidth(rail.slice(0,rail.indexOf('自动更新')))+1;
  ui._handleMouse('MOUSE_LEFT_BUTTON_PRESSED',{x,y:16});
  assert.equal(ui.effortState,null);
  await p;
  assert.equal(cfg.autoUpdateInstall,true);
  assert.equal(watches.at(-1).opts.autoInstall,true);
  assert.equal(JSON.parse(fs.readFileSync(file)).autoUpdateInstall,true);
  p=open();
  assert.match(ui.effortState.subtitle,/自动更新/);
  ui._handleKey('3',null,{codepoint:51,isCharacter:true});
  await p;
  assert.equal(cfg.autoUpdateInstall,false);
  assert.equal(watches.at(-1).opts.autoInstall,false);
  assert.ok(watches.slice(0,-1).every(w=>w.closed));
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{style:'code',apis:[],autoUpdate:true,autoUpdateInstall:false});
  assert.equal(checks.length,2);
});

test('会话的立即更新遵守安装锁，已安装的新版仅提示重启',async()=>{
  const stateFile = statePath('menu-install');
  const latestVersion = '2.2.2';
  let installs = 0;
  const opts = {currentVersion,stateFile,session:true,force:true,autoInstall:true,skipVerify:true,
    fetchLatest:async()=>latestVersion,install:async()=>{installs++;return {ok:true};}};
  saveUpdateState({installing:true,installingAt:Date.now(),latestVersion},stateFile);
  assert.equal((await checkAndAutoUpdate(opts)).reason,'installing');
  saveUpdateState({installedVersion:latestVersion,latestVersion},stateFile);
  assert.equal((await checkAndAutoUpdate(opts)).updated,true);
  assert.equal(installs,0);
});

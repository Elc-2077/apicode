/**
 * 顶层子命令扩展：apicode skill / plugin / bench / image / voice / lsp-install
 * 由 bin/cli.js 在进入 REPL / -p 模式之前分发。
 */

const fs = require('fs');
const path = require('path');

const COMMANDS = new Set(['ide-edit', 'skill', 'skills', 'plugin', 'plugins', 'create', 'sandbox', 'pr-fix', 'prfix', 'visual', 'bench', 'image', 'img', 'voice', 'lsp-install', 'doctor', 'migrate-home', 'workflow', 'wf']);

function isExtraCommand(cmd) { return COMMANDS.has(String(cmd || '').toLowerCase()); }

function flagValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '';
}

async function manageCatalog(type,sub,name,global) {
  const mk=require('./marketplace');
  const opts={type,global,rootDir:process.cwd()};
  if (!name) { console.error('用法：apicode '+type+' '+sub+' <名称> [--global]'); return 2; }
  if (sub==='enable' || sub==='disable') {
    const on=sub==='enable';
    const r=mk.setSkillEnabled(name,on,opts);
    if (r.ok) console.log('技能 '+name+' 已'+(on?'启用':'停用'));
    else console.error(r.error);
    return r.ok?0:1;
  }
  const r=sub==='verify' ? mk.verifyInstalled(name,opts) : await mk.upgradeInstalled(name,opts);
  if (!r.ok) { console.error(r.error); return 1; }
  const label=name+'@'+(r.version||'未标版本');
  console.log(sub==='verify' ? 'SHA-256 校验通过 · '+label+' · '+r.checked+' 个文件' :
    r.previousVersion===r.version ? label+' 已是当前版本，文件校验通过' :
    name+' 已升级 '+r.previousVersion+' → '+r.version);
  return 0;
}

async function runSkillCli(argv) {
  const mk = require('./marketplace');
  const sub = (argv[1] || 'list').toLowerCase();
  const rest = argv.slice(2);
  const global = rest.includes('--global') || rest.includes('-g');
  const positional = rest.filter(a => !a.startsWith('-'));
  if (['enable','disable','upgrade','verify'].includes(sub)) return manageCatalog('skill',sub,positional[0],global);
  if (sub === 'list') {
    const list = mk.listInstalledSkills(process.cwd(),{includeDisabled:true});
    if (!list.length) { console.log('还没有安装任何技能。可用：apicode skill install <本地目录|git地址|npm包>'); return 0; }
    for (const s of list) console.log(`  ${s.enabled?'✓':'✗'} ${s.name}${s.description ? ' — ' + s.description : ''}  [${s.source}] ${s.dir}`);
    return 0;
  }
  if (sub === 'search') {
    const q = positional.join(' ');
    const r = rest.includes('--bundled') ? {ok:true,index:mk.bundledIndex()} : await mk.fetchIndex({});
    if (!r.ok) { console.error('获取市场索引失败：' + r.error); return 1; }
    const rows = mk.searchCatalog(r.index, q, { type: 'skill' });
    if (!rows.length) { console.log('没有找到匹配的技能。'); return 0; }
    for (const it of rows) console.log(`  ${it.name}${it.version ? '@' + it.version : ''} — ${it.description || ''}${it.source || it.url ? '  (' + (it.source || it.url) + ')' : ''}`);
    return 0;
  }
  if (sub === 'install' || sub === 'add') {
    const src = positional[0];
    if (!src) { console.error('用法：apicode skill install <本地目录|git地址|npm包> [--global]'); return 2; }
    const r = await mk.installSkill(src, { rootDir: process.cwd(), global });
    if (!r.ok) { console.error('安装失败：' + r.error); return 1; }
    for (const s of r.installed) console.log(`✅ 已安装技能 ${s.name} → ${s.dir}`);
    return 0;
  }
  if (sub === 'remove' || sub === 'rm' || sub === 'uninstall') {
    const name = positional[0];
    if (!name) { console.error('用法：apicode skill remove <名称>'); return 2; }
    const r = mk.removeSkill(name, { rootDir: process.cwd(),global });
    if (!r.ok) { console.error('卸载失败：' + r.error); return 1; }
    console.log(`✅ 已卸载技能 ${r.removed}`);
    return 0;
  }
  console.error('用法：apicode skill <list|search|install|verify|upgrade|enable|disable|remove> ...（apicode skill install marketplace:<名称> 可从插件市场安装技能）');
  return 2;
}

async function runPluginCli(argv) {
  const mk = require('./marketplace');
  const sub = (argv[1] || 'list').toLowerCase();
  const rest = argv.slice(2);
  const global = rest.includes('--global') || rest.includes('-g');
  const positional = rest.filter(a => !a.startsWith('-'));
  if (['upgrade','verify'].includes(sub)) return manageCatalog('plugin',sub,positional[0],global);
  if (sub === 'list') {
    const list = mk.loadPlugins(process.cwd(), { includeDisabled: true });
    if (!list.length) { console.log('还没有安装任何插件。可用：apicode hub 打开插件市场，或 apicode plugin install <名称|本地目录|git地址|npm包>'); return 0; }
    for (const p of list) console.log(`  ${p.enabled ? '✓' : '✗'} ${p.name}${p.version ? '@' + p.version : ''} — ${p.description || ''}  [${p.scope}] 工具 ${p.tools.length} · 命令 ${p.commands.length} · hooks ${Object.keys(p.hooks || {}).length}`);
    return 0;
  }
  if (sub === 'search') {
    const q = positional.join(' ');
    const r = rest.includes('--bundled') ? {ok:true,index:mk.bundledIndex()} : await mk.fetchIndex({});
    if (!r.ok) { console.error('获取市场索引失败：' + r.error); return 1; }
    const rows = mk.searchCatalog(r.index, q, { type: 'plugin' });
    if (!rows.length) { console.log('没有找到匹配的插件。'); return 0; }
    for (const it of rows) console.log(`  ${it.name}${it.version ? '@' + it.version : ''} — ${it.description || ''}`);
    return 0;
  }
  if (sub === 'install' || sub === 'add') {
    const src = positional[0];
    if (!src) { console.error('用法：apicode plugin install <本地目录|git地址|npm包> [--global]'); return 2; }
    let r;
    if (mk.isMarketplaceRef(src)) r = await mk.installPlugin(src, { rootDir: process.cwd(), global });
    else if (/^[a-z0-9][a-z0-9._-]*$/i.test(src) && !fs.existsSync(src)) {
      // 只有确认市场没有此名称才按 npm 包尝试。校验失败或网络异常不得切换来源。
      const hr = await mk.installFromMarketplace(src, { rootDir: process.cwd(), global, type: 'plugin' });
      r = !hr.ok && hr.error?.startsWith('市场里没有') ? await mk.installPlugin(src, { rootDir: process.cwd(), global }) : hr;
    } else r = await mk.installPlugin(src, { rootDir: process.cwd(), global });
    if (!r.ok) { console.error('安装失败：' + r.error); return 1; }
    try { mk.setPluginEnabled(r.name, true); } catch (e) { /* ignore */ }
    console.log(`✅ 已安装并启用插件 ${r.name} → ${r.dir || (r.installed && r.installed[0] && r.installed[0].dir) || ''}`);
    return 0;
  }
  if (sub === 'enable' || sub === 'disable') {
    const name = positional[0];
    if (!name) { console.error('用法：apicode plugin ' + sub + ' <名称>'); return 2; }
    mk.setPluginEnabled(name, sub === 'enable');
    console.log(`✅ 插件 ${name} 已${sub === 'enable' ? '启用' : '停用'}`);
    return 0;
  }
  if (sub === 'publish' || sub === 'upload') {
    const dir = positional[0];
    if (!dir) { console.error('用法：apicode plugin publish <本地插件或技能目录> [--direct] [--type plugin|skill]'); return 2; }
    const hub = require('./hub');
    const r = await hub.hubPublish(dir, { direct: rest.includes('--direct'), type: flagValue(argv, '--type') || undefined, token: flagValue(argv, '--token') || undefined, repo: flagValue(argv, '--repo') || undefined });
    if (!r.ok) { console.error('发布失败：' + r.error); return 1; }
    console.log(`✅ 已提交 ${r.type === 'plugin' ? '插件' : '技能'} ${r.name}@${r.version}`);
    if (r.prUrl) console.log('   PR：' + r.prUrl);
    else console.log('   分支：' + r.branch + (r.direct ? '（已直接提交到主分支）' : ''));
    return 0;
  }
  if (sub === 'remove' || sub === 'rm' || sub === 'uninstall') {
    const name = positional[0];
    if (!name) { console.error('用法：apicode plugin remove <名称>'); return 2; }
    const r = mk.removePlugin(name, { rootDir: process.cwd(),global });
    if (!r.ok) { console.error('卸载失败：' + r.error); return 1; }
    console.log(`✅ 已卸载插件 ${r.removed}`);
    return 0;
  }
  console.error('用法：apicode plugin <list|search|install|verify|upgrade|remove|enable|disable|publish> ...（浏览市场：apicode hub / apicode -hub）');
  return 2;
}

async function runBenchCli(argv) {
  const bench = require('./bench');
  const asJson = argv.includes('--json');
  if (argv.includes('--projects')) {
    const projects = require('./project-bench');
    const live = argv.includes('--live');
    const local = flagValue(argv,'--local-url');
    const model = flagValue(argv,'--model');
    let config;
    if (argv.includes('--local-url') && (!live || !local)) throw Error('本地模型请指定 --live --local-url URL --model 名称');
    if (live && local) config = projects.localConfig(local,model);
    else if (live) {
      const { loadConfig, listApis } = require('./config');
      const saved = loadConfig() || {};
      const apis = listApis();
      const name = flagValue(argv,'--api') || saved.lastApi;
      const api = name ? apis.find(a => a.name === name) : apis[0];
      if (api) config = { ...api, protocol:api.protocol || saved.protocol, pricing:saved.pricing, model:model || saved.lastModel || api.model };
    }
    const r = await projects.runProjectBench({live,config,compare:argv.includes('--compare'),
      limit:Number(flagValue(argv,'--limit') || 4), steps:Number(flagValue(argv,'--steps') || 8),
      budgetUSD:Number(flagValue(argv,'--budget') || 0.1),timeoutMs:Number(flagValue(argv,'--timeout-ms') || 150000)});
    console.log(asJson ? JSON.stringify(r,null,2) : projects.formatReport(r));
    return r.ok ? 0 : 1;
  }
  if (argv.includes('--retrieval')) {
    const r = require('./retrieval-bench').runRetrievalBench();
    console.log(asJson ? JSON.stringify(r,null,2) : '前五命中 ' + r.hits + '/' + r.total +
      ' · 冷建 ' + r.coldMs + ' ms · 热建 ' + r.warmMs + ' ms · 平均检索 ' + r.meanQueryMs +
      ' ms · 改名同步 ' + (r.renameOK ? '通过' : '失败') + ' · 调用链 ' + r.chains.filter(x=>x.ok).length + '/' + r.chains.length);
    return r.ok ? 0 : 1;
  }
  const repo = argv.includes('--repo');
  const limit = Number(flagValue(argv, '--limit') || 50);
  if (repo && !argv.includes('--live')) {
    const r = await require('./repo-bench').runRepoBench({ limit });
    console.log(asJson ? JSON.stringify(r, null, 2) : bench.formatBenchReport(r));
    return r.ok ? 0 : 1;
  }
  if (argv.includes('--live')) {
    const { loadConfig, listApis } = require('./config');
    const saved = loadConfig() || {};
    const apis = listApis();
    const apiName = flagValue(argv, '--api') || saved.lastApi;
    const api = apiName ? apis.find(a => a.name === apiName) : apis[0];
    const model = flagValue(argv, '--model') || saved.lastModel || (api && api.model) || '';
    const config = api ? Object.assign({}, api, { model, protocol: api.protocol || saved.protocol, hooksEnabled: false, memoryEnabled: false }) : { model };
    const r = repo ? await require('./repo-bench').runRepoBench({ live: true, config, limit }) : await bench.runLiveBench({ config, tasksFile: flagValue(argv, '--tasks') || '' });
    if (asJson) console.log(JSON.stringify(r, null, 2)); else console.log(bench.formatBenchReport(r));
    return r.ok ? 0 : 1;
  }
  const r = await bench.runOfflineBench({});
  if (asJson) console.log(JSON.stringify(r, null, 2)); else console.log(bench.formatBenchReport(r));
  return r.ok ? 0 : 1;
}

function runImageCli(argv) {
  const file = argv.slice(1).find(a => !a.startsWith('-'));
  if (!file) { console.error('用法：apicode image <图片路径> [--width N] [--height N]'); return 2; }
  const ti = require('./term-image');
  const r = ti.displayImage(path.resolve(file), {
    width: Number(flagValue(argv, '--width')) || undefined,
    height: Number(flagValue(argv, '--height')) || undefined,
    protocol: flagValue(argv, '--protocol') || undefined,
    out: process.stdout, isTTY: process.stdout.isTTY
  });
  if (!r.shown) { console.error('当前终端不支持内联图片（支持 iTerm2 / Kitty / Sixel；可用 APICODE_IMAGE_PROTOCOL 强制指定）或文件不存在。'); return 1; }
  return 0;
}

async function runVoiceCli(argv) {
  const file = argv.slice(1).find(a => !a.startsWith('-'));
  if (!file) { console.error('用法：apicode voice <音频文件> [--language zh]'); return 2; }
  const { loadConfig } = require('./config');
  const voice = require('./voice');
  const r = await voice.transcribeFile(path.resolve(file), { config: loadConfig() || {}, language: flagValue(argv, '--language') || undefined });
  if (!r.ok) { console.error('转写失败：' + r.error); return 1; }
  console.log(r.text);
  return 0;
}

function runLspInstallCli(argv) {
  const lsp = require('./lsp-client');
  const global = argv.includes('--global');
  const root = flagValue(argv, '--cwd') || process.cwd();
  const langs = lsp.detectProjectLanguages(root);
  const servers = lsp.defaultServersFor(root, { counts: langs });
  if (!servers.length) { console.log('未检测到需要语言服务器的源码语言。'); return 0; }
  let failed = 0;
  for (const s of servers) {
    if (lsp.whichBin(s.command)) { console.log(`✔ ${s.name}：已安装（${s.command}）`); continue; }
    if (!s.packages && !s.install) { console.log(`- ${s.name}：没有自动安装方式，请手动安装 ${s.command}`); continue; }
    console.log(`… 正在安装 ${s.name}（${s.packages ? 'npm install -g ' + s.packages.join(' ') : s.install.command + ' ' + s.install.args.join(' ')}）`);
    const r = lsp.installServer(s);
    if (r.ok) console.log(`✅ ${s.name} 安装完成`); else { failed++; console.error(`❌ ${s.name} 安装失败：${r.error}`); }
  }
  return failed ? 1 : 0;
}

/**
 * apicode create [名称] [描述...] [--type plugin|skill] [--template tool|command|hook]
 *                [--dir <目录>] [--desc <描述>] [--author <作者>] [--force]
 *                [--publish] [--local] [--global] [--yes]
 * 创建插件 / 技能骨架，然后可以直接发布到插件市场，或安装给自己使用。
 */
async function runCreateCli(argv) {
  const pc = require('./plugin-create');
  const rest = argv.slice(1);
  const has = (n) => rest.includes(n);
  const valueFlags = new Set(['--name', '--type', '--template', '--desc', '--description', '--dir', '--author', '--version', '--token', '--repo']);
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('-')) { if (valueFlags.has(a)) i++; continue; }
    positional.push(a);
  }
  let name = flagValue(rest, '--name') || positional[0] || '';
  let desc = flagValue(rest, '--desc') || flagValue(rest, '--description') || (positional.length > 1 ? positional.slice(1).join(' ') : '');
  let type = (flagValue(rest, '--type') || 'plugin').toLowerCase() === 'skill' ? 'skill' : 'plugin';
  let template = flagValue(rest, '--template') || (type === 'skill' ? 'skill' : 'tool');
  const author = flagValue(rest, '--author') || '';
  const dirFlag = flagValue(rest, '--dir');
  const force = has('--force') || has('-f');
  const interactive = !!process.stdin.isTTY && !has('--yes') && !has('-y');

  let rl = null;
  const ask = async (q, def) => {
    if (!rl) {
      const readline = require('readline');
      rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    }
    const ans = await new Promise((res) => rl.question(q, res));
    const v = String(ans == null ? '' : ans).trim();
    return v || def || '';
  };
  try {
    if (interactive) {
      if (!name) name = await ask('插件 / 技能名称（字母、数字、- _）：');
      if (!name) { console.error('已取消：缺少名称'); return 2; }
      if (!flagValue(rest, '--type') && !positional[0]) {
        const t = (await ask('类型 [1] 插件  [2] 技能（默认 1）：', '1')).toLowerCase();
        type = (t === '2' || t === 'skill' || t === '技能') ? 'skill' : 'plugin';
        if (type === 'skill') template = 'skill';
      }
      if (!desc) desc = await ask('一句话描述（可留空）：', '');
      if (type === 'plugin' && !flagValue(rest, '--template')) {
        const tpl = await ask('模板 [1] 工具 + 命令  [2] 仅斜杠命令  [3] Hook 示例（默认 1）：', '1');
        template = tpl === '2' || tpl === 'command' ? 'command' : (tpl === '3' || tpl === 'hook' ? 'hook' : 'tool');
      }
    }
    const dir = dirFlag || path.resolve(process.cwd(), pc.normalizeName(name) || name);
    const r = pc.scaffoldPlugin(dir, { name, type, template, description: desc, author, force });
    if (!r.ok) { console.error('创建失败：' + r.error); return 1; }
    console.log(`✅ 已创建${r.type === 'skill' ? '技能' : '插件'}骨架：${r.dir}`);
    for (const f of r.files) console.log('   - ' + path.join(r.dir, f));
    console.log(`\n下一步：编辑 ${r.type === 'skill' ? 'SKILL.md' : 'index.js'} 实现功能，然后：`);
    console.log(`  apicode hub publish ${r.dir}        发布到插件市场（需要 GITHUB_TOKEN）`);
    console.log(`  apicode plugin install ${r.dir}     仅自己使用（安装到当前项目，加 --global 装到全局）`);
    console.log(`  或在 apicode 对话里输入 /publish 选择发布 / 自用\n`);

    // 选择后续动作：--publish / --local / --global，或交互式询问
    let action = '';
    if (has('--publish')) action = 'publish';
    else if (has('--local') || has('--install')) action = 'local';
    else if (has('--global') || has('-g')) action = 'global';
    else if (interactive) {
      const a = await ask('接下来：[1] 发布到插件市场  [2] 仅自己使用（安装到当前项目）  [3] 仅自己使用（安装到全局）  [4] 稍后再说（默认 4）：', '4');
      action = a === '1' ? 'publish' : a === '2' ? 'local' : a === '3' ? 'global' : '';
    }
    if (rl) { try { rl.close(); } catch (e) { /* ignore */ } rl = null; }

    if (action === 'publish') {
      const hub = require('./hub');
      const pr = await hub.hubPublish(r.dir, { token: flagValue(rest, '--token') || undefined, repo: flagValue(rest, '--repo') || undefined, direct: rest.includes('--direct') });
      if (!pr.ok) { console.error('发布失败：' + pr.error); return 1; }
      console.log(`✅ 已提交 ${pr.type === 'plugin' ? '插件' : '技能'} ${pr.name}@${pr.version}`);
      if (pr.prUrl) console.log('   PR：' + pr.prUrl);
      else console.log('   分支：' + pr.branch + (pr.direct ? '（已直接提交到主分支）' : ''));
      return 0;
    }
    if (action === 'local' || action === 'global') {
      const mk = require('./marketplace');
      const global = action === 'global';
      const ir = r.type === 'skill'
        ? mk.installSkill(r.dir, { rootDir: process.cwd(), global })
        : mk.installPlugin(r.dir, { rootDir: process.cwd(), global });
      if (!ir.ok) { console.error('安装失败：' + ir.error); return 1; }
      if (r.type !== 'skill') { try { mk.setPluginEnabled(ir.name || r.name, true); } catch (e) { /* ignore */ } }
      console.log(`✅ 已安装${r.type === 'skill' ? '技能' : '插件'} ${ir.name || r.name}（${global ? '全局' : '当前项目'}），现在可以直接使用`);
      return 0;
    }
    return 0;
  } finally {
    if (rl) { try { rl.close(); } catch (e) { /* ignore */ } }
  }
}

/**
 * apicode pr-fix [PR编号] [--repo owner/name] [--max-rounds N] [--wait-seconds N]
 *                [--poll-ms N] [--dry-run] [--no-push] [--json] [--token <token>]
 * 自动 PR 修复闭环：读取 PR 的 CI 检查 → 失败时调用 Agent 修复 → 提交并推送 → 复查，直到全部通过或达到轮数上限。
 */
async function runPrFixCli(argv) {
  const pf = require('./pr-fix');
  const rest = argv.slice(1);
  const has = (n) => rest.includes(n);
  const valueFlags = new Set(['--repo', '--token', '--cwd', '--max-rounds', '--wait-seconds', '--poll-ms', '--branch', '--pr', '--message']);
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('-')) { if (valueFlags.has(a)) i++; continue; }
    positional.push(a);
  }
  const prArg = flagValue(rest, '--pr') || positional[0] || undefined;
  const maxRounds = flagValue(rest, '--max-rounds');
  const waitSeconds = flagValue(rest, '--wait-seconds');
  const pollMs = flagValue(rest, '--poll-ms');
  const cwd = flagValue(rest, '--cwd') || process.cwd();
  const json = has('--json');
  const log = (msg) => { if (!json && msg) console.error(msg); };
  let res;
  try {
    res = await pf.runPrFixLoop({
      pr: prArg,
      repo: flagValue(rest, '--repo') || undefined,
      token: flagValue(rest, '--token') || undefined,
      cwd,
      branch: flagValue(rest, '--branch') || undefined,
      maxRounds: maxRounds ? Number(maxRounds) : undefined,
      waitSeconds: waitSeconds !== '' ? Number(waitSeconds) : undefined,
      pollMs: pollMs ? Number(pollMs) : undefined,
      dryRun: has('--dry-run'),
      skipPush: has('--no-push'),
      handleReviews: !has('--no-reviews'),
      reply: has('--reply'),
      commitMessage: flagValue(rest, '--message') || undefined,
      log
    });
  } catch (e) {
    console.error('❌ pr-fix 执行异常：' + (e && e.message ? e.message : e));
    return 1;
  }
  if (json) console.log(JSON.stringify(res, null, 2));
  else console.log(pf.formatPrFixReport(res));
  return res.ok ? 0 : 1;
}

/**
 * apicode visual <test|approve|list> [名称] [url] [--threshold 0.001] [--pixel-threshold 16]
 *               [--full-page] [--update] [--cwd <目录>]
 * 视觉回归验证：截图并与 .apicode/visual/ 下的基线逐像素对比。
 */
async function runVisualCli(argv) {
  const vr = require('./visual-regression');
  const rest = argv.slice(1);
  const has = (n) => rest.includes(n);
  const valueFlags = new Set(['--threshold', '--pixel-threshold', '--cwd', '--name', '--url', '--selector', '--settle-ms']);
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('-')) { if (valueFlags.has(a)) i++; continue; }
    positional.push(a);
  }
  const action = (positional[0] || 'test').toLowerCase();
  const rootDir = flagValue(rest, '--cwd') || process.cwd();
  const name = flagValue(rest, '--name') || positional[1] || '';
  const url = flagValue(rest, '--url') || positional[2] || '';
  const threshold = flagValue(rest, '--threshold');
  const pixelThreshold = flagValue(rest, '--pixel-threshold');
  if (action === 'list' || action === 'ls') {
    const rows = vr.listVisuals(rootDir);
    if (!rows.length) { console.log('还没有视觉基线（.apicode/visual/ 为空）。运行 apicode visual test <名称> <url> 创建第一个基线。'); return 0; }
    for (const r of rows) console.log(`${r.hasDiff ? '❌' : '  '} ${r.name}${r.width ? `  ${r.width}x${r.height}` : ''}${r.updatedAt ? '  ' + r.updatedAt : ''}${r.hasDiff ? '  diff: ' + r.diffPath : ''}`);
    return 0;
  }
  if (action === 'approve' || action === 'ok') {
    if (!name) { console.error('用法：apicode visual approve <名称>'); return 2; }
    const r = vr.approveVisual(rootDir, name);
    if (!r.ok) { console.error('❌ ' + r.error); return 1; }
    console.log(vr.formatVisualResult(Object.assign({ name }, r)));
    return 0;
  }
  if (action !== 'test' && action !== 'check' && action !== 'run') {
    console.error('用法：apicode visual <test|approve|list> [名称] [url] [--threshold 0.001] [--full-page] [--update]');
    return 2;
  }
  if (!name) { console.error('用法：apicode visual test <名称> <url|本地HTML> [--threshold 0.001] [--full-page] [--update]'); return 2; }
  if (!url) { console.error('缺少页面 URL 或本地 HTML 路径'); return 2; }
  const r = await vr.checkPageVisual({
    rootDir, name, url,
    selector: flagValue(rest, '--selector') || undefined,
    settleMs: flagValue(rest, '--settle-ms') ? Number(flagValue(rest, '--settle-ms')) : undefined,
    fullPage: has('--full-page'),
    threshold: threshold !== '' ? Number(threshold) : undefined,
    pixelThreshold: pixelThreshold !== '' ? Number(pixelThreshold) : undefined,
    update: has('--update') || has('--update-baseline')
  });
  r.name = name;
  console.log(vr.formatVisualResult(r));
  if (r.status === 'error') return 1;
  return r.changed ? 1 : 0;
}

/**
 * apicode sandbox [--mode auto|on|off|soft] [--network] [--json]
 * 查看当前平台的命令沙箱状态（Linux bwrap / macOS sandbox-exec / Windows AppContainer）。
 */
async function runSandboxCli(argv) {
  const sb = require('./sandbox');
  const rest = argv.slice(1);
  const has = (n) => rest.includes(n);
  const mode = flagValue(rest, '--mode') || 'auto';
  const s = sb.createSandbox({ mode, rootDir: process.cwd(), allowNetwork: has('--network') || undefined, probe: has('--no-probe') ? () => true : undefined });
  const info = { platform: process.platform, mode: s.mode, kind: s.kind, reason: s.reason, systemLevel: !['none', 'soft'].includes(s.kind) };
  if (has('--json')) { console.log(JSON.stringify(info, null, 2)); return 0; }
  console.log(`平台：${info.platform}`);
  console.log(`模式：${info.mode} · 沙箱类型：${info.kind}${info.systemLevel ? '（系统级隔离）' : '（非系统级）'}`);
  console.log(`说明：${info.reason}`);
  if (info.kind === 'none' && info.mode !== 'off') console.log('提示：Linux 安装 bubblewrap（bwrap），macOS 使用系统自带 sandbox-exec，Windows 使用 PowerShell AppContainer。');
  return 0;
}

/**
 * apicode migrate-home [--dry-run] [--force] [--keep-legacy] [--json]
 * 把旧数据目录 ~/.api-usage-tracker 安全迁移到 ~/.apicode：
 *   复制 → 逐文件校验 → 旧目录改名备份（任何一步失败都不动旧目录）。
 *   目标已存在且非空时需要 --force（合并模式：只补目标中不存在的文件，不覆盖已有数据）。
 */
async function runMigrateHomeCli(argv) {
  const paths = require('./paths');
  const rest = argv.slice(1);
  const has = (n) => rest.includes(n);
  const res = paths.migrateHome({ dryRun: has('--dry-run'), force: has('--force'), keepLegacy: has('--keep-legacy') });
  if (has('--json')) { console.log(JSON.stringify(res, null, 2)); return res.code || 0; }
  if (res.status === 'dry-run') {
    console.log(`[dry-run] 将把 ${paths.displayDir(res.from)} 迁移到 ${paths.displayDir(res.to)}：${res.files} 个文件，${(res.bytes / 1024).toFixed(1)} KB`);
    if (res.skipExisting) console.log(`  目标已存在 ${res.skipExisting} 项：正式执行时需加 --force，已存在的文件会保留不覆盖`);
    return 0;
  }
  if (!res.ok) { console.error('❌ ' + (res.error || '迁移失败')); return res.code || 1; }
  if (res.status === 'nothing' || res.status === 'already') { console.log(res.message); return 0; }
  console.log(`✅ 已迁移到 ${paths.displayDir(res.to)}：复制 ${res.copied} 个文件（${(res.bytes / 1024).toFixed(1)} KB）${res.skipped ? `，保留目标已有的 ${res.skipped} 个` : ''}，校验通过`);
  if (res.backup) console.log(`   旧目录已改名备份为 ${paths.displayDir(res.backup)}（确认新目录无误后可自行删除）`);
  if (res.warn) console.log('⚠️ ' + res.warn);
  console.log('   重新运行 apicode 即会使用新目录。');
  return 0;
}

/**
 * apicode doctor [--ping] [--json] [--cwd <目录>] [--api <名称>] [--model <模型>] [--timeout <毫秒>]
 * 透明诊断：配置目录 / 模型是否被换 / 思考 tokens / 缓存命中 / 首轮固定开销 / 沙箱·MCP·浏览器就绪。
 *   --ping  额外发一次极短探活请求，测端到端延迟并核对响应返回的实际模型（会联网）
 */
async function runDoctorCli(argv) {
  const rest = argv.slice(1);
  const has = (n) => rest.includes(n);
  const json = has('--json');
  const ping = has('--ping');
  const cwd = require('path').resolve(flagValue(rest, '--cwd') || process.cwd());
  const apiName = flagValue(rest, '--api');
  const modelName = flagValue(rest, '--model');
  const timeoutRaw = Number(flagValue(rest, '--timeout'));
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 30000;

  const doctor = require('./doctor');
  const { loadConfig } = require('./config');
  let saved = {};
  try { saved = loadConfig() || {}; } catch (e) { saved = {}; }

  // 尽量构造一个 Agent（只读配置、不发请求），用于估算首轮固定开销与工具档状态
  let agent = null;
  let resolveError = '';
  try {
    const { resolvePrintConfig } = require('./print-mode');
    const resolved = await resolvePrintConfig({
      savedConfig: saved, api: apiName, model: modelName, cwd,
      fetchModels: ping ? require('./api').fetchSiteModels : undefined
    });
    const Agent = require('./agent');
    agent = new Agent(Object.assign({}, resolved.config, {
      toolProfile: saved.toolProfile,
      allowedTools: undefined
    }));
    agent.rootDir = cwd;
  } catch (e) { resolveError = String(e && e.message || e); }

  let pingResult = null;
  if (ping) {
    if (!agent) {
      if (json) console.log(JSON.stringify({ ok: false, error: resolveError || '未找到可用的 API 配置' }, null, 2));
      else console.error('✗ 无法探活：' + (resolveError || '未找到可用的 API 配置'));
      return 2;
    }
    pingResult = await doctor.pingProbe({ agent, timeoutMs });
  }

  const report = doctor.collectReport({ agent, rootDir: cwd, savedConfig: saved });
  if (json) {
    console.log(JSON.stringify(ping ? { report, ping: pingResult } : report, null, 2));
  } else {
    console.log(doctor.formatReport(report));
    if (pingResult) console.log(doctor.formatPing(pingResult));
  }
  if (ping && pingResult && !pingResult.ok) return 1;
  return 0;
}

/**
 * 确定性工作流：apicode workflow list [--cwd 目录] / apicode workflow run <name> [--var k=v]... [--json] [--cwd 目录]
 */
async function runWorkflowCli(argv) {
  const wf = require('./workflow');
  const rest = argv.slice(1);
  const sub = (rest[0] || 'list').toLowerCase();
  const cwd = path.resolve(flagValue(rest, '--cwd') || process.cwd());
  if (sub === 'list') {
    const list = wf.listWorkflows(cwd);
    if (rest.includes('--json')) { console.log(JSON.stringify(list.map(w => ({ name: w.name, description: w.description || '', steps: (w.steps || []).length, file: w.file })), null, 2)); return 0; }
    if (!list.length) { console.log('当前没有定义工作流。可在 .apicode/workflows/<name>.json|js 中定义。'); return 0; }
    console.log('可用工作流：');
    for (const w of list) console.log(`  ${w.name}${w.description ? ' — ' + w.description : ''}（${(w.steps || []).length} 步）`);
    return 0;
  }
  if (sub === 'run') {
    const name = rest[1] && !rest[1].startsWith('--') ? rest[1] : flagValue(rest, '--name');
    const spec = name ? wf.loadWorkflow(name, cwd) : null;
    if (!spec) { console.error(`✗ 未找到工作流：${name || '（缺少名称）'}`); return 2; }
    const vars = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--var' && rest[i + 1]) {
        const kv = rest[i + 1]; const eq = kv.indexOf('=');
        if (eq > 0) vars[kv.slice(0, eq)] = kv.slice(eq + 1);
        i++;
      }
    }
    // CLI 运行：子 Agent 走非交互 print 模式（runPrint），命令直接执行
    const runSubagent = async (task) => {
      const { runPrint } = require('./print-mode');
      const res = await runPrint({ prompt: task.prompt, cwd, auto: true, outputFormat: 'text', print: true });
      if (res && res.code && res.code !== 0) throw new Error(`子 Agent 退出码 ${res.code}`);
      return res && res.text != null ? res.text : String(res && res.content || '');
    };
    const res = await wf.runWorkflow(spec, { runSubagent, rootDir: cwd, vars, onNotice: (n) => process.stderr.write(n) });
    if (rest.includes('--json')) console.log(JSON.stringify(res, null, 2));
    else console.log(wf.formatWorkflowResult(res, { includeAll: true }));
    return res.ok ? 0 : 1;
  }
  console.error('用法：apicode workflow list | apicode workflow run <name> [--var k=v] [--json]');
  return 2;
}

async function run(argv) {
  const cmd = String(argv[0] || '').toLowerCase();
  if (cmd === 'migrate-home') return runMigrateHomeCli(argv);
  if (cmd === 'workflow' || cmd === 'wf') return runWorkflowCli(argv);
  if (cmd === 'doctor') return runDoctorCli(argv);
  if (cmd === 'skill' || cmd === 'skills') return runSkillCli(argv);
  if (cmd === 'plugin' || cmd === 'plugins') return runPluginCli(argv);
  if (cmd === 'create') return runCreateCli(argv);
  if (cmd === 'sandbox') return runSandboxCli(argv);
  if (cmd === 'pr-fix' || cmd === 'prfix') return runPrFixCli(argv);
  if (cmd === 'visual') return runVisualCli(argv);
  if (cmd === 'ide-edit') return require('./ide-selection').run();
  if (cmd === 'bench') return runBenchCli(argv);
  if (cmd === 'image' || cmd === 'img') return runImageCli(argv);
  if (cmd === 'voice') return runVoiceCli(argv);
  if (cmd === 'lsp-install') return runLspInstallCli(argv);
  return 2;
}

module.exports = { isExtraCommand, run, COMMANDS };

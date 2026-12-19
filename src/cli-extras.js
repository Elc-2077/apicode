/**
 * 顶层子命令扩展：apicode skill / plugin / bench / image / voice / lsp-install
 * 由 bin/cli.js 在进入 REPL / -p 模式之前分发。
 */

const fs = require('fs');
const path = require('path');

const COMMANDS = new Set(['skill', 'skills', 'plugin', 'plugins', 'create', 'bench', 'image', 'img', 'voice', 'lsp-install']);

function isExtraCommand(cmd) { return COMMANDS.has(String(cmd || '').toLowerCase()); }

function flagValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '';
}

async function runSkillCli(argv) {
  const mk = require('./marketplace');
  const sub = (argv[1] || 'list').toLowerCase();
  const rest = argv.slice(2);
  const global = rest.includes('--global') || rest.includes('-g');
  const positional = rest.filter(a => !a.startsWith('-'));
  if (sub === 'list') {
    const list = mk.listInstalledSkills(process.cwd());
    if (!list.length) { console.log('还没有安装任何技能。可用：apicode skill install <本地目录|git地址|npm包>'); return 0; }
    for (const s of list) console.log(`  ${s.name}${s.description ? ' — ' + s.description : ''}  [${s.source}] ${s.dir}`);
    return 0;
  }
  if (sub === 'search') {
    const q = positional.join(' ');
    const r = await mk.fetchIndex({});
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
    const r = mk.removeSkill(name, { rootDir: process.cwd() });
    if (!r.ok) { console.error('卸载失败：' + r.error); return 1; }
    console.log(`✅ 已卸载技能 ${r.removed}`);
    return 0;
  }
  console.error('用法：apicode skill <list|search|install|remove> ...（apicode skill install marketplace:<名称> 可从插件市场安装技能）');
  return 2;
}

async function runPluginCli(argv) {
  const mk = require('./marketplace');
  const sub = (argv[1] || 'list').toLowerCase();
  const rest = argv.slice(2);
  const global = rest.includes('--global') || rest.includes('-g');
  const positional = rest.filter(a => !a.startsWith('-'));
  if (sub === 'list') {
    const list = mk.loadPlugins(process.cwd(), { includeDisabled: true });
    if (!list.length) { console.log('还没有安装任何插件。可用：apicode hub 打开插件市场，或 apicode plugin install <名称|本地目录|git地址|npm包>'); return 0; }
    for (const p of list) console.log(`  ${p.enabled ? '✓' : '✗'} ${p.name}${p.version ? '@' + p.version : ''} — ${p.description || ''}  [${p.scope}] 工具 ${p.tools.length} · 命令 ${p.commands.length} · hooks ${Object.keys(p.hooks || {}).length}`);
    return 0;
  }
  if (sub === 'search') {
    const q = positional.join(' ');
    const r = await mk.fetchIndex({});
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
      // 裸名称优先当市场插件安装；市场里没有时再按 npm 包尝试
      const hub = require('./hub');
      const hr = await mk.installFromMarketplace(src, { rootDir: process.cwd(), global, type: 'plugin' });
      r = hr.ok ? hr : await mk.installPlugin(src, { rootDir: process.cwd(), global });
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
    const r = mk.removePlugin(name, { rootDir: process.cwd() });
    if (!r.ok) { console.error('卸载失败：' + r.error); return 1; }
    console.log(`✅ 已卸载插件 ${r.removed}`);
    return 0;
  }
  console.error('用法：apicode plugin <list|search|install|remove|enable|disable|publish> ...（浏览市场：apicode hub / apicode -hub）');
  return 2;
}

async function runBenchCli(argv) {
  const bench = require('./bench');
  const asJson = argv.includes('--json');
  if (argv.includes('--live')) {
    const { loadConfig, listApis } = require('./config');
    const saved = loadConfig() || {};
    const apis = listApis();
    const apiName = flagValue(argv, '--api') || saved.lastApi;
    const api = apis.find(a => a.name === apiName) || apis[0];
    const model = flagValue(argv, '--model') || saved.lastModel || (api && api.model) || '';
    const config = api ? Object.assign({}, api, { model, hooksEnabled: false, memoryEnabled: false }) : { model };
    const r = await bench.runLiveBench({ config, tasksFile: flagValue(argv, '--tasks') || '' });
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

async function run(argv) {
  const cmd = String(argv[0] || '').toLowerCase();
  if (cmd === 'skill' || cmd === 'skills') return runSkillCli(argv);
  if (cmd === 'plugin' || cmd === 'plugins') return runPluginCli(argv);
  if (cmd === 'create') return runCreateCli(argv);
  if (cmd === 'bench') return runBenchCli(argv);
  if (cmd === 'image' || cmd === 'img') return runImageCli(argv);
  if (cmd === 'voice') return runVoiceCli(argv);
  if (cmd === 'lsp-install') return runLspInstallCli(argv);
  return 2;
}

module.exports = { isExtraCommand, run, COMMANDS };

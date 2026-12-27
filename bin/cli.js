#!/usr/bin/env node

/**
 * APICODE REPL - 主入口
 * 支持 REPL 对话模式和监控模式
 */

const termkit = require('terminal-kit');
const term = termkit.terminal;
const chalk = require('chalk');
const axios = require('axios');
const { listApis, addApi, removeApi, loadConfig, saveConfig } = require('../src/config');
const { testConnection, queryApi, listSiteModels, fetchSiteModels, fetchAnthropicModels, fetchModelsForConfig } = require('../src/api');
const { API_PRESETS } = require('../src/presets');
const { getStats } = require('../src/tracker');
const REPLAgentEngine = require('../src/repl-agent-engine');
const REPLFixedUI = require('../src/repl-fixed-ui');
const REPLDockUI = require('../src/repl-dock-ui');
const { discoverSkills, findSkill } = require('../src/skills');
const skillPanel = require('../src/skill-panel');
const { listStyles, isValidStyle, styleTag, DEFAULT_STYLE } = require('../src/styles');
const { REASONING_LEVELS, REASONING_META, normalizeReasoningEffort, listReasoningLevels } = require('../src/reasoning');
const { MODES, MODES_META, normalizeMode, listModes, isValidMode } = require('../src/modes');
const { loadMcpServers } = require('../src/mcp');
const { newSessionId, makeTitle, saveSession, loadSession, listSessions, formatTime } = require('../src/sessions');
const { startAutoUpdate } = require('../src/updater');
// 跳转页面的居中排版 + 主题色（纯观感层，见 src/ui-fx.js 头注释）
const uifx = require('../src/ui-fx');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const os = require('os');

// 解析命令行参数
const args = process.argv.slice(2);

const MAIN_HELP = `apicode — AI 编码助手 CLI

用法:
  apicode                     交互模式（全屏对话界面）
  apicode -p "<提示词>"        非交互模式：不开界面运行一次并退出（apicode -p --help 查看全部选项）
  apicode lsp                 启动 LSP 服务（stdio，供 IDE 插件对接）
  apicode lsp-install         为当前项目语言自动安装 LSP 语言服务器
  apicode mcp-serve           把 apicode 作为 MCP Server 暴露（stdio；--read-only 只读 / --auto 自动批准）
  apicode skill <list|search|install|verify|upgrade|enable|disable|remove>    技能市场：从本地目录 / git / npm 安装技能
  apicode plugin <list|search|install|verify|upgrade|remove|enable|disable|publish>  插件：安装 / 启用停用 / 发布到市场
  apicode create [名称] [描述...]  创建自己的插件 / 技能骨架（--type skill --template tool|command|hook --publish --local --global）
  apicode hub [list|search|install|remove|publish|installed]  插件市场（GitHub marketplace/）：浏览 / 下载 / 上传
  apicode -hub                直接进入交互式插件市场（浏览 / 搜索 / 下载 / 上传自己的插件）
  apicode sandbox [--mode auto|on|off|soft] [--json]  查看命令沙箱状态（Linux bwrap / macOS sandbox-exec / Windows AppContainer）
  apicode doctor [--ping] [--json] [--cwd 目录] [--api 名称] [--model 模型]  透明诊断：模型是否被换 / 思考量 / 缓存命中 / 首轮固定开销 / 沙箱·MCP·浏览器就绪（--ping 附带一次探活测延迟）
  apicode migrate-home [--dry-run] [--force] [--keep-legacy] [--json]  把旧数据目录 ~/.api-usage-tracker 安全迁移到 ~/.apicode
  apicode workflow <list|run <名称>> [--var k=v] [--json] [--cwd 目录]  运行 .apicode/workflows/*.json|js 定义的确定性工作流（扇出审查 → 去重 → 修复 → 测试闸门）
  apicode pr-fix [PR编号] [--repo owner/name] [--max-rounds N] [--wait-seconds N] [--dry-run] [--json] [--reply] [--no-reviews]  自动 PR 修复闭环：CI 失败 / 评审意见 → Agent 修复 → 推送 → 复查
  apicode visual <test|approve|list> [名称] [url] [--threshold 0.001] [--full-page] [--update]  视觉回归验证：截图与基线逐像素对比
  apicode ide-edit                   从标准输入读取 VS Code 选区请求，输出分块建议
  apicode bench [--repo|--retrieval|--projects] [--compare] [--live] [--limit N] [--json]
  apicode bench --projects --live --local-url http://127.0.0.1:8080/v1 --model 名称 --compare
  apicode plugin search --bundled    浏览随包插件，安装示例 apicode plugin install bundled:diff-review
  apicode skill search --bundled     浏览随包技能，安装示例 apicode skill install bundled:form-review
  apicode image <文件>        在终端内联显示图片（iTerm2 / Kitty / Sixel）
  apicode voice <音频文件>    音频转写为文本（OpenAI 兼容 /audio/transcriptions）
  apicode update              检查并更新
  apicode whats-new [版本号]  离线查看最近更新或指定版本的说明
  apicode autoupdate [on|off|status]  开关或查看后台自动安装（默认关闭）
  apicode serve [--port N]    启动代理服务器
  apicode monitor             监控模式
  apicode --version           显示版本号
  apicode --help              显示本帮助

示例:
  git diff | apicode -p "审查这些改动" --output-format json
  apicode -p "修复测试" --auto --max-steps 30
`;

// LSP 服务端（IDE 插件对接）
if (args[0] === 'lsp') {
  const { startLspServer } = require('../src/lsp-server');
  startLspServer({});
  return;
}

// MCP Server（stdio）：把 apicode 工具暴露给其他 MCP 客户端
if (args[0] === 'mcp-serve') {
  const { createMcpServer } = require('../src/mcp-server');
  const server = createMcpServer({ readOnly: args.includes('--read-only'), auto: args.includes('--auto'), rootDir: process.cwd() });
  server.serve(process.stdin, process.stdout);
  return;
}

// apicode -hub / apicode hub：直接进入交互式插件市场
if (args[0] === '-hub' || args[0] === '--hub' || args[0] === 'hub') {
  const hub = require('../src/hub');
  hub.runHubCli(args.slice(1), {}).then((code) => { process.exitCode = code || 0; }).catch((e) => { console.error('apicode hub: ' + ((e && e.message) || e)); process.exitCode = 1; });
  return;
}

// 顶层扩展子命令：skill / plugin / bench / image / voice / lsp-install / doctor / migrate-home
{
  const extras = require('../src/cli-extras');
  if (args.length && extras.isExtraCommand(args[0])) {
    extras.run(args).then((code) => { process.exitCode = code || 0; }).catch((e) => { console.error('apicode: ' + ((e && e.message) || e)); process.exitCode = 1; });
    return;
  }
}

// 非交互模式（-p / --print / --help / --version）
{
  const { parsePrintArgs, runPrint, isPrintInvocation } = require('../src/print-mode');
  if (args.length && (isPrintInvocation(args) || args.includes('-p') || args.includes('--print'))) {
    const parsed = parsePrintArgs(args);
    if (!parsed.print && parsed.help) { console.log(MAIN_HELP); return; }
    if (!parsed.print && parsed.version) { console.log(require('../package.json').version); return; }
    const { fetchSiteModels } = require('../src/api');
    (async () => {
      const res = await runPrint(Object.assign({}, parsed, { fetchModels: fetchSiteModels }));
      process.exitCode = res && typeof res.code === 'number' ? res.code : 0;
    })().catch((e) => { console.error('apicode: ' + ((e && e.message) || e)); process.exitCode = 1; });
    return;
  }
}

// 不进入模型选择，不访问网络，也不改变首次启动的已读状态。
if (args[0] === 'whats-new' || args[0] === '--whats-new') {
  const notes = require('../src/whats-new');
  const requested = args.slice(1).join(' ').trim();
  if (requested && !notes.entryFor(requested.replace(/^v(?=\d)/i, ''))) process.exitCode = 1;
  console.log(notes.formatPlain(require('../package.json').version, requested).trimEnd());
  return;
}

// 在系统终端查看或切换自动安装，会话内使用 /update。
if (args[0] === 'autoupdate') {
  const action = args[1] || 'status';
  if (args.length > 2 || !['on', 'off', 'status'].includes(action)) {
    console.error('用法：apicode autoupdate [on|off|status]');
    process.exitCode = 1;
    return;
  }
  try {
    const cfg = require('../src/config').updatePreferences(action);
    if (action !== 'status') console.log('设置已保存，重新启动 apicode 后生效。');
    const check = cfg.autoUpdate !== false && process.env.APICODE_NO_AUTO_UPDATE !== '1';
    console.log('后台检查：' + (check ? '开启' : '关闭') +
      ' · 自动安装：' + (cfg.autoUpdateInstall === true ? (check ? '开启' : '暂停') : '关闭') +
      ' · 手动更新：apicode update');
  } catch (e) {
    console.error('更新设置失败：' + e.message);
    process.exitCode = 1;
  }
  return;
}

// 如果是 update 命令，执行手动更新（下载 tarball → 校验 SRI / provenance → 安装）
if (args[0] === 'update') {
  const { checkAndAutoUpdate } = require('../src/updater');
  console.log(chalk.cyan('\n🔄 正在检查更新...\n'));
  checkAndAutoUpdate({
    currentVersion: require('../package.json').version,
    force: true,
    autoInstall: true,
    notify: (msg) => console.log(chalk.gray(msg))
  }).then((r) => {
    if (r && r.skipped) {
      console.log(chalk.yellow('另一个窗口正在更新，请稍后再试。\n'));
      process.exit(0);
    }
    if (r && r.ok && r.updated) {
      console.log(chalk.green(`\n✓ 更新完成（v${r.latestVersion}）！重启 apicode 后生效。\n`));
      process.exit(0);
    }
    if (r && r.ok && !r.updateAvailable) {
      console.log(chalk.green('✓ 已是最新版本！\n'));
      process.exit(0);
    }
    console.error(chalk.red('\n❌ 更新失败:'), (r && r.error) || '未知错误');
    console.log(chalk.yellow('\n您可以手动执行: npm install -g api-code-cli@latest\n'));
    process.exit(1);
  }).catch((e) => {
    console.error(chalk.red('\n❌ 更新失败:'), (e && e.message) || e);
    process.exit(1);
  });
  return;
}

// 如果是 serve 命令，启动代理服务器
if (args[0] === 'serve') {
  const ProxyServer = require('../src/proxy/server');
  let port = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' || args[i] === '-p') {
      port = parseInt(args[i + 1]) || null;
    }
  }

  const proxy = new ProxyServer({ port });

  (async () => {
    try {
      await proxy.start();
    } catch (error) {
      console.error('❌ 启动代理失败:', error.message);
      process.exit(1);
    }
  })();

  return;
}

// 如果是 monitor 命令，启动原有监控模式
if (args[0] === 'monitor') {
  require('./cli-monitor');
  return;
}

// 默认启动 REPL 模式（已内置工具能力，无需 agent 子命令）
startREPL();


// 拆出的子模块（/model 选择、/style /mod 动作、斜杠命令、底部固定输入框 REPL）
const {
  selectOrAddAPI, selectModelForExisting
} = require('../src/cli/setup');
const { applyStyleChoice, notifyStartupContext, bootMcpAsync } = require('../src/cli/actions');
const { handleFixedCommand } = require('../src/cli/commands');
const { startDockREPL } = require('../src/cli/dock');

async function startREPL() {
  // 开屏动画：lusion 风格大字流水灯（备用屏内播放约 2 秒，任意键跳过；非 TTY / --no-anim 不播）
  // 只接管备用屏，不往主屏或对话记录里写任何一帧；播完归还主屏后再进入配置选择。
  if (process.stdout.isTTY && process.stdin.isTTY) {
    try {
      await require('../src/boot-anim').bootScreen({
        version: require('../package.json').version,
        out: process.stdout
      });
    } catch (e) { /* 纯观感层：异常不影响启动 */ }
  }
  term.clear();

  // 选择或添加 API 配置
  const apiConfig = await selectOrAddAPI();

  if (!apiConfig) {
    term('\n\n按任意键退出...');
    await term.inputField({ cancelable: false }).promise;
    process.exit(0);
  }

  // 如果是从 addNewAPI 返回的，会包含 selectedModel
  let model = apiConfig.selectedModel;

  // 如果没有选择模型（从已有配置选择的），则获取并选择模型
  if (!model) {
    model = await selectModelForExisting(apiConfig);
  }

  // 初始化配置
  const config = {
    ...apiConfig,
    model: model,
    systemPrompt: 'You are a helpful AI assistant with file system and command execution capabilities.'
  };

  // 扫描本机技能目录（同步，必须在建 Agent 之前：system prompt 要带上技能索引）
  config.skills = discoverSkills({ rootDir: process.cwd() });

  // 读回上次选择的表达风格（必须在建 Agent 之前：风格段落要进首条 system prompt）
  const savedCfg = loadConfig() || {};
  const savedStyle = String(savedCfg.style || '').toLowerCase();
  config.style = isValidStyle(savedStyle) ? savedStyle : DEFAULT_STYLE;
  // 读回上次选择的思考强度（全局偏好，config.json 的 reasoningEffort 字段）
  config.reasoningEffort = normalizeReasoningEffort(savedCfg.reasoningEffort);
  // 读回上次选择的运行模式（default / auto / plan，config.json 的 mode 字段）
  config.mode = normalizeMode(savedCfg.mode);
  // 上下文自动压缩阈值（默认 726K，可在 config.json 用 compactThreshold 覆盖）
  if (savedCfg.compactThreshold) config.compactThreshold = savedCfg.compactThreshold;
  // 交互会话持续检查更新，默认只提示。
  // 显式设置 autoUpdateInstall=true 才允许后台自动下载安装（默认关闭）
  config.autoUpdate = savedCfg.autoUpdate !== false;
  config.autoUpdateInstall = savedCfg.autoUpdateInstall === true;
  // 安全 / 权限 / hooks / 长期记忆 / 输出上限（config.json 可配置）
  config.permissions = savedCfg.permissions;
  config.hooks = savedCfg.hooks;
  config.configFile = require('../src/paths').configFile();
  config.allowOutsideProject = savedCfg.allowOutsideProject === true;
  config.requireReadBeforeWrite = savedCfg.requireReadBeforeWrite !== false;
  // v1.16：模型路由 / 提示缓存 / 自动记忆 / 内联图片 / 音频 / LSP 自动安装 / 沙箱与预算等
  for (const key of ['toolTimeoutMs', 'browserFlowStepMs', 'autoPlan', 'responsiveCheck', 'acceptanceGate', 'acceptanceGateMaxNudges', 'affectedTests', 'frontendCheck',
    'frontendUrl', 'familyTuning', 'familyCorrection', 'subagentWorktree']) {
    if (savedCfg[key] !== undefined) config[key] = savedCfg[key];
  }
  config.promptCaching = savedCfg.promptCaching;
  config.forcePromptCacheKey = savedCfg.forcePromptCacheKey === true;
  config.autoMemory = savedCfg.autoMemory;
  config.inlineImages = savedCfg.inlineImages === true;
  config.audio = savedCfg.audio;
  config.lsp = savedCfg.lsp;
  config.lspAutoInstall = savedCfg.lspAutoInstall === true;
  config.sandbox = savedCfg.sandbox;
  config.sandboxNetwork = savedCfg.sandboxNetwork === true;
  config.sandboxFsIsolation = savedCfg.sandboxFsIsolation !== false;
  config.permissionMode = savedCfg.permissionMode;
  config.protocol = savedCfg.protocol;
  config.budgetUSD = savedCfg.budgetUSD;
  config.retry = savedCfg.retry;
  config.customTools = undefined;
  config.toolProfile = savedCfg.toolProfile;
  config.enabledTools = savedCfg.enabledTools;
  config.marketplaceIndex = savedCfg.marketplaceIndex;
  if (savedCfg.maxSteps) config.maxSteps = savedCfg.maxSteps;
  config.maxAutoContinue ??= savedCfg.maxAutoContinue;
  if (savedCfg.maxOutputTokens) config.maxOutputTokens = savedCfg.maxOutputTokens;
  if (savedCfg.deployment || apiConfig.deployment) config.deployment = savedCfg.deployment || apiConfig.deployment;
  if (savedCfg.apiVersion || apiConfig.apiVersion) config.apiVersion = savedCfg.apiVersion || apiConfig.apiVersion;
  if (savedCfg.region || apiConfig.region) config.region = savedCfg.region || apiConfig.region;
  if (savedCfg.projectId || apiConfig.projectId) config.projectId = savedCfg.projectId || apiConfig.projectId;
  // 记住本次选择的 API 配置与模型（供 apicode -p / SDK 非交互模式直接使用）
  try { saveConfig({ ...loadConfig(), lastApi: apiConfig.name, lastModel: model }); } catch (e) { /* ignore */ }

  const engine = new REPLAgentEngine(config);

  // 交互式终端走新的「底部固定输入框」全屏界面（鼠标 + 光标 + 动效）；
  // 非 TTY（管道 / CI）保留旧的逐行输出界面，保证日志可读。
  if (process.stdout.isTTY && process.stdin.isTTY) {
    return startDockREPL(config, engine);
  }

  const ui = new REPLFixedUI(config);
  ui.setUiStyle(config.style);

  // 初始化界面
  ui.init();

  // 打印初始统计（只打印统计，不重绘输入行，因为 init 已经画了）
  ui.sessionStats = engine.getSessionStats();
  ui.printStats();
  ui.drawInputLine();

  // 技能加载提示（此时 UI 已就绪、无按键竞态）
  if (config.skills.length > 0) {
    ui.showInfo(`本机发现 ${config.skills.length} 个技能：输入 / 搜索（打字过滤、↑↓ 选择、PgUp/PgDn 翻页、回车加载进上下文）`);
  }
  if (config.style !== DEFAULT_STYLE) {
    ui.showInfo(`当前风格：${styleTag(config.style)}（只改表达方式，代码能力与危险操作确认不变；/style code 切回）`);
  }
  if (config.mode !== 'default') {
    ui.showInfo(`当前运行模式：${config.mode}（${(MODES_META[config.mode] || {}).desc || ''}；/mod 可切换）`);
  }
  notifyStartupContext(engine, ui);
  bootMcpAsync(engine, ui);

  // 非 TTY 模式仅在启动时检查一次。
  startAutoUpdate({
    currentVersion: require('../package.json').version,
    enabled: config.autoUpdate !== false,
    autoInstall: config.autoUpdateInstall === true,
    notify: (msg) => { try { ui.showInfo(msg); } catch (e) { /* ignore */ } }
  });

  // 确认函数（危险操作逐条询问）
  const confirmState = { allowAll: false };
  const makeConfirm = (state) => async ({ name, args, preview, dangerous }) => {
    if (state.allowAll) return true;

    // 清除输入行，打印确认信息
    term.eraseLine();
    term.column(1);
    console.log(chalk.yellow(`\n🔧 工具调用: ${chalk.bold(name)}`));
    if (preview) {
      const lines = preview.split('\n').slice(0, 5);
      lines.forEach(line => console.log(chalk.gray('  ' + line)));
      if (preview.split('\n').length > 5) {
        console.log(chalk.gray(`  ... (还有 ${preview.split('\n').length - 5} 行)`));
      }
    }

    return new Promise((resolve) => {
      term.yellow('确认? (y=同意 / n=拒绝 / a=本次全部同意 / s=始终允许并记住): ');
      term.inputField({ cancelable: false }, (err, input) => {
        console.log(''); // 换行
        const choice = (input || '').trim().toLowerCase();
        if (choice === 'a') {
          state.allowAll = true;
          resolve(true);
        } else if (choice === 's') {
          resolve({ approved: true, remember: true });
        } else {
          resolve(choice === 'y');
        }
        // 重绘输入行
        ui.drawInputLine();
      });
    });
  };

  // 键盘事件处理
  let inputBuffer = '';
  let isProcessing = false;
  const preferences = require('../src/cli/preferences').syncTerminal(engine, ui, config, () => isProcessing);
  let abortController = null; // 用于中断请求

  // —— `/` 前缀实时候选面板 ——
  // 画在输入行下方、不永久占行：每行以 '\n' 下移造行，画完用相对 up(n) 回到输入行；
  // 全程只用列/相对移动，绝不查游标位置（terminal-kit 的 getCursorLocation 在 Windows 上不可靠）。
  const SLASH_COMMANDS = [
    { cmd: '/help', desc: '显示帮助' },
    { cmd: '/clear', desc: '清空会话' },
    { cmd: '/model', desc: '查看/切换模型' },
    { cmd: '/style', desc: '切换 Agent 风格' },
    { cmd: '/skills', desc: '技能状态与搜索' },
    { cmd: '/plugin', desc: '插件管理：选择启用的插件 / 安装 / 卸载' },
    { cmd: '/hub', desc: '打开插件市场（浏览 / 下载 / 发布 / 创建）' },
    { cmd: '/create', desc: '创建自己的插件 / 技能并交给 apicode 编写（/create <名称> [需求]）' },
    { cmd: '/publish', desc: '发布自己做的插件到市场，或安装给自己使用' },
    { cmd: '/exit', desc: '返回对话界面（会话保留）' },
    { cmd: '/quit', desc: '退出 apicode（同 Ctrl+C）' }
  ];
  // items = 完整匹配列表；sel = 绝对选中下标；win = 可见窗口起始下标（几百个技能也能翻到底）
  // mode: 'slash' = 输入 / 时的实时搜索；'pick' = 命令回车后的二级选择面板（/style），
  //       两种模式共用同一套行渲染与 up(n) 记账，只是条目来源和 Enter 的落点不同
  const panel = { items: [], sel: -1, win: 0, rows: 0, dismissed: false, total: 0, query: '', mode: 'slash', hint: '' };

  // 整串已经是一个可直接执行的命令形态 → 不弹面板，把 Enter 留给命令逻辑
  function isCommandForm(buf) {
    const low = (buf || '').toLowerCase().trim();
    return SLASH_COMMANDS.some(c => c.cmd === low) || low === '/skills all';
  }

  // 可见正文行数（不含提示行），随视口高度变化
  function panelBodyRows() {
    return Math.max(1, skillPanel.panelRowBudget(term.height) - 1);
  }

  // 条目挑选与行渲染都在 src/skill-panel.js（纯函数，可按列宽单测「每行只占一行」）
  function buildPanelItems(query) {
    const r = skillPanel.buildItems({
      skills: config.skills,
      commands: SLASH_COMMANDS,
      query
    });
    panel.total = r.total;
    return r.items;
  }

  function panelLines(items) {
    return skillPanel.buildLines({
      items,
      selected: panel.sel,
      winStart: panel.win,
      rows: panelBodyRows(),
      query: panel.query,
      total: panel.total,
      cols: skillPanel.panelCols(term.width),
      hint: panel.hint || undefined,
      pendingNames: engine.getPendingSkills().map(s => s.name),
      loadedNames: engine.getLoadedSkills()
    });
  }

  // 移动选中项并保证它在可见窗口内（窗口随之滚动 = 翻页）
  function moveSel(delta) {
    const n = panel.items.length;
    if (n === 0) return;
    const rows = panelBodyRows();
    panel.sel = Math.max(0, Math.min(n - 1, panel.sel + delta));
    if (panel.sel < panel.win) panel.win = panel.sel;
    else if (panel.sel >= panel.win + rows) panel.win = panel.sel - rows + 1;
    renderPanel();
  }

  function jumpSel(to) {
    const n = panel.items.length;
    if (n === 0) return;
    panel.sel = Math.max(0, Math.min(n - 1, to));
    const rows = panelBodyRows();
    if (panel.sel < panel.win) panel.win = panel.sel;
    else if (panel.sel >= panel.win + rows) panel.win = Math.max(0, panel.sel - rows + 1);
    renderPanel();
  }

  function renderPanel() {
    if (!process.stdout.isTTY) { panel.rows = 0; return; }
    try {
      // 游标此刻在输入行：清掉本行与其下方的一切（下方只可能是旧面板）
      term.column(1);
      term.eraseLine();
      if (panel.rows > 0) term.eraseDisplayBelow();
      ui.drawInputLine();

      const lines = panel.items.length ? panelLines(panel.items) : [];
      if (lines.length === 0) { panel.rows = 0; return; }

      // 记账必须等于真实下移的行数：只要有一行仍可能触边换行，up(n) 就会少回一行、
      // 输入行逐次往下漂并留下残渣 —— 这种情况宁可整块不画（fail-closed），也不能画歪。
      if (!skillPanel.fitsOneRowEach(lines, term.width)) {
        panel.items = [];
        panel.rows = 0;
        panel.mode = 'slash';
        panel.hint = '';
        return;
      }

      lines.forEach(l => {
        term('\n');          // 下移造行（贴近屏底时终端自然滚动，相对记账同样成立）
        term.column(1);
        term(l);
        term.styleReset();   // 必须在换行前复位，否则屏底新造的行会继承背景色
      });
      panel.rows = lines.length;
      term.up(lines.length); // 回到输入行（up 只接正数步长）
      term.column(1);
    } catch (e) {
      panel.items = [];
      panel.rows = 0;
      panel.mode = 'slash';
      panel.hint = '';
    }
  }

  function hidePanel() {
    panel.mode = 'slash';
    panel.hint = '';
    if (panel.items.length === 0 && panel.rows === 0) return;
    panel.items = [];
    panel.sel = -1;
    panel.win = 0;
    renderPanel();
  }

  // —— 二级选择面板：命令回车后接着用 ↑↓ 挑一项，再回车确认（/style）——
  function buildChoiceItems(list, currentId) {
    return list.map(s => ({
      type: 'choice',
      id: s.id,
      label: (s.tag ? s.tag + ' ' : '') + s.name + (s.id === currentId ? '（当前）' : ''),
      desc: s.summary
    }));
  }

  /** 打开选择面板；返回 false = 没得选（列表空、或非 TTY 画不出来），调用侧退回静态文案 */
  function beginPick(items, hint) {
    hidePanel();               // 先复位模式与旧行，再立新的条目
    if (!process.stdout.isTTY || items.length === 0) return false;
    panel.mode = 'pick';
    panel.items = items;
    panel.query = '';
    panel.total = items.length;
    panel.sel = 0;
    panel.win = 0;
    panel.hint = hint;
    renderPanel();
    return panel.items.length > 0;   // 画不出来会被 fail-closed 清空，这里据实回报
  }

  function beginStylePick() {
    const cur = engine.getStyle();
    return beginPick(
      buildChoiceItems(listStyles(), cur),
      `↑↓ 选择 · Enter 或数字确认 · Esc 取消 · 当前：${styleTag(cur)}`
    );
  }

  /**
   * `/exit` 的软返回：只把界面收干净，回到输入行。
   * 会话（messages、已加载技能、待发送队列、token 统计）一律不动 —— 这是与 /quit 的唯一区别。
   * 必须在 startREPL 内部定义：inputBuffer / panel / hidePanel 都是这个闭包的私有状态，
   * handleFixedCommand 是模块级函数，够不到它们，所以经 skillUi.softExit 注入。
   */
  function softExit() {
    inputBuffer = '';
    ui.inputBuffer = '';
    panel.dismissed = false;
    hidePanel();
    ui.showInfo('已返回对话界面（会话保留，可继续聊；退出请输入 /quit 或按 Ctrl+C）');
  }

  function refreshPanel() {
    if (!process.stdout.isTTY) return;

    if (!inputBuffer.startsWith('/')) {
      panel.dismissed = false;
      hidePanel();
      return;
    }
    if (panel.dismissed || isCommandForm(inputBuffer)) {
      hidePanel();
      return;
    }

    const query = inputBuffer.slice(1).trim();
    panel.mode = 'slash';      // 这是 `/` 搜索路径：模式与条目来源必须一致，别留旧的 pick
    panel.hint = '';
    panel.query = query;
    panel.items = buildPanelItems(query);
    panel.sel = panel.items.length > 0 ? 0 : -1;
    panel.win = 0;   // 查询词变了，窗口回到顶部
    renderPanel();
  }

  function reportSkillQueue(r) {
    if (r.ok) {
      ui.print(chalk.green(`  ✓ 已选入技能 ${r.name}（${r.chars} 字符）—— 下一条消息发出时会自动带上它的 SKILL.md 指令`));
    } else if (r.reason === 'pending') {
      ui.print(chalk.yellow(`  ℹ️ ${r.name} 已经在待发送队列里了`));
    } else if (r.reason === 'already') {
      ui.print(chalk.gray(`  ℹ️ ${r.name} 的指令已进入上下文，无需重复加载（/clear 可清掉）`));
    } else if (r.reason === 'read-fail') {
      ui.showError(`读取 ${r.name} 的 SKILL.md 失败: ${r.error}`);
    } else {
      ui.showError('未能识别该技能');
    }
  }

  function acceptPanelItem(item) {
    hidePanel(); // 先擦面板，后面 ui.print 才能正常占行
    if (!item) return;

    if (item.type === 'choice') {
      // 补一行等价命令，让 scrollback 里看得出这次选择等于敲了什么
      ui.print(chalk.gray('  → /style ' + item.id));
      applyStyleChoice(item.id, engine, ui, config);
      return;
    }

    if (item.type === 'cmd') {
      inputBuffer = item.cmd;
      ui.inputBuffer = item.cmd;
      ui.drawInputLine(); // 填好命令，再按一次 Enter 执行
      return;
    }

    const r = engine.queueSkill(item.skill);
    inputBuffer = '';
    ui.inputBuffer = '';
    reportSkillQueue(r);
  }

  const keyHandler = async (name, matches, data) => {
    if (isProcessing && name === 'ESCAPE') {
      // ESC 键中断当前请求
      if (abortController) {
        abortController.abort();
        abortController = null;
        isProcessing = false;
        confirmState.allowAll = false;

        // 清除输入行
        term.eraseLine();
        term.column(1);
        console.log(chalk.red('\n⚠️  已中断请求'));

        // 重绘输入行
        ui.drawInputLine();
      }
      return;
    }

    if (isProcessing) return; // 处理中禁止其他输入

    // Ctrl+C 退出
    if (name === 'CTRL_C') {
      preferences.close();
      ui.cleanup();
      term.clear();
      term.cyan('\n再见！👋\n\n');
      process.exit(0);
    }

    // —— 候选面板按键：↑↓ 移动、PgUp/PgDn 翻页、Home/End 首尾、Tab/Enter 接受、Esc 收起 ——
    if (panel.items.length > 0) {
      if (name === 'UP') { moveSel(-1); return; }
      if (name === 'DOWN') { moveSel(1); return; }
      if (name === 'PAGE_UP') { moveSel(-panelBodyRows()); return; }
      if (name === 'PAGE_DOWN') { moveSel(panelBodyRows()); return; }
      if (name === 'HOME') { jumpSel(0); return; }
      if (name === 'END') { jumpSel(panel.items.length - 1); return; }
      if (name === 'TAB' || name === 'SHIFT_TAB') {
        acceptPanelItem(panel.items[Math.max(0, panel.sel)]);
        return;
      }
      if (name === 'ESCAPE') {
        const wasPick = panel.mode === 'pick';   // hidePanel 会把模式复位，先留个凭证
        panel.dismissed = true;
        hidePanel();
        if (wasPick) ui.showInfo(`已取消，仍使用 ${styleTag(engine.getStyle())}`);
        return;
      }
      if (name === 'ENTER' && !isCommandForm(inputBuffer)) {
        acceptPanelItem(panel.items[Math.max(0, panel.sel)]);
        return;
      }
    }

    // 退格键
    if (name === 'BACKSPACE') {
      if (inputBuffer.length > 0) {
        inputBuffer = inputBuffer.slice(0, -1);
        ui.updateInput(inputBuffer);
        refreshPanel();
      }
      return;
    }

    // 回车键 - 发送消息
    if (name === 'ENTER') {
      if (inputBuffer.trim().length === 0) return;

      const userMessage = inputBuffer.trim();
      preferences.refresh();
      inputBuffer = '';
      ui.inputBuffer = ''; // 同步清空 UI 的 inputBuffer
      panel.dismissed = false;
      hidePanel();         // 擦掉可能残留的面板行，避免变成脏行

      // 清除当前输入行并打印用户消息
      term.eraseLine();
      term.column(1);
      console.log(chalk.green('You: ') + userMessage);

      // 检查是否是命令
      if (userMessage.startsWith('/')) {
        const follow = await handleFixedCommand(userMessage, engine, ui, config, keyHandler, { report: reportSkillQueue, pickStyle: beginStylePick, softExit: softExit });
        if (typeof follow === 'string' && follow) {
          // 命令要求继续交给 Agent 处理（如 /create 创建插件骨架后开始编写）
          inputBuffer = follow;
          return keyHandler({ name: 'ENTER' });
        }
        ui.drawInputLine();
        return;
      }

      isProcessing = true;
      abortController = new AbortController();

      try {
        // 发送消息（带工具调用循环）
        const result = await engine.sendMessage(userMessage, {
          signal: abortController.signal,
          onText: (text) => {
            // 流式输出文本，不换行
            process.stdout.write(chalk.cyan(text));
          },
          onReasoning: (text) => {
            // 推理模型的思考内容，用灰色显示以区分正式回答
            process.stdout.write(chalk.gray(text));
          },
          onNotice: (text) => {
            // 截断 / 拒绝等状态提示，用黄色显示
            process.stdout.write(chalk.yellow(text));
          },
          onToolStart: ({ name, args }) => {
            ui.print(chalk.yellow(`\n🔧 调用工具: ${chalk.bold(name)}`));
          },
          onToolResult: ({ name, result, diffs }) => {
            // 文件改动：直接内联打印彩色 diff（红删绿增）
            if (Array.isArray(diffs) && diffs.length) {
              for (const d of diffs) {
                const rows = String((d && d.diff) || '').split('\n').filter(l => !l.startsWith('--- ') && !l.startsWith('+++ '));
                ui.print(chalk.gray(`  ✎ ${(d && d.path) || 'file'}`));
                for (const l of rows) {
                  if (l.startsWith('@@')) ui.print(chalk.cyan('  ' + l));
                  else if (l.startsWith('+')) ui.print(chalk.green('  ' + l));
                  else if (l.startsWith('-')) ui.print(chalk.red('  ' + l));
                  else ui.print(chalk.gray('  ' + l));
                }
              }
              return;
            }
            // 技能正文很长且已喂给模型，终端只报一行，避免刷屏；错误文本走通用显示
            if (name === 'load_skill' && result.startsWith('【技能')) {
              ui.print(chalk.gray(`  ↳ 已加载技能指令（${result.length} 字符，正文已喂给模型）`));
              return;
            }

            // 对于图片读取，只显示简短确认信息
            if (name === 'read_image') {
              try {
                const imageData = JSON.parse(result);
                if (imageData.type === 'image') {
                  ui.print(chalk.gray(`  已读取图像: ${imageData.path}`));
                  return;
                }
              } catch (e) {
                // 非图像数据，继续正常显示
              }
            }

            // 其他工具显示前3行结果
            const lines = result.split('\n').slice(0, 3);
            ui.print(chalk.gray('  结果: ' + lines.join('\n        ')));
            if (result.split('\n').length > 3) {
              ui.print(chalk.gray('  ...'));
            }
          },
          confirm: makeConfirm(confirmState),
          onComplete: (content, usage, sessionStats) => {
            // 只有在未中断的情况下才更新统计
            if (!abortController || !abortController.signal.aborted) {
              // AI 回复完成后换行，再打印统计
              console.log('\n');
              ui.updateStats(sessionStats);
            }
          }
        });

        // 如果被中断，不再执行后续操作
        if (abortController && abortController.signal.aborted) {
          return;
        }

      } catch (error) {
        if (error.name !== 'AbortError' && error.code !== 'ABORT_ERR') {
          ui.showError(error.message);
        }
      }

      // 重置状态（不需要再调用 drawInputLine，updateStats 已经调了）
      confirmState.allowAll = false;
      isProcessing = false;
      preferences.refresh();
      abortController = null;
      return;
    }

    // 普通字符输入
    if (data.isCharacter && !data.isControl) {
      const ch = String.fromCharCode(data.codepoint);
      if (panel.mode === 'pick') {
        // 二级面板：数字直接选中对应项；其他字符先收起面板，再按普通输入处理
        if (/^[1-9]$/.test(ch)) {
          const it = panel.items[Number(ch) - 1];
          if (it) { acceptPanelItem(it); return; }
        }
        hidePanel();
      }
      inputBuffer += ch;
      ui.updateInput(inputBuffer);
      refreshPanel();
    }
  };
  term.on('key', keyHandler);

  // 视口尺寸变化会打乱面板的行数记账，直接收起最稳
  term.on('resize', () => { hidePanel(); });
}

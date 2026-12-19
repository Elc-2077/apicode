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
  apicode skill <list|search|install|remove>    技能市场：从本地目录 / git / npm 安装技能
  apicode plugin <list|search|install|remove|enable|disable|publish>  插件：安装 / 启用停用 / 发布到市场
  apicode create [名称] [描述...]  创建自己的插件 / 技能骨架（--type skill --template tool|command|hook --publish --local --global）
  apicode hub [list|search|install|remove|publish|installed]  插件市场（GitHub marketplace/）：浏览 / 下载 / 上传
  apicode -hub                直接进入交互式插件市场（浏览 / 搜索 / 下载 / 上传自己的插件）
  apicode sandbox [--mode auto|on|off|soft] [--json]  查看命令沙箱状态（Linux bwrap / macOS sandbox-exec / Windows AppContainer）
  apicode pr-fix [PR编号] [--repo owner/name] [--max-rounds N] [--wait-seconds N] [--dry-run] [--json] [--reply] [--no-reviews]  自动 PR 修复闭环：CI 失败 / 评审意见 → Agent 修复 → 推送 → 复查
  apicode visual <test|approve|list> [名称] [url] [--threshold 0.001] [--full-page] [--update]  视觉回归验证：截图与基线逐像素对比
  apicode bench [--live] [--json]              离线自检 / 在线模型评测
  apicode image <文件>        在终端内联显示图片（iTerm2 / Kitty / Sixel）
  apicode voice <音频文件>    音频转写为文本（OpenAI 兼容 /audio/transcriptions）
  apicode update              检查并更新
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

// 顶层扩展子命令：skill / plugin / bench / image / voice / lsp-install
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

// 缓存上一次 /model 拉取到的模型列表，供按编号切换
let lastModelList = [];

// 如果是 update 命令，执行自动更新
if (args[0] === 'update') {
  const { execSync } = require('child_process');

  console.log(chalk.cyan('\n🔄 正在检查更新...\n'));

  try {
    // 获取当前版本
    const packageJson = require('../package.json');
    const currentVersion = packageJson.version;
    console.log(chalk.gray(`当前版本: ${currentVersion}`));

    // 获取最新版本
    const latestVersion = execSync('npm view api-code-cli version', { encoding: 'utf-8' }).trim();
    console.log(chalk.gray(`最新版本: ${latestVersion}\n`));

    if (currentVersion === latestVersion) {
      console.log(chalk.green('✓ 已是最新版本！\n'));
      process.exit(0);
    }

    console.log(chalk.yellow(`发现新版本 ${latestVersion}，开始更新...\n`));

    // 执行全局更新
    console.log(chalk.cyan('执行: npm install -g api-code-cli@latest\n'));
    execSync('npm install -g api-code-cli@latest', { stdio: 'inherit' });

    console.log(chalk.green('\n✓ 更新完成！\n'));
    process.exit(0);
  } catch (error) {
    console.error(chalk.red('\n❌ 更新失败:'), error.message);
    console.log(chalk.yellow('\n您可以手动执行: npm install -g api-code-cli@latest\n'));
    process.exit(1);
  }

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
  // 自动检查更新/自动下载开关（config.json 的 autoUpdate 字段，默认开启）
  config.autoUpdate = savedCfg.autoUpdate !== false;
  // 安全 / 权限 / hooks / 长期记忆 / 输出上限（config.json 可配置）
  config.permissions = savedCfg.permissions;
  config.hooks = savedCfg.hooks;
  config.configFile = path.join(os.homedir(), '.api-usage-tracker', 'config.json');
  config.allowOutsideProject = savedCfg.allowOutsideProject === true;
  config.requireReadBeforeWrite = savedCfg.requireReadBeforeWrite !== false;
  // v1.16：模型路由 / 提示缓存 / 自动记忆 / 内联图片 / 音频 / LSP 自动安装 / 沙箱与预算等
  config.routing = savedCfg.routing !== undefined ? savedCfg.routing : savedCfg.modelRouter;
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
  config.marketplaceIndex = savedCfg.marketplaceIndex;
  if (savedCfg.maxSteps) config.maxSteps = savedCfg.maxSteps;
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

  // 启动后异步检查更新，发现新版本自动后台下载安装（不阻塞界面）
  startAutoUpdate({
    currentVersion: require('../package.json').version,
    enabled: config.autoUpdate !== false,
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

/**
 * 居中打印一组列表行，并返回这一块的左侧补白（供随后的提示行对齐）。
 * 用 uifx.padWidth 按**最宽一行**算偏移：逐行各自居中会把编号打散成锯齿。
 * 提示行的 `请选择 (…)` 用同一个 pad，光标才会落在列表左边界下方。
 * 每行都按剩余列宽裁剪 —— 窄终端下越界会物理折行，把整屏排版打乱。
 */
function printCentered(lines) {
  const cols = term.width || 80;
  const pad = uifx.padWidth(lines, cols);
  const room = Math.max(8, cols - pad.length);
  lines.forEach((l) => console.log(pad + uifx.clipFor(l, room)));
  return pad;
}

/**
 * 居中打印一行提示（`请选择 (…)` 之类），与列表左边界对齐并裁到剩余列宽。
 * 提示行后面紧跟 inputField，光标就落在裁剪后的位置，不会跑到屏幕外。
 */
function printCenteredPrompt(pad, text, decorate) {
  const cols = term.width || 80;
  const room = Math.max(8, cols - pad.length);
  const body = uifx.clipFor(text, room);
  term(pad);
  term(decorate ? decorate(body) : body);
}

/**
 * 为已有配置选择模型
 */
async function selectModelForExisting(apiConfig) {
  term.clear();

  // 拉模型列表可能要几秒（站点慢时更久），显示一行静态等待提示，避免屏幕空着发呆
  const probe = await uifx.withLoader(
    '正在获取可用模型列表',
    () => fetchSiteModels(apiConfig.baseUrl, apiConfig.apiKey)
  );
  const models = probe.models;

  if (models.length === 0) {
    term.clear();
    uifx.printBrand('无法获取模型列表');
    uifx.outLine(uifx.T.err('✗ 无法从站点获取模型列表'));
    console.log();
    uifx.outLine(uifx.T.dim(`原因: ${probe.error || '未知'}`));
    console.log();
    uifx.outLine(uifx.T.warn('按任意键返回...'));
    await term.inputField({ cancelable: false }).promise;
    return await selectOrAddAPI();
  }

  term.clear();
  uifx.printBrand(`选择模型 · ${apiConfig.name}`);
  uifx.outLine(uifx.T.ok(`✓ 已获取站点可用模型（共 ${models.length} 个）`));
  console.log();

  // 整块居中：编号列与模型名列各自成列，块整体平移到屏幕中央
  const rows = models.map((m, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(m)}`);
  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, '请选择 (1-' + models.length + '): ', (s) => uifx.T.accent.bold(s));

  const response = await term.inputField({ cancelable: false }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (choice >= 1 && choice <= models.length) {
    return models[choice - 1];
  }

  return models[0];
}

/**
 * 选择或添加 API 配置
 */
async function selectOrAddAPI() {
  const apis = listApis();

  if (apis.length === 0) {
    term.clear();
    uifx.printBrand('添加 API 配置');
    uifx.outLine(uifx.T.warn('未找到已保存的 API 配置，请添加一个：'));
    console.log();
    return await addNewAPI();
  }

  term.clear();
  uifx.printBrand('选择一个 API 配置');

  const rows = [
    ...apis.map((api, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(api.name)} ${uifx.T.dim('— ' + api.baseUrl)}`),
    `  ${uifx.T.faint(String(apis.length + 1).padStart(2))}. ${uifx.T.text('添加新配置')}`,
    `  ${uifx.T.faint(String(apis.length + 2).padStart(2))}. ${uifx.T.text('删除配置')}`,
    `   ${uifx.T.faint('0')}. ${uifx.T.dim('退出')}`
  ];

  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, '请选择 (0-' + (apis.length + 2) + '): ', (s) => uifx.T.accent.bold(s));

  const response = await term.inputField({ cancelable: true }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (isNaN(choice) || choice === 0) {
    return null;
  }

  if (choice === apis.length + 1) {
    return await addNewAPI();
  }

  if (choice === apis.length + 2) {
    return await deleteAPI();
  }

  if (choice >= 1 && choice <= apis.length) {
    return apis[choice - 1];
  }

  return null;
}

/**
 * 删除 API 配置
 */
async function deleteAPI() {
  const apis = listApis();

  if (apis.length === 0) {
    term.clear();
    uifx.printBrand('删除 API 配置');
    uifx.outLine(uifx.T.err('没有可删除的配置'));
    await new Promise(resolve => setTimeout(resolve, 1500));
    return await selectOrAddAPI();
  }

  term.clear();
  uifx.printBrand('删除 API 配置');

  const rows = [
    ...apis.map((api, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(api.name)} ${uifx.T.dim('— ' + api.baseUrl)}`),
    `   ${uifx.T.faint('0')}. ${uifx.T.dim('返回')}`
  ];

  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, '请选择要删除的配置 (0-' + apis.length + '): ', (s) => uifx.T.warn.bold(s));

  const response = await term.inputField({ cancelable: true }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (isNaN(choice) || choice === 0) {
    return await selectOrAddAPI();
  }

  if (choice >= 1 && choice <= apis.length) {
    const api = apis[choice - 1];
    printCenteredPrompt(pad, `确认删除 "${api.name}"? (y/N): `, (s) => uifx.T.err.bold(s));
    const confirm = await term.inputField({ cancelable: false }).promise;

    if (confirm.toLowerCase() === 'y' || confirm.toLowerCase() === 'yes') {
      removeApi(api.name);
      console.log();
      uifx.outLine(uifx.T.ok(`✓ 已删除 "${api.name}"`));
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  return await selectOrAddAPI();
}

/**
 * 选择服务商预设（自动填地址+协议），或选自定义手动填。
 * @returns {Promise<object|null>} 选中的预设，或 null（自定义）
 */
async function pickPreset() {
  term.clear();
  term(uifx.T.accent.bold('\n  ▌ 选择服务商 '));
  term(uifx.T.dim('（自动填好请求地址，省得手敲；也可选「自定义」自己填）\n\n'));

  API_PRESETS.forEach((p, i) => {
    const num = String(i + 1).padStart(2);
    term(uifx.T.faint(`  ${num}. `));
    term(uifx.T.text(p.name));
    term(uifx.T.dim(`  ${p.baseUrl}`));
    if (p.note) term(uifx.T.warn(`  ${p.note}`));
    term('\n');
  });

  term('\n');
  term(uifx.T.accent('   0. '));
  term(uifx.T.text('自定义（手动填写请求地址）\n\n'));

  term(uifx.T.accent(`请选择 (0-${API_PRESETS.length}，直接回车=自定义): `));
  const response = await term.inputField({ cancelable: false }).promise;
  term('\n');

  const choice = parseInt(response);
  if (!isNaN(choice) && choice >= 1 && choice <= API_PRESETS.length) {
    return API_PRESETS[choice - 1];
  }
  return null;
}

/**
 * 添加新的 API 配置
 */
async function addNewAPI() {
  while (true) {
    // 先选服务商（自动填地址+协议），或选自定义手动填
    const preset = await pickPreset();

    term.clear();

    // 品牌页头（lusion 风格：橙色竖块 + 粗体字标 + 细横线），替代原来的 ASCII 大 Logo。
    // 宽高一律按**显示列**算；这里全用 moveTo(x, y) 的**绝对行号**排版，
    // 只要有任意一行折行，下面的输入框就会整体盖错位置，所以每行都裁到终端宽度内。
    const cols = term.width || 80;
    const brand = uifx.brandLines({ title: '配置 API' });
    const brandPad = uifx.padWidth(brand, cols);
    const startX = brandPad.length + 1;
    const room = Math.max(8, cols - brandPad.length - 1);
    let y = 3;

    brand.forEach(line => {
      term.moveTo(startX, y++);
      term(uifx.clipFor(line, room));
    });

    y += 3;

    // 绘制圆角框：宽度不能超过终端（窄终端下列框会被折断），并左右各留 1 列余量
    const boxWidth = Math.min(60, Math.max(24, cols - 4));
    const boxStartX = Math.max(1, Math.floor((cols - boxWidth) / 2));

    // 站点名称输入框
    term.moveTo(boxStartX, y);
    term(uifx.T.dim('站点名称'));
    drawRoundedBox(boxStartX, y + 1, boxWidth, 3);
    term.moveTo(boxStartX + 2, y + 2);
    const name = await term.inputField({
      cancelable: false,
      maxLength: boxWidth - 4
    }).promise;

    y += 5;

    // 请求地址输入框（选了预设就自动填好，可直接回车或再修改）
    term.moveTo(boxStartX, y);
    term(uifx.T.dim('请求地址'));
    if (preset) {
      term(uifx.T.faint('  ← '));
      term(uifx.T.ok(preset.name));
      term(uifx.T.faint(preset.note ? `  ${preset.note}` : ''));
    }
    drawRoundedBox(boxStartX, y + 1, boxWidth, 3);
    term.moveTo(boxStartX + 2, y + 2);
    const baseUrl = await term.inputField({
      cancelable: false,
      maxLength: boxWidth - 4,
      default: preset ? preset.baseUrl : ''
    }).promise;

    y += 5;

    // API Key 输入框
    term.moveTo(boxStartX, y);
    term(uifx.T.dim('API Key'));
    drawRoundedBox(boxStartX, y + 1, boxWidth, 3);
    term.moveTo(boxStartX + 2, y + 2);
    const apiKey = await term.inputField({
      echoChar: '*',
      cancelable: false,
      maxLength: boxWidth - 4
    }).promise;

    y += 4;

    // 检测：和 AURE 一样，GET /models 拉一次。拉到列表 = Key 有效 + 这就是可用模型（OpenAI 兼容）
    // 这段最多要发两次网络请求（/models 失败还会再验活一次），必须给进度反馈，
    // 否则屏幕上只挂着一行静态文字，用户分不清是在跑还是卡死了。
    // 官方 Anthropic 也支持 GET /v1/models；拿不到时退回这份兜底列表
    const ANTHROPIC_PRESET_MODELS = [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-sonnet-4-5',
      'claude-opus-4-1'
    ];

    let type = 'openai';
    let models = [];
    let probe = { models: [], error: null };

    await uifx.withLoader(
      '正在检测该站点可用模型',
      async () => {
        if (preset && preset.type === 'anthropic') {
          // 官方 Anthropic：先试 /v1/models 拿最新列表，失败再验活 + 预设兜底
          probe = await fetchAnthropicModels(baseUrl, apiKey);
          if (probe.models.length > 0) {
            type = 'anthropic';
            models = probe.models;
          } else {
            const anthropicTest = await testConnection(baseUrl, apiKey, 'anthropic');
            if (anthropicTest.status === 'ok') {
              type = 'anthropic';
              models = ANTHROPIC_PRESET_MODELS;
            } else {
              probe.error = anthropicTest.error || probe.error || 'Anthropic 接口验活失败';
            }
          }
        } else {
          probe = await fetchSiteModels(baseUrl, apiKey);
          if (probe.models.length > 0) {
            type = 'openai';
            models = probe.models;
          } else {
            // /models 拿不到：可能是 Anthropic 协议（x-api-key 鉴权），先试 /v1/models 再最小请求验活
            const anthropicProbe = await fetchAnthropicModels(baseUrl, apiKey);
            if (anthropicProbe.models.length > 0) {
              type = 'anthropic';
              models = anthropicProbe.models;
            } else {
              const anthropicTest = await testConnection(baseUrl, apiKey, 'anthropic');
              if (anthropicTest.status === 'ok') {
                type = 'anthropic';
                models = ANTHROPIC_PRESET_MODELS;
              }
            }
          }
        }
      },
      // 缩进到外框左边界：静态提示原地擦除用的是「回列首 + 擦整行」，
      // 带缩进才不会把左边框那一列擦掉。
      { indent: ' '.repeat(boxStartX) }
    );

    if (models.length === 0) {
      // 两条路都失败：把真实原因显示出来（401/403/超时/返回网页 等），不再只说「无法获取」
      term.moveTo(boxStartX, y);
      term(uifx.T.err.bold('✗ 检测失败: '));
      term(uifx.T.err(probe.error || '无法连接该站点'));

      y += 2;
      term.moveTo(boxStartX, y);
      term(uifx.T.warn('提示：确认 baseUrl 是 API 根地址（多数需带 /v1）、Key 正确、本地网络可直连该站点'));

      y += 2;
      term.moveTo(boxStartX, y);
      term(uifx.T.warn('按任意键返回重新填写...'));

      await term.inputField({ cancelable: false }).promise;
      continue; // 重新开始填写
    }

    term.moveTo(boxStartX, y);
    term(uifx.T.ok.bold('✓ 连接成功'));

    // 接口协议（决定用哪个端点/鉴权方式，不是模型）
    const detectedType = type === 'anthropic' ? 'Anthropic' : 'OpenAI 兼容';
    y += 1;
    term.moveTo(boxStartX, y);
    term(uifx.T.dim(`接口协议: ${detectedType}  |  可用模型: ${models.length} 个`));
    y += 1;

    // 直接从站点列出的可用模型里选（和 AURE 一致：信任 /models 这份列表）
    const selectedModel = await selectFromModelList(models, `选择模型（${name} - 共 ${models.length} 个）`);

    if (!selectedModel) {
      // 用户放弃，重新填写
      continue;
    }

    // 保存配置
    const api = addApi({
      name: name,
      baseUrl: baseUrl,
      apiKey: apiKey,
      type: type
    });

    term.grabInput({ mouse: false });

    // 返回配置和选择的模型
    return { ...api, selectedModel };
  }
}

/**
 * 从「站点列出的可用模型」里选一个（和 AURE 一致：信任 /models 返回的列表，不逐个实调）
 * @returns {Promise<string|null>} 选中的模型，或 null（放弃）
 */
async function selectFromModelList(models, title) {
  term.clear();
  uifx.printBrand(title || '选择模型');

  const rows = models.map((m, index) => `  ${uifx.T.faint(String(index + 1).padStart(2))}. ${uifx.T.text(m)}`);
  const pad = printCentered(rows);

  console.log();
  printCenteredPrompt(pad, `请选择要使用的模型 (1-${models.length}): `, (s) => uifx.T.accent.bold(s));
  const choice = await term.inputField({ cancelable: false }).promise;
  const idx = parseInt(choice);
  term('\n\n');

  if (idx >= 1 && idx <= models.length) {
    return models[idx - 1];
  }
  return models[0];
}

/**
 * 绘制圆角框
 */
function drawRoundedBox(x, y, width, height) {
  const line = (s) => term(uifx.T.faint(s));
  // 顶部边框
  term.moveTo(x, y);
  line('╭');
  line('─'.repeat(width - 2));
  line('╮');

  // 中间内容区域
  for (let i = 1; i < height - 1; i++) {
    term.moveTo(x, y + i);
    line('│');
    term.moveTo(x + width - 1, y + i);
    line('│');
  }

  // 底部边框
  term.moveTo(x, y + height - 1);
  line('╰');
  line('─'.repeat(width - 2));
  line('╯');
}

/**
 * 选择模型
 */
async function selectModel(apiConfig) {
  term.clear();

  term.cyan('正在获取可用模型列表...\n\n');

  let models = [];
  let fromAPI = false;

  // 尝试从 API 获取实际模型列表
  try {
    const result = await queryApi(apiConfig);

    if (result.status === 'ok' && result.models && result.models.length > 0) {
      models = result.models.map(m => m.id || m).slice(0, 20); // 最多显示20个
      fromAPI = true;
      term.green('✓ 已获取站点可用模型\n\n');
    }
  } catch (error) {
    // 获取失败，使用默认列表
  }

  // 如果没有获取到，使用预设列表（根据 URL 和 type 智能判断）
  if (models.length === 0) {
    term.yellow('⚠ 无法获取模型列表，使用预设列表\n\n');

    // 智能判断：检查是否为 Anthropic 兼容接口
    const url = (apiConfig.baseUrl || '').toLowerCase();
    const isAnthropicAPI = apiConfig.type === 'anthropic' ||
                          url.includes('/anthropic') ||
                          url.includes('claude') ||
                          url.includes('anthropic.com');

    if (isAnthropicAPI) {
      // Anthropic 或 Anthropic 兼容接口
      models = [
        'claude-3-5-sonnet-20241022',
        'claude-3-5-sonnet-20240620',
        'claude-3-opus-20240229',
        'claude-3-sonnet-20240229',
        'claude-3-haiku-20240307'
      ];
    } else {
      // OpenAI 兼容接口
      models = [
        'gpt-4o',
        'gpt-4o-mini',
        'gpt-4-turbo',
        'gpt-4',
        'gpt-3.5-turbo',
        'deepseek-chat',
        'deepseek-coder'
      ];
    }
  }

  term.clear();
  const sourceText = fromAPI ? '(来自 API)' : '(预设列表)';
  term.cyan(`选择模型（${apiConfig.name} - 共 ${models.length} 个 ${sourceText}）：\n\n`);

  models.forEach((model, index) => {
    term(`  ${index + 1}. ${model}\n`);
  });

  term('\n');
  term.green('请选择 (1-' + models.length + '): ');

  const response = await term.inputField({ cancelable: false }).promise;
  const choice = parseInt(response);

  term('\n\n');

  if (choice >= 1 && choice <= models.length) {
    return models[choice - 1];
  }

  return models[0];
}

/**
 * 交互式选择模型：↑↓ 移动，回车确认，1-9 直接选，ESC 取消。
 * 运行菜单期间临时摘掉 REPL 的按键监听，避免与菜单抢按键，结束后再装回去。
 */
async function pickModelInteractive(config, engine, ui, keyHandler) {
  // 拉列表期间只显示一行静态提示；完成/失败都会把那一行擦干净再往下走
  term.eraseLine();
  term.column(1);
  const probe = await uifx.withLoader(
    '正在获取可用模型',
    () => fetchModelsForConfig(config)
  );
  const models = probe.models || [];
  if (models.length === 0) {
    ui.showError('无法获取模型列表: ' + (probe.error || '未知'));
    ui.showInfo('当前模型: ' + config.model + '（可用 /model <名称> 手动切换）');
    return;
  }
  lastModelList = models;

  const curIndex = Math.max(0, models.indexOf(config.model));
  const items = models.map((m, i) => `${i + 1}. ${m}` + (m === config.model ? '  (当前)' : ''));

  // 提示行：同一行先擦掉等待提示的残留，再居中打出提示。
  // 这条提示是最长的一行，窄终端下必须裁剪 —— 折行会把 singleColumnMenu 的行记账打乱。
  // 颜色码在量宽时会被剥掉，所以先拼彩色串、再整体裁一次即可（不能分两段各裁各的预算）。
  term.eraseLine();
  term.column(1);
  const hintText = '选择模型（↑↓ 移动，回车确认，1-9 直接选，ESC 取消）';
  const hintPad = uifx.padWidth([hintText, ...items]);
  console.log(hintPad + uifx.clipFor(
    uifx.T.accent.bold('选择模型') + uifx.T.dim('（↑↓ 移动，回车确认，1-9 直接选，ESC 取消）'),
    Math.max(8, (term.width || 80) - hintPad.length)
  ));

  // 暂停 REPL 按键监听，交给菜单，结束后恢复
  if (keyHandler) term.removeListener('key', keyHandler);
  let selected = null;
  try {
    const res = await term.singleColumnMenu(items, {
      selectedIndex: curIndex,
      cancelable: true,
      exitOnUnexpectedKey: true,
      // 菜单项不居中（列表很长，居中会左边界跳来跳去），但左边界与提示行对齐
      leftPadding: hintPad,
      selectedLeftPadding: hintPad.slice(0, Math.max(0, hintPad.length - 2)) + '▶ '
    }).promise;

    if (res && !res.canceled && res.unexpectedKey === undefined) {
      selected = res.selectedIndex;
    } else if (res && /^[0-9]$/.test(res.unexpectedKey || '')) {
      const n = Number(res.unexpectedKey);
      if (n >= 1 && n <= models.length) selected = n - 1;
    }
  } finally {
    term.grabInput({ mouse: false });
    if (keyHandler) term.on('key', keyHandler);
  }

  if (selected === null || selected === undefined) {
    ui.showInfo('已取消，仍使用: ' + config.model);
    return;
  }

  const target = models[selected];
  engine.switchModel(target);
  config.model = target;
  ui.config.model = target;
  ui.showInfo('已切换到模型: ' + target);
}

/**
 * 应用风格：改 Agent（重建 system prompt）、改 UI 前缀、写回 config.json。
 * 保存失败只降级提示，本次会话仍然生效；不抛错打断对话。
 * @returns {boolean} 是否切成功
 */
function applyStyleChoice(id, engine, ui, config) {
  const want = String(id || '').trim().toLowerCase();
  if (!isValidStyle(want)) {
    ui.showError(`未知风格「${want}」。可选：${listStyles().map(s => s.id).join(' / ')}`);
    return false;
  }

  engine.setStyle(want);   // 重建 system prompt（OpenAI 分支同步改写 messages[0]）
  ui.setUiStyle(want);     // UI 提示前缀 + 统计栏标签
  config.style = want;

  try {
    const cfg = loadConfig() || {};
    saveConfig({ ...cfg, style: want });
  } catch (e) {
    ui.showError(`风格已在本次会话生效，但保存偏好失败：${e.message}`);
  }
  ui.showInfo(`已切换到 ${styleTag(want)}（代码能力与危险操作确认保持不变；/style 可再选，/style code 切回默认）`);
  return true;
}

/** 启动时提示自动加载的 AGENTS.md（项目规范）与默认自动压缩阈值 */
function notifyStartupContext(engine, ui) {
  try {
    const ag = typeof engine.getAgentsMd === 'function' ? engine.getAgentsMd() : null;
    if (ag && ag.files && ag.files.length) {
      const names = ag.files.map(f => f.name + '（' + f.path + '）').join('、');
      ui.showInfo(`已自动加载项目规范 ${names}（${ag.chars} 字符，已写入 system prompt）`);
    }
  } catch (e) { /* ignore */ }
}

/** 后台连接 MCP 服务（有配置时才提示；不阻塞界面启动） */
function bootMcpAsync(engine, ui) {
  let defs = {};
  try { defs = loadMcpServers(process.cwd(), loadConfig() || {}); } catch (e) { defs = {}; }
  if (!Object.keys(defs).length || typeof engine.startMcp !== 'function') return;
  engine.startMcp().then((r) => {
    try {
      if (r.connected > 0) ui.showInfo(`MCP 已连接 ${r.connected} 个服务，共 ${r.tools} 个外部工具（/mcp 查看）`);
      else if (r.failed > 0) ui.showError(`${r.failed} 个 MCP 服务连接失败（/mcp 查看详情）`);
    } catch (e) { /* ignore */ }
  }).catch((e) => { try { ui.showError('MCP 启动失败: ' + (e && e.message ? e.message : e)); } catch (e2) { /* ignore */ } });
}

function applyModeChoice(mode, engine, ui, config) {
  const want = normalizeMode(mode);
  engine.setMode(want);
  config.mode = want;
  if (ui && typeof ui.setMode === 'function') ui.setMode(want);
  else if (ui && ui.config) ui.config.mode = want;

  try {
    const cfg = loadConfig() || {};
    saveConfig({ ...cfg, mode: want });
  } catch (e) {
    ui.showError(`运行模式已在本次会话生效，但保存偏好失败：${e.message}`);
  }
  const meta = MODES_META[want];
  ui.showInfo(`运行模式已设为 ${want}${meta ? '（' + meta.desc + '）' : ''}；下一轮请求生效，/mod 可再选`);
  return want;
}

function applyReasoningChoice(level, engine, ui, config) {
  const want = REASONING_LEVELS.includes(level) ? level : normalizeReasoningEffort(level);
  engine.setReasoningEffort(want);
  config.reasoningEffort = want;
  if (ui && typeof ui.setReasoningEffort === 'function') ui.setReasoningEffort(want);
  else if (ui && ui.config) ui.config.reasoningEffort = want;

  try {
    const cfg = loadConfig() || {};
    saveConfig({ ...cfg, reasoningEffort: want });
  } catch (e) {
    ui.showError(`思考强度已在本次会话生效，但保存偏好失败：${e.message}`);
  }
  const meta = REASONING_META[want];
  ui.showInfo(`思考强度已设为 ${want}${meta ? '（' + meta.desc + '）' : ''}；下一轮请求生效，/think 可再选`);
  return want;
}

/**
 * 处理命令（固定输入框模式）
 * @param {{report:(r:any)=>void, pickStyle?:()=>boolean, softExit?:()=>void}} skillUi 由 startREPL 注入：
 *   report = 技能选入结果的文案，pickStyle = 打开 /style 的二级选择面板（返回 false 表示画不出来），
 *   softExit = /exit 的界面复位（清输入行、收面板），会话状态一律不动
 */
async function handleFixedCommand(command, engine, ui, config, keyHandler, skillUi = { report: () => {} }) {
  const parts = command.split(' ');
  const cmd = parts[0].toLowerCase();

  switch (cmd) {
    case '/help':
      ui.print(chalk.cyan('\n可用命令:'));
      ui.print(chalk.gray('  /help   - 显示帮助'));
      ui.print(chalk.gray('  /clear  - 清空会话'));
      ui.print(chalk.gray('  /model  - 查看/切换模型'));
      ui.print(chalk.gray('  /think  - 调整思考强度（off / low / medium / high / xhigh；直接回车弹选择面板）'));
      ui.print(chalk.gray('  /mod    - 运行模式（default 逐条确认 / auto 自动批准 / plan 只读计划；直接回车弹选择面板）'));
      ui.print(chalk.gray('  /compact - 手动压缩上下文为摘要（对话估算超过 726K tokens 时自动压缩）'));
      ui.print(chalk.gray('  /rollback - 回滚本会话修改过的文件（恢复到修改前的原始备份）'));
      ui.print(chalk.gray('  /mcp    - MCP 外部服务状态（/mcp reload 重新加载；连接 IDE/画图/剪辑/PCB 等工具）'));
      ui.print(chalk.gray('  /style  - 切换表达风格（直接回车弹选择面板 ↑↓ 选；也可 /style neko、/style code）'));
      ui.print(chalk.gray('            /style neko → 🐱 猫娘模式（只改说话语气，代码能力不变）'));
      ui.print(chalk.gray('            /style code → 切回默认技术风格'));
      ui.print(chalk.gray('  /skills - 技能状态（/skills <名称> 加载、/skills all 重扫列表）'));
      ui.print(chalk.gray('  /plugin - 插件管理（选择启用的插件 / 启用停用 / 安装 / 卸载 / 发布：/plugin enable|disable|install|remove|publish）'));
      ui.print(chalk.gray('  /hub    - 打开插件市场（GitHub marketplace/）：浏览 / 搜索 / 下载 / 安装；命令行 apicode -hub 进入交互式 Hub'));
      ui.print(chalk.gray('  /create - 创建自己的插件 / 技能骨架并交给 apicode 编写（/create <名称> [需求...]；别名 /creat）'));
      ui.print(chalk.gray('  /publish - 把自己做的插件发布到插件市场，或安装给自己使用（/publish [目录]）'));
      ui.print(chalk.gray('  /history - 查看历史对话（直接回车弹列表；/history <编号或ID前缀> 直接打开；列表顶部可「回到会话」；/history back 返回上一个会话）'));
      ui.print(chalk.gray('  /attach - 从剪贴板挂入文件（资源管理器 Ctrl+C 复制文件后执行，等同拖拽；也可直接在输入框按 Ctrl+V）'));
      ui.print(chalk.gray('  /paste  - 从剪贴板粘贴文件 / 文本 / 截图（图片会保存为临时 PNG 并提示用 read_image 查看）'));
      ui.print(chalk.gray('  /todo   - 查看当前任务清单（模型用 todo_write 维护）'));
      ui.print(chalk.gray('  /fork   - 分叉当前会话（复制全部上下文到新分支，后续对话互不影响）'));
      ui.print(chalk.gray('  /retry  - 重跑上一条用户消息；/edit <新内容> 编辑上一条消息后重跑'));
      ui.print(chalk.gray('  /memory - 查看长期记忆（/memory reload 重新读取；/memory add <内容> 写入项目记忆）'));
      ui.print(chalk.gray('  /trace  - 查看最近一次运行的耗时 trace（模型与工具调用）'));
      ui.print(chalk.gray('  /log    - 查看/设置日志级别（silent/error/warn/info/debug）'));
      ui.print(chalk.gray('  /cost   - 费用统计（按模型 / 工具拆分；/cost 查看，config.budgetUSD 可设预算）'));
      ui.print(chalk.gray('  /agents - 子 Agent 类型（.apicode/agents/*.md）与后台任务'));
      ui.print(chalk.gray('  /checkpoints - 查看步骤 checkpoint（/rollback <step-N> 回退到该步之前）'));
      ui.print(chalk.gray('  自定义命令：.apicode/commands/<名称>.md → /<名称>（支持 $ARGUMENTS / $1..$9）'));
      ui.print(chalk.gray('  # 记忆内容 → 快速写入项目长期记忆'));
      ui.print(chalk.gray('  确认框：y 允许 · n 拒绝 · a 本次全部同意 · s 始终允许并记住（写入 config.json 的 permissions.allow）'));
      ui.print(chalk.gray('  /exit   - 返回对话界面（不清空会话，可继续聊）'));
      ui.print(chalk.gray('  /quit   - 退出 apicode（同 Ctrl+C）'));
      ui.print(chalk.gray('  提示：输入 / 弹出技能搜索面板，可搜索全部 ' + engine.getSkills().length + ' 个技能'));
      ui.print(chalk.gray('        打字即过滤 · ↑↓ 选择 · PgUp/PgDn 翻页 · Home/End 首尾 · 回车加载进上下文 · Esc 关闭'));
      break;

    case '/clear':
      engine.clearSession();
      if (typeof skillUi.resetSession === 'function') skillUi.resetSession();
      ui.updateStats(engine.getSessionStats());
      ui.showInfo('会话已清空');
      break;

    case '/history':
    case '/resume':
      if (typeof skillUi.pickHistory === 'function') {
        await skillUi.pickHistory(parts.slice(1).join(' ').trim());
        break;
      }
      {
        const list = listSessions(20);
        if (!list.length) { ui.showInfo('还没有历史对话（发出第一条消息后自动保存）'); break; }
        ui.print(chalk.cyan('\n历史对话:'));
        list.forEach((s, i) => {
          ui.print(chalk.white(`  ${i + 1}. [${formatTime(s.updatedAt)}] ${s.title}`) + chalk.gray(`  (${s.turns} 轮 · ${s.model || '未知模型'} · ${s.id})`));
        });
        ui.showInfo('使用 /history <编号或ID前缀> 打开并恢复；当前界面请在底部输入框使用 /history 选择');
      }
      break;

    case '/model': {
      const arg = parts[1];
      if (!arg) {
        // 新版界面注入 pickModel（底部候选面板，可鼠标点击）；旧界面走 singleColumnMenu
        if (typeof skillUi.pickModel === 'function') {
          await skillUi.pickModel();
        } else {
          await pickModelInteractive(config, engine, ui, keyHandler);
        }
      } else {
        // 带参数：支持按编号（引用上一次列表）或直接按名称切换
        let target = arg;
        if (/^\d+$/.test(arg) && lastModelList[Number(arg) - 1]) {
          target = lastModelList[Number(arg) - 1];
        }
        engine.switchModel(target);
        config.model = target;
        ui.config.model = target;
        ui.showInfo('已切换到模型: ' + target);
      }
      break;
    }

    case '/think':
    case '/reasoning': {
      const arg = parts.slice(1).join(' ').trim().toLowerCase();
      const cur = normalizeReasoningEffort(engine.getReasoningEffort ? engine.getReasoningEffort() : config.reasoningEffort);
      if (!arg) {
        if (typeof skillUi.pickThink === 'function') {
          await skillUi.pickThink();
          break;
        }
        ui.print(chalk.cyan('\n思考强度（reasoning effort）:'));
        listReasoningLevels().forEach(l => {
          const mark = l.id === cur ? chalk.green('▶ ') : '  ';
          ui.print(mark + chalk.white(l.name) + chalk.gray(' — ' + l.desc + '  （/think ' + l.id + '）'));
        });
        ui.showInfo('当前思考强度：' + cur + '；切换后自动记住（config.json 的 reasoningEffort 字段）');
        break;
      }
      let level = arg;
      if (/^\d+$/.test(arg)) {
        level = REASONING_LEVELS[Number(arg) - 1];
        if (!level) { ui.showError(`编号超出范围，可选：1-${REASONING_LEVELS.length}（${REASONING_LEVELS.join(' / ')}）`); break; }
      } else if (!REASONING_LEVELS.includes(arg)) {
        ui.showError(`未知思考强度「${arg}」。可选：${REASONING_LEVELS.join(' / ')}`);
        break;
      }
      applyReasoningChoice(level, engine, ui, config);
      break;
    }

    case '/mod':
    case '/mode': {
      const arg = parts.slice(1).join(' ').trim().toLowerCase();
      const cur = normalizeMode(engine.getMode ? engine.getMode() : config.mode);
      if (!arg) {
        if (typeof skillUi.pickMode === 'function') {
          await skillUi.pickMode();
          break;
        }
        ui.print(chalk.cyan('\n运行模式:'));
        listModes().forEach(m => {
          const mark = m.id === cur ? chalk.green('▶ ') : '  ';
          ui.print(mark + chalk.white(m.name) + chalk.gray(' — ' + m.desc + '  （/mod ' + m.id + '）'));
        });
        ui.showInfo('当前运行模式：' + cur + '；切换后自动记住（config.json 的 mode 字段）');
        break;
      }
      let id = arg;
      if (/^\d+$/.test(arg)) {
        const picked = listModes()[Number(arg) - 1];
        id = picked ? picked.id : '';
        if (!id) { ui.showError(`编号超出范围，可选：1-${MODES.length}（${MODES.join(' / ')}）`); break; }
      }
      if (!isValidMode(id)) {
        ui.showError(`未知模式「${arg}」。可选：${MODES.join(' / ')}`);
        break;
      }
      applyModeChoice(id, engine, ui, config);
      break;
    }

    case '/compact': {
      try {
        if (typeof ui.setBusy === 'function') ui.setBusy(true, '压缩上下文');
        const res = await engine.compact();
        if (typeof ui.setBusy === 'function') ui.setBusy(false);
        ui.showInfo(`已压缩上下文：约 ${Math.round(res.beforeTokens / 1000)}K → ${Math.round(res.afterTokens / 1000)}K tokens（${res.beforeMessages} 条 → ${res.afterMessages} 条消息），摘要已替换旧历史`);
        if (typeof skillUi.onCompact === 'function') skillUi.onCompact(res);
      } catch (e) {
        if (typeof ui.setBusy === 'function') ui.setBusy(false);
        if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) break;
        ui.showError('上下文压缩失败: ' + (e && e.message ? e.message : e));
      }
      break;
    }

    case '/rollback': {
      if (parts[1] && /^(step-)?\d+$/.test(parts[1]) && engine.agent && engine.agent.checkpoints) {
        const r = engine.agent.checkpoints.rollbackTo(parts[1]);
        if (!r.ok) { ui.showError(r.error); break; }
        ui.showInfo(`已回退到 ${parts[1]} 之前：恢复 ${r.restored.filter(x => x.action === 'restored').length} 个文件，删除 ${r.restored.filter(x => x.action === 'deleted').length} 个新建文件`);
        break;
      }
      const backups = typeof engine.listBackups === 'function' ? engine.listBackups() : [];
      if (!backups.length) {
        ui.showInfo('本会话还没有修改过文件，没有可回滚的备份（每次写入/编辑前会自动备份原始版本）');
        break;
      }
      const res = engine.rollback();
      for (const p of res.restored) ui.print(chalk.gray('  ↩ 已恢复原文件: ' + p));
      for (const p of res.removed) ui.print(chalk.gray('  ✖ 已删除新建文件: ' + p));
      for (const f of res.failed) ui.print(chalk.red('  ✗ 回滚失败: ' + f.path + ' — ' + f.error));
      ui.showInfo(`回滚完成：恢复 ${res.restored.length} 个文件，删除 ${res.removed.length} 个新建文件${res.failed.length ? '，失败 ' + res.failed.length + ' 个' : ''}`);
      break;
    }

    case '/cost': {
      const ag = engine.agent;
      const summary = ag && ag.cost && typeof ag.cost.summary === 'function' ? ag.cost.summary() : null;
      if (!summary) { ui.showInfo('当前没有费用统计'); break; }
      let trace = null;
      try { trace = typeof engine.getTrace === 'function' ? engine.getTrace() : null; } catch (e) { trace = null; }
      const { formatCostReport } = require('../src/cost');
      ui.print(chalk.cyan('\n费用统计:'));
      ui.print(formatCostReport(summary, { trace }));
      break;
    }

    case '/agents': {
      const { listSubagents } = require('../src/subagents');
      const defs = listSubagents(process.cwd());
      ui.print(chalk.cyan('\n子 Agent 类型（.apicode/agents/*.md）:'));
      if (!defs.length) ui.print(chalk.gray('  （无）在 .apicode/agents/<名称>.md 定义，模型可用 task 工具指定 subagent_type'));
      for (const d of defs) ui.print(chalk.white('  ' + d.name + ' — ' + d.description) + chalk.gray((d.model ? ' · model=' + d.model : '') + (d.tools ? ' · tools=' + d.tools.join(',') : '')));
      const jobs = engine.agent && engine.agent.subagentJobs ? Array.from(engine.agent.subagentJobs.values()) : [];
      if (jobs.length) {
        ui.print(chalk.cyan('后台子 Agent 任务:'));
        for (const j of jobs) ui.print(chalk.gray(`  ${j.id} [${j.status}] ${j.description}`));
      }
      break;
    }

    case '/checkpoints': {
      const cp = engine.agent && engine.agent.checkpoints;
      if (!cp || typeof cp.list !== 'function') { ui.showInfo('当前没有 checkpoint 记录'); break; }
      const list = cp.list();
      if (!list.length) { ui.showInfo('还没有步骤 checkpoint（每次写文件/编辑会自动记录）'); break; }
      ui.print(chalk.cyan('\n步骤 checkpoint:'));
      for (const st of list) ui.print(chalk.gray(`  ${st.id} ${st.label} — ${st.files.length} 个文件${st.commands ? '，' + st.commands + ' 条命令' : ''}`));
      ui.print(chalk.gray('  用 /rollback <step-N> 回退到该步骤开始前'));
      break;
    }

    case '/mcp': {
      const arg = parts[1] ? parts[1].toLowerCase() : '';
      if ((arg === 'reload' || arg === 'restart' || arg === 'reconnect') && typeof skillUi.reloadMcp === 'function') {
        await skillUi.reloadMcp();
        break;
      }
      const mgr = typeof engine.getMcp === 'function' ? engine.getMcp() : null;
      const st = mgr && typeof mgr.status === 'function' ? mgr.status() : [];
      if (!st.length) {
        ui.print(chalk.cyan('\nMCP 外部服务: 未配置'));
        ui.print(chalk.gray('  在 ~/.api-usage-tracker/mcp.json（或 config.json 的 mcpServers 字段）配置，例如：'));
        ui.print(chalk.gray('  { "mcpServers": { "blender": { "command": "uvx", "args": ["blender-mcp"] } } }'));
        ui.print(chalk.gray('  command/args 可以是任意程序或脚本（npx / uvx / node / python …）；项目根目录也可放 .mcp.json'));
        ui.print(chalk.gray('  配置后执行 /mcp reload 连接；模型的 MCP 工具名为 mcp__<服务>__<工具>'));
        break;
      }
      const ready = st.filter(s => s.status === 'ready').length;
      ui.print(chalk.cyan(`\nMCP 外部服务（${ready}/${st.length} 已连接）:`));
      for (const s of st) {
        const mark = s.status === 'ready' ? chalk.green('● ') : (s.status === 'error' ? chalk.red('✗ ') : chalk.yellow('○ '));
        ui.print(mark + chalk.white(s.name) + chalk.gray(` [${s.status}] ${s.command}${(s.args || []).length ? ' ' + s.args.join(' ') : ''}`));
        if (s.error) ui.print(chalk.red('    ' + s.error));
        for (const t of s.tools) ui.print(chalk.gray(`    - ${t.name}  →  ${t.tool}`));
      }
      ui.showInfo('MCP 工具以 mcp__<服务>__<工具> 的形式提供给模型；/mcp reload 重新加载配置并重连');
      break;
    }

    case '/style': {
      // 风格 id 里不太可能有空格，但沿用 /skills 的收法保持一致
      const arg = parts.slice(1).join(' ').trim().toLowerCase();

      if (!arg) {
        // 不带参数：打开二级选择面板 —— ↑↓ 选风格、回车（或数字）确认、Esc 取消。
        // 面板画不出来（非 TTY、或窄到放不下两行）才退回静态列表。
        // 新版底部输入框界面的 pickStyle 返回 Promise（true = 已处理），旧界面返回同步布尔。
        if (typeof skillUi.pickStyle === 'function') {
          const handled = await skillUi.pickStyle();
          if (handled) break;
        }

        const cur = engine.getStyle();
        ui.print(chalk.cyan('\nAgent 风格（只改表达方式，不改代码能力与危险操作确认）:'));
        listStyles().forEach(s => {
          const mark = s.id === cur ? chalk.green('▶ ') : '  ';
          ui.print(mark + chalk.white((s.tag ? s.tag + ' ' : '') + s.name) +
            chalk.gray(' — ' + s.summary + '  （/style ' + s.id + '）'));
        });
        ui.showInfo('当前风格：' + styleTag(cur) + '；切换后会自动记住（写在 config.json 的 style 字段）');
        break;
      }

      if (!isValidStyle(arg)) {
        ui.showError(`未知风格「${arg}」。可选：${listStyles().map(s => s.id).join(' / ')}`);
        break;
      }

      applyStyleChoice(arg, engine, ui, config);
      break;
    }

    case '/skills': {
      // 技能名可能含空格：命令后全部参数并回一个名字
      const arg = parts.slice(1).join(' ').trim();
      const total = engine.getSkills().length;

      // /skills <名称>：不经面板，直接选入待发送队列
      if (arg && arg.toLowerCase() !== 'all') {
        const skill = findSkill(engine.getSkills(), arg);
        if (!skill) {
          ui.showError(`未找到技能「${arg}」（本机 ${total} 个；输入 / 可实时搜索）`);
          break;
        }
        skillUi.report(engine.queueSkill(skill));
        break;
      }

      const pending = engine.getPendingSkills();
      const loaded = engine.getLoadedSkills();

      ui.print(chalk.cyan('\n技能状态:'));
      ui.print(chalk.gray(`  本机发现 ${total} 个 · 待随下一条消息发出：${pending.length ? pending.map(s => `${s.name}(${s.chars} 字符)`).join(', ') : '无'}`));
      ui.print(chalk.gray(`  已进入上下文：${loaded.length ? loaded.join(', ') : '无'}（正文此后每轮都会重发，/clear 才移除）`));

      if (arg && arg.toLowerCase() === 'all') {
        // 重新扫盘（技能目录增删后不必重启），并热更新系统提示里的索引
        engine.setSkills(discoverSkills({ rootDir: process.cwd() }));
        const all = engine.getSkills();
        const shown = all.slice(0, 40);
        ui.print(chalk.gray(`  重新扫描后共 ${all.length} 个，前 ${shown.length} 个：`));
        shown.forEach(s => {
          const mark = pending.some(p => p.name === s.name) ? chalk.yellow(' ✓待发送')
            : (loaded.includes(s.name) ? chalk.blue(' ●已在上下文') : '');
          ui.print(chalk.gray('    ') + chalk.white(s.name) + mark);
        });
        if (all.length > shown.length) ui.print(chalk.gray('    …（输入 / 加关键字即可实时筛选全部）'));
      } else {
        ui.showInfo('输入 / 弹出技能搜索面板 → 继续打字缩小范围 → ↑↓ 选择 → 回车加载进上下文；/skills all 重扫并列前 40 个');
      }
      break;
    }

    case '/attach':
    case '/paste': {
      if (typeof skillUi.attachClipboard === 'function') {
        await skillUi.attachClipboard();
        break;
      }
      ui.showError('当前界面不支持从剪贴板读取文件，请在底部输入框按 Ctrl+V');
      break;
    }

    case '/whats-new': {
      const wn = require('../src/whats-new');
      ui.print(chalk.cyan('\n' + wn.formatPlain(require('../package.json').version)));
      break;
    }

    case '/vim': {
      const on = typeof ui.toggleVim === 'function' ? ui.toggleVim() : false;
      ui.showInfo(on ? 'vim 模式已开启：Esc 进入 normal，i/a/A/I/o/O 回到插入；Ctrl+J 换行' : 'vim 模式已关闭');
      break;
    }

    case '/todo': {
      const { formatTodos } = require('../src/tools-extra');
      const todos = typeof engine.getTodos === 'function' ? engine.getTodos() : [];
      ui.print(chalk.cyan('\n' + formatTodos(todos || [])));
      if (!todos || !todos.length) ui.showInfo('模型处理多步骤任务时会用 todo_write 工具维护任务清单');
      break;
    }

    case '/fork': {
      try {
        const child = typeof engine.forkSession === 'function' ? engine.forkSession() : null;
        if (!child) { ui.showError('当前引擎不支持会话分叉'); break; }
        const n = Array.isArray(child.messages) ? child.messages.filter(m => m && m.role !== 'system').length : 0;
        ui.showInfo(`已分叉会话：新分支包含 ${n} 条消息，后续对话与任务清单互不影响`);
      } catch (e) { ui.showError('分叉失败: ' + e.message); }
      break;
    }

    case '/retry': {
      if (typeof skillUi.retryLast === 'function') { await skillUi.retryLast(); break; }
      const t = typeof engine.getLastUserText === 'function' ? engine.getLastUserText() : '';
      if (!t) { ui.showError('没有可重跑的用户消息'); break; }
      ui.showInfo('当前界面请在底部输入框使用 /retry 重跑上一条消息');
      break;
    }

    case '/edit': {
      const newText = command.slice(cmd.length).trim();
      if (!newText) {
        const t = typeof engine.getLastUserText === 'function' ? engine.getLastUserText() : '';
        if (!t) { ui.showError('没有可编辑的用户消息'); break; }
        ui.print(chalk.cyan('\n上一条用户消息：'));
        ui.print(chalk.white(t));
        ui.showInfo('使用 /edit <新内容> 替换上一条消息并重跑（其后的对话历史会被截断）');
        break;
      }
      if (typeof skillUi.editAndRerun === 'function') { await skillUi.editAndRerun(newText); break; }
      const r = typeof engine.editLastUser === 'function' ? engine.editLastUser(newText) : { ok: false };
      ui.showInfo(r.ok ? '已替换上一条用户消息（当前界面请在底部输入框使用 /edit）' : '没有可编辑的用户消息');
      break;
    }

    case '/memory': {
      const { loadMemories, memoryPaths, appendMemory } = require('../src/memory');
      const arg = command.slice(cmd.length).trim();
      if (arg === 'reload') {
        const mem = typeof engine.refreshMemory === 'function' ? engine.refreshMemory() : loadMemories(process.cwd());
        ui.showInfo(`已重新读取长期记忆（项目 ${mem.project.length} 字符 · 全局 ${mem.global.length} 字符）`);
        break;
      }
      if (/^add\s+/i.test(arg)) {
        const text = arg.replace(/^add\s+/i, '').trim();
        if (!text) { ui.showError('用法：/memory add <要记住的内容>'); break; }
        try {
          const r = appendMemory(text, { scope: 'project', rootDir: process.cwd() });
          if (typeof engine.refreshMemory === 'function') engine.refreshMemory();
          ui.showInfo(`已写入项目记忆：${r.file}`);
        } catch (e) { ui.showError('写入记忆失败: ' + e.message); }
        break;
      }
      const mem = loadMemories(process.cwd());
      const paths = memoryPaths(process.cwd());
      ui.print(chalk.cyan('\n长期记忆:'));
      ui.print(chalk.gray(`  项目记忆：${paths.project}（${mem.project.length} 字符）`));
      if (mem.project) ui.print(chalk.white(mem.project.slice(0, 3000)));
      ui.print(chalk.gray(`  全局记忆：${paths.global}（${mem.global.length} 字符）`));
      if (mem.global) ui.print(chalk.white(mem.global.slice(0, 3000)));
      ui.showInfo('/memory add <内容> 写入项目记忆 · /memory reload 重新读取（模型也可用 remember / memory_search 工具）');
      break;
    }

    case '/trace': {
      const t = typeof engine.getTrace === 'function' ? engine.getTrace() : null;
      if (!t) { ui.showInfo('还没有 trace（发起一次对话后可用 /trace 查看各模型 / 工具调用耗时）'); break; }
      ui.print(chalk.cyan(`\n最近一次运行 trace ${t.id}（总耗时 ${t.durationMs} ms）:`));
      if (!t.spans.length) ui.print(chalk.gray('  （无 span）'));
      for (const sp of t.spans) {
        ui.print(chalk.gray(`  ${String(sp.durationMs == null ? '-' : sp.durationMs + 'ms').padStart(8)}  ${sp.status === 'ok' ? '✓' : '✗'}  ${sp.name}`) + (sp.error ? chalk.red('  ' + sp.error) : ''));
      }
      break;
    }

    case '/log': {
      const arg = command.slice(cmd.length).trim().toLowerCase();
      const { LEVELS, logDir } = require('../src/logger');
      if (arg && arg in LEVELS) {
        if (typeof engine.setLogLevel === 'function') engine.setLogLevel(arg);
        ui.showInfo(`日志级别已设为 ${arg}（日志目录：${logDir()}）`);
      } else if (arg) {
        ui.showError(`未知日志级别「${arg}」，可选：${Object.keys(LEVELS).join(' / ')}`);
      } else {
        const cur = engine.getLogger ? engine.getLogger().level : 'warn';
        ui.print(chalk.cyan('\n日志:'));
        ui.print(chalk.gray(`  当前级别：${cur} · 目录：${logDir()}`));
        ui.showInfo('用法：/log silent|error|warn|info|debug（也可用环境变量 APICODE_LOG_LEVEL / APICODE_TRACE_FILE）');
      }
      break;
    }

    case '/hub': {
      const hub = require('../src/hub');
      const res = await hub.runHubFullscreen(ui, { config, rootDir: process.cwd(), engine, indexUrl: config.marketplaceIndex });
      if (res && res.created) {
        const pc = require('../src/plugin-create');
        const c = res.created;
        ui.showInfo(`✅ 已创建${c.type === 'skill' ? '技能' : '插件'}骨架：${c.dir}（${c.files.join('、')}）— 回到聊天区继续制作`);
        return pc.agentPromptFor(c, '');
      }
      break;
    }

    case '/create':
    case '/creat': {
      const pc = require('../src/plugin-create');
      const rest = command.slice(cmd.length).trim();
      const argv2 = rest ? rest.split(/\s+/) : [];
      const flag = (n) => { const i = argv2.indexOf(n); return i >= 0 && argv2[i + 1] ? argv2[i + 1] : ''; };
      const valFlags = new Set(['--type', '--template', '--desc', '--description', '--author', '--dir', '--name']);
      const pos = [];
      for (let i = 0; i < argv2.length; i++) {
        if (argv2[i].startsWith('-')) { if (valFlags.has(argv2[i])) i++; continue; }
        pos.push(argv2[i]);
      }
      const rawName = flag('--name') || pos[0] || '';
      if (!rawName) {
        ui.showError('用法：/create <名称> [需求描述...] [--type plugin|skill] [--template tool|command|hook]');
        ui.showInfo('例如：/create word-count 统计代码行数的工具；创建后直接在这里告诉 apicode 需求即可编写，完成后用 /publish 发布或自用');
        break;
      }
      const name = pc.normalizeName(rawName);
      const type = (flag('--type') || 'plugin').toLowerCase() === 'skill' ? 'skill' : 'plugin';
      const template = flag('--template') || (type === 'skill' ? 'skill' : 'tool');
      const req = flag('--desc') || flag('--description') || pos.slice(1).join(' ');
      const dir = flag('--dir') || require('path').resolve(process.cwd(), name);
      const r = pc.scaffoldPlugin(dir, { name, type, template, description: req });
      if (!r.ok) { ui.showError('创建失败：' + r.error); break; }
      ui.showInfo(`✅ 已创建${r.type === 'skill' ? '技能' : '插件'}骨架：${r.dir}（${r.files.join('、')}）`);
      ui.print(chalk.gray('  正在交给 apicode 编写；完成后可输入 /publish 发布到插件市场或安装给自己使用'));
      return pc.agentPromptFor(r, req);
    }

    case '/publish': {
      const hub = require('../src/hub');
      const mk = require('../src/marketplace');
      const pc = require('../src/plugin-create');
      const rootDir = process.cwd();
      const rest = command.slice(cmd.length).trim();
      const argv2 = rest ? rest.split(/\s+/) : [];
      const pos = argv2.filter(a => !a.startsWith('-'));
      let dir = pos[0] || '';
      if (!dir) {
        const cands = hub.findPublishDirs(rootDir);
        if (!cands.length) { ui.showError('没有找到可发布的插件目录（需要 apicode-plugin.json 或 SKILL.md）。先 /create <名称> 创建，或 /publish <目录>'); break; }
        if (cands.length === 1) dir = cands[0].dir;
        else if (typeof ui.pick === 'function') {
          const picked = await ui.pick(cands.map(c => ({ type: 'choice', id: c.dir, label: c.label, desc: c.dir })), '选择要发布 / 使用的插件目录 · ↑↓ 选择 · Enter 确认');
          if (!picked) break;
          dir = picked.id;
        } else dir = cands[0].dir;
      }
      const abs = require('path').resolve(rootDir, dir);
      const insp = hub.inspectLocal(abs);
      if (!insp.ok) { ui.showError('无法读取目录：' + insp.error); break; }
      let action = argv2.includes('--local') || argv2.includes('--install') ? 'local' : argv2.includes('--global') || argv2.includes('-g') ? 'global' : argv2.includes('--market') || argv2.includes('--publish') ? 'market' : '';
      if (!action) {
        if (typeof ui.pick === 'function') {
          const items = [
            { type: 'choice', id: 'market', label: '发布到插件市场', desc: '在 GitHub marketplace/ 提交并自动开 PR（需要 GITHUB_TOKEN）' },
            { type: 'choice', id: 'local', label: '仅自己使用 · 安装到当前项目', desc: '装入 .apicode/，仅当前项目生效' },
            { type: 'choice', id: 'global', label: '仅自己使用 · 安装到全局', desc: '装入 ~/.api-usage-tracker/，所有项目可用' }
          ];
          const picked = await ui.pick(items, `${insp.type === 'skill' ? '技能' : '插件'} ${insp.name}@${insp.version} · 选择发布到市场还是自己使用`);
          if (!picked) break;
          action = picked.id;
        } else action = 'market';
      }
      if (action === 'market') {
        ui.showInfo('正在提交到 GitHub marketplace/ …');
        const r = await hub.hubPublish(abs, { config, token: require('../src/hub').resolveToken({}) || undefined });
        if (!r.ok) { ui.showError('发布失败：' + r.error); break; }
        ui.showInfo(`✅ 已提交 ${insp.type === 'skill' ? '技能' : '插件'} ${r.name}@${r.version}${r.prUrl ? ' · PR：' + r.prUrl : ' · 分支：' + r.branch}`);
      } else {
        const global = action === 'global';
        const ir = insp.type === 'skill' ? mk.installSkill(abs, { rootDir, global }) : mk.installPlugin(abs, { rootDir, global });
        if (!ir.ok) { ui.showError('安装失败：' + ir.error); break; }
        if (insp.type !== 'skill') { try { mk.setPluginEnabled(ir.name || insp.name, true); } catch (e) { /* ignore */ } }
        const summary = hub.reloadEnginePlugins(engine);
        ui.showInfo(`✅ 已安装并启用${insp.type === 'skill' ? '技能' : '插件'} ${ir.name || insp.name}（${global ? '全局' : '当前项目'}）${summary ? '（已热加载）' : ''}`);
      }
      break;
    }

    case '/plugin':
    case '/plugins': {
      const mk = require('../src/marketplace');
      const hub = require('../src/hub');
      const sub = (parts[1] || '').toLowerCase();
      const arg = parts.slice(2).join(' ').trim();
      const rootDir = process.cwd();
      if (!sub) {
        await hub.runPluginForUI(ui, { config, rootDir, engine, indexUrl: config.marketplaceIndex });
        break;
      }
      if (sub === 'list') {
        const list = mk.loadPlugins(rootDir, { includeDisabled: true });
        if (!list.length) { ui.showInfo('还没有安装任何插件。用 /hub 或 apicode hub 浏览市场，或 /plugin install <名称>'); break; }
        for (const p of list) ui.print(chalk.gray(`  ${p.enabled ? '✓' : '✗'} ${p.name}${p.version ? '@' + p.version : ''} [${p.scope}] — ${p.description || ''} · 工具 ${p.tools.length} · 命令 ${p.commands.length}`));
        break;
      }
      if (sub === 'enable' || sub === 'disable') {
        if (!arg) { ui.showError('用法：/plugin ' + sub + ' <名称>'); break; }
        mk.setPluginEnabled(arg, sub === 'enable');
        const summary = hub.reloadEnginePlugins(engine);
        ui.showInfo(`插件 ${arg} 已${sub === 'enable' ? '启用' : '停用'}${summary ? '（已热加载：' + summary + '）' : ''}；下次启动同样生效`);
        break;
      }
      if (sub === 'install' || sub === 'add') {
        if (!arg) { ui.showError('用法：/plugin install <市场名称 | 本地目录 | git地址 | npm包>'); break; }
        ui.showInfo('正在安装 ' + arg + ' …');
        let r;
        if (mk.isMarketplaceRef(arg)) r = await mk.installFromMarketplace(arg.replace(/^(marketplace|hub|mp):/i, ''), { rootDir, config });
        else if (/^[a-z0-9][a-z0-9._-]*$/i.test(arg) && !require('fs').existsSync(arg)) {
          const hubRes = await mk.installFromMarketplace(arg, { rootDir, config });
          r = hubRes.ok ? hubRes : await mk.installPlugin(arg, { rootDir });
        } else r = await mk.installPlugin(arg, { rootDir });
        if (!r.ok) { ui.showError('安装失败：' + r.error); break; }
        mk.setPluginEnabled(r.name, true);
        const summary = hub.reloadEnginePlugins(engine);
        ui.showInfo(`✅ 已安装并启用插件 ${r.name}${summary ? '（已热加载）' : ''}`);
        break;
      }
      if (sub === 'remove' || sub === 'rm' || sub === 'uninstall') {
        if (!arg) { ui.showError('用法：/plugin remove <名称>'); break; }
        const r = mk.removePlugin(arg, { rootDir });
        if (!r.ok) { ui.showError('卸载失败：' + r.error); break; }
        hub.reloadEnginePlugins(engine);
        ui.showInfo(`✅ 已卸载插件 ${r.removed}`);
        break;
      }
      if (sub === 'publish' || sub === 'upload') {
        if (!arg) { ui.showError('用法：/plugin publish <本地插件目录> [--direct]（需要 GITHUB_TOKEN）'); break; }
        ui.showInfo('正在提交到 GitHub marketplace/ …');
        const r = await hub.hubPublish(arg, { direct: parts.includes('--direct'), config });
        if (!r.ok) { ui.showError('发布失败：' + r.error); break; }
        ui.showInfo(`✅ 已提交 ${r.name}@${r.version}${r.prUrl ? ' · PR：' + r.prUrl : ' · 分支：' + r.branch}`);
        break;
      }
      if (sub === 'hub') { await hub.runHubFullscreen(ui, { config, rootDir, engine, indexUrl: config.marketplaceIndex }); break; }
      ui.showError('用法：/plugin [list | enable <名称> | disable <名称> | install <名称|来源> | remove <名称> | publish <目录> | hub]');
      break;
    }

    case '/exit':
      // 软返回：只收拾界面，不动会话。上下文、已加载技能、待发送队列原样保留。
      // 真正退出走 /quit 或 Ctrl+C —— 这里绝不 process.exit。
      // 输入行与面板是 startREPL 闭包的私有状态，只能经注入的 softExit 复位。
      if (typeof skillUi.softExit === 'function') skillUi.softExit();
      break;

    case '/quit':
      try { await require('../src/hooks').fireHooks(config.hooksConfig || loadHookConfig(config, process.cwd()), 'SessionEnd', { cwd: process.cwd() }, { cwd: process.cwd() }); } catch (e) { /* ignore */ }
      ui.cleanup();
      term.clear();
      term.cyan('\n再见！👋\n\n');
      process.exit(0);
      break;

    default: {
      // 插件导出的斜杠命令：commands: [{ name:'/hello' | 'hello', description, run(args, ctx) }]
      let handled = false;
      try {
        const plugins = require('../src/marketplace').loadPlugins(process.cwd());
        for (const p of plugins) {
          for (const c of p.commands || []) {
            const cname = String(c.name || c.command || '').replace(/^\//, '').toLowerCase();
            if (!cname || cname !== cmd.slice(1)) continue;
            const fn = c.run || c.execute || c.handler;
            if (typeof fn !== 'function') continue;
            const out = await fn(parts.slice(1).join(' '), { rootDir: process.cwd(), config, engine, ui, args: parts.slice(1), plugin: p.name });
            if (out != null && out !== '') ui.print(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
            handled = true;
          }
        }
      } catch (e) { ui.showError('插件命令执行失败: ' + ((e && e.message) || e)); handled = true; }
      if (!handled) ui.showError('未知命令: ' + cmd);
      break;
    }
  }

  ui.drawInputLine();
}

/**
 * 处理命令（滚动模式）
 */
async function handleScrollCommand(command, engine, ui, config, rl) {
  const parts = command.split(' ');
  const cmd = parts[0].toLowerCase();

  switch (cmd) {
    case '/help':
      console.log(chalk.cyan('\n可用命令:'));
      console.log(chalk.gray('  /help   - 显示帮助'));
      console.log(chalk.gray('  /clear  - 清空会话'));
      console.log(chalk.gray('  /model  - 查看/切换模型'));
      console.log(chalk.gray('  /exit   - 退出'));
      console.log('');
      break;

    case '/clear':
      engine.clearSession();
      ui.updateStats(engine.getSessionStats());
      ui.showInfo('会话已清空');
      console.log('');
      break;

    case '/model':
      if (parts[1]) {
        engine.switchModel(parts[1]);
        config.model = parts[1];
        ui.config.model = parts[1];
        ui.showInfo('已切换到模型: ' + parts[1]);
      } else {
        ui.showInfo('当前模型: ' + config.model);
      }
      console.log('');
      break;

    case '/exit':
    case '/quit':
      rl.close();
      return;

    default:
      ui.showError('未知命令: ' + cmd);
      console.log('');
  }

  rl.prompt();
}

/**
 * 处理命令（旧全屏模式，已废弃但保留兼容）
 */
async function handleCommand(command, engine, ui, config) {
  const parts = command.split(' ');
  const cmd = parts[0].toLowerCase();

  switch (cmd) {
    case '/help':
      ui.showInfo('命令: /help /clear /model /stats /quit | Ctrl+C:退出 Ctrl+L:清空 Ctrl+D:详细统计');
      break;

    case '/clear':
      engine.clearSession();
      ui.messages = [];
      ui.refresh();
      ui.showInfo('会话已清空');
      updateTotalStats(ui, engine);
      break;

    case '/model':
      if (parts[1]) {
        engine.switchModel(parts[1]);
        config.model = parts[1];
        ui.config.model = parts[1];
        ui.refresh();
        ui.showInfo('已切换到模型: ' + parts[1]);
      } else {
        ui.showInfo('当前模型: ' + config.model);
      }
      break;

    case '/stats':
      ui.toggleDetailedStats();
      break;

    case '/quit':
    case '/exit':
      cleanup(ui);
      process.exit(0);
      break;

    default:
      ui.showError('未知命令: ' + cmd);
  }
}

/**
 * 更新总统计
 */
function updateTotalStats(ui, engine) {
  const totalStats = getStats({ days: 365 });
  const sessionStats = engine.getSessionStats();

  ui.updateStats(sessionStats, totalStats);
}

/**
 * 清理并退出
 */
function cleanup(ui) {
  ui.cleanup();
  term.clear();
  term.cyan('\n再见！👋\n\n');
}

/* ═══════════════════════════════════════════════════════════════════════
 * 底部固定输入框 REPL（TTY 下的默认界面，REPLDockUI）
 *   - 输入框常驻终端最底部，正文在上面滚动（PgUp/PgDn、滚轮可回看）
 *   - 输入光标可用 ←/→、Home/End、Ctrl+←/→ 移动，也可用鼠标点击定位
 *   - 状态栏元素（model / style / help / clear）、候选面板条目、确认按钮都支持鼠标点击
 *   - 动效：字标流动渐变、边框扫光、候选高亮缓动滑动、面板展开、忙碌动画、光标呼吸
 * 说明：确认 / 模型 / 风格面板都在底部浮层里完成，不再用 term.inputField / singleColumnMenu
 *       （那些会直接往备用屏上乱写，破坏全屏排版）。
 * ═══════════════════════════════════════════════════════════════════════ */

const DOCK_SLASH_COMMANDS = [
  { cmd: '/help', desc: '显示帮助' },
  { cmd: '/clear', desc: '清空会话' },
  { cmd: '/model', desc: '查看/切换模型' },
  { cmd: '/think', desc: '调整思考强度（off/low/medium/high/xhigh）' },
  { cmd: '/mod', desc: '运行模式（default/auto/plan）' },
  { cmd: '/compact', desc: '压缩上下文为摘要（超过 726K 自动压缩）' },
  { cmd: '/rollback', desc: '回滚本会话修改过的文件' },
  { cmd: '/mcp', desc: 'MCP 外部服务（IDE/画图/剪辑/PCB 等）' },
  { cmd: '/style', desc: '切换 Agent 风格' },
  { cmd: '/skills', desc: '技能状态与搜索' },
  { cmd: '/plugin', desc: '插件管理：选择启用的插件 / 安装 / 卸载' },
  { cmd: '/hub', desc: '打开插件市场（浏览 / 下载 / 发布 / 创建）' },
  { cmd: '/create', desc: '创建自己的插件 / 技能并交给 apicode 编写（/create <名称> [需求]）' },
  { cmd: '/publish', desc: '发布自己做的插件到市场，或安装给自己使用' },
  { cmd: '/history', desc: '历史对话：查看并恢复' },
  { cmd: '/todo', desc: '查看当前任务清单（todo_write）' },
  { cmd: '/vim', desc: '切换 vim 模式（Esc 进入 normal，i/a/A/I/o/O 返回插入）' },
  { cmd: '/whats-new', desc: '查看本版本更新内容' },
  { cmd: '/fork', desc: '分叉当前会话（复制上下文，后续互不影响）' },
  { cmd: '/retry', desc: '重跑上一条用户消息' },
  { cmd: '/edit', desc: '编辑上一条用户消息并重跑（/edit <新内容>）' },
  { cmd: '/memory', desc: '查看长期记忆（/memory reload | /memory add <内容>）' },
  { cmd: '/trace', desc: '查看最近一次运行的耗时 trace' },
  { cmd: '/log', desc: '日志级别（/log silent|error|warn|info|debug）' },
  { cmd: '/cost', desc: '费用统计（按模型 / 工具拆分）' },
  { cmd: '/agents', desc: '子 Agent 类型与后台任务' },
  { cmd: '/checkpoints', desc: '步骤 checkpoint（/rollback step-N 回退）' },
  { cmd: '/paste', desc: '从剪贴板粘贴文件 / 文本 / 图片（Ctrl+V）' },
  { cmd: '/attach', desc: '从剪贴板挂入文件（Ctrl+V）' },
  { cmd: '/exit', desc: '返回对话界面（会话保留）' },
  { cmd: '/quit', desc: '退出 apicode（同 Ctrl+C）' }
];

function buildDockChoiceItems(list, currentId) {
  return list.map(s => ({
    type: 'choice',
    id: s.id,
    label: (s.tag ? s.tag + ' ' : '') + s.name + (s.id === currentId ? '（当前）' : ''),
    desc: s.summary
  }));
}

function reportDockSkillQueue(r, ui) {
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

async function startDockREPL(config, engine) {
  let abortController = null;
  const confirmState = { allowAll: false };   // 本次「全部同意」只对当前这一轮请求有效

  // ── 历史会话持久化：每条普通消息后自动落盘，/history 可回放并恢复上下文 ──
  let currentSession = null;
  const sessionStack = [];   // 切换会话的历史栈（/history 顶部「回到会话」按它来回切换）
  function ensureSession() {
    if (!currentSession) {
      const now = Date.now();
      currentSession = {
        id: newSessionId(now), title: '', model: config.model, cwd: process.cwd(),
        createdAt: now, updatedAt: now, messages: [], display: []
      };
    }
    return currentSession;
  }
  function persistSession() {
    if (!currentSession) return false;
    const s = currentSession;
    s.model = config.model || s.model;
    s.updatedAt = Date.now();
    try { s.messages = engine.getMessages ? engine.getMessages() : []; } catch (e) { s.messages = []; }
    if (!s.title) {
      const firstUser = s.display.find(d => d.role === 'user');
      s.title = makeTitle(firstUser ? firstUser.text : '');
    }
    return saveSession(s);
  }

  let customCommands = [];
  try { customCommands = require('../src/commands').loadCustomCommands(process.cwd()).map(c => ({ cmd: c.command, desc: c.description })); } catch (e) { customCommands = []; }
  const ui = new REPLDockUI(config, {
    commands: DOCK_SLASH_COMMANDS.concat(customCommands),
    fileCompletions: (q) => require('../src/tui/file-completion').listFiles(process.cwd(), q),
    todos: () => (typeof engine.getTodos === 'function' ? engine.getTodos() : []),
    vim: !!config.vim,
    skills: () => engine.getSkills(),
    pendingNames: () => engine.getPendingSkills().map(s => s.name),
    loadedNames: () => engine.getLoadedSkills(),
    onSubmit: (text) => handleDockSubmit(text),
    onAbort: () => {
      if (!abortController) return;
      abortController.abort();
      abortController = null;
      confirmState.allowAll = false;
      ui.endStream();
      ui.print(chalk.red('⚠️  已中断请求'));
      ui.setBusy(false);
    },
    onAcceptItem: (item) => {
      if (!item) return;
      if (item.type === 'cmd') {
        ui.inputBuffer = item.cmd;   // 填好命令，再按一次 Enter 执行
        ui.drawInputLine();
        return;
      }
      if (item.type === 'skill') {
        const r = engine.queueSkill(item.skill);
        ui.inputBuffer = '';
        reportDockSkillQueue(r, ui);
      }
    }
  });

  // 危险操作确认：浮层卡片（可点击按钮 / y n a s 键 / ←→ + Enter）
  const makeConfirm = (state) => async ({ name, preview }) => {
    if (state.allowAll) return true;
    ui.endStream();
    ui.print(chalk.yellow('🔧 工具调用: ') + chalk.bold(name));
    const choice = await ui.confirm({ name, preview });
    if (choice === 'a') { state.allowAll = true; return true; }
    if (choice === 's') return { approved: true, remember: true };
    return choice === 'y';
  };

  // 命令处理需要的注入项（与旧界面 skillUi 同形，另加 pickModel）
  const skillUi = {
    report: (r) => reportDockSkillQueue(r, ui),
    attachClipboard: () => (typeof ui.pasteClipboard === 'function' ? ui.pasteClipboard() : { ok: false }),
    retryLast: async () => { const t = engine.getLastUserText(); if (!t) { ui.showError('没有可重跑的用户消息'); return; } ui.showInfo('重跑上一条消息…'); await handleDockSubmit(t); },
    editAndRerun: async (newText) => { const r = engine.editLastUser(newText); if (!r.ok) { ui.showError('没有可编辑的用户消息'); return; } ui.showInfo('已编辑上一条消息并重跑…'); await handleDockSubmit(newText); },
    softExit: () => {
      ui.inputBuffer = '';
      ui.showInfo('已返回对话界面（会话保留，可继续聊；退出请输入 /quit 或按 Ctrl+C）');
    },
    pickStyle: async () => {
      const cur = engine.getStyle();
      const items = buildDockChoiceItems(listStyles(), cur);
      const it = await ui.pick(items, `↑↓ 选择 · Enter 或数字确认 · Esc 取消 · 当前：${styleTag(cur)}`);
      if (!it) {
        ui.showInfo(`已取消，仍使用 ${styleTag(engine.getStyle())}`);
        return true;
      }
      ui.print(chalk.gray('  → /style ' + it.id));
      applyStyleChoice(it.id, engine, ui, config);
      return true;
    },
    pickThink: async () => {
      const cur = normalizeReasoningEffort(engine.getReasoningEffort ? engine.getReasoningEffort() : config.reasoningEffort);
      const levels = listReasoningLevels();
      const it = typeof ui.pickEffort === 'function'
        ? await ui.pickEffort(levels, cur)
        : await ui.pick(levels.map(l => ({
          type: 'choice',
          id: l.id,
          label: l.name + (l.id === cur ? '（当前）' : ''),
          desc: l.desc
        })), '思考强度 · ↑↓ 选择 · Enter 或数字确认 · Esc 取消 · 鼠标可点');
      if (!it) {
        ui.showInfo('已取消，仍使用: ' + cur);
        return;
      }
      applyReasoningChoice(it.id, engine, ui, config);
    },
    pickMode: async () => {
      const cur = normalizeMode(typeof engine.getMode === 'function' ? engine.getMode() : config.mode);
      const modes = listModes();
      const meta = { kind: 'mode', title: '运行模式', subtitle: 'Agent Mode', icon: '◈' };
      const it = typeof ui.pickEffort === 'function'
        ? await ui.pickEffort(modes, cur, meta)
        : await ui.pick(modes.map(m => ({
          type: 'choice',
          id: m.id,
          label: m.name + (m.id === cur ? '（当前）' : ''),
          desc: m.desc
        })), '运行模式 · ↑↓ 选择 · Enter 或数字确认 · Esc 取消 · 鼠标可点');
      if (!it) {
        ui.showInfo('已取消，仍使用: ' + cur);
        return;
      }
      applyModeChoice(it.id, engine, ui, config);
    },
    reloadMcp: async () => {
      if (typeof ui.setBusy === 'function') ui.setBusy(true, '重连 MCP');
      try {
        const r = await engine.reloadMcp();
        if (typeof ui.setBusy === 'function') ui.setBusy(false);
        ui.showInfo(`MCP 重新加载完成：${r.connected} 个服务已连接，共 ${r.tools} 个工具${r.failed ? '，' + r.failed + ' 个失败（/mcp 查看）' : ''}`);
      } catch (e) {
        if (typeof ui.setBusy === 'function') ui.setBusy(false);
        ui.showError('MCP 重新加载失败: ' + (e && e.message ? e.message : e));
      }
    },
    pickHistory: async (arg) => {
      const sessions = listSessions(30);
      if (!sessions.length) {
        ui.showInfo('还没有历史对话（发出第一条消息后会自动保存）');
        return;
      }
      let chosen = null;
      let backId = '';
      const key = String(arg || '').trim();
      if (key && /^(back|prev|return|返回)$/i.test(key)) {
        const top = sessionStack[sessionStack.length - 1];
        if (!top) { ui.showInfo('没有可返回的上一个会话'); return; }
        backId = top.id;
      } else if (key) {
        if (/^\d+$/.test(key) && sessions[Number(key) - 1]) chosen = sessions[Number(key) - 1];
        else chosen = sessions.find(s => s.id === key) || sessions.find(s => s.id.startsWith(key));
        if (!chosen) { ui.showError('找不到历史会话: ' + key); return; }
      } else {
        const items = [];
        if (sessionStack.length) {
          const top = sessionStack[sessionStack.length - 1];
          items.push({
            type: 'choice',
            id: '__back__',
            label: `↩ 回到会话：${top.title || '（未命名）'}`,
            desc: '返回切换前正在进行的会话（可来回切换）'
          });
        }
        for (const s of sessions) {
          const isCur = currentSession && currentSession.id === s.id;
          items.push({
            type: 'choice',
            id: s.id,
            label: `${formatTime(s.updatedAt)}  ${s.title}${isCur ? '（当前）' : ''}`,
            desc: `${s.turns} 轮 · ${s.model || '未知模型'}${s.preview ? ' · ' + s.preview : ''}`
          });
        }
        const it = await ui.pick(items, '历史对话 · ↑↓ 选择 · Enter 或数字打开并恢复 · Esc 取消 · 可点击');
        if (!it) { ui.showInfo('已取消'); return; }
        if (it.id === '__back__') backId = sessionStack[sessionStack.length - 1].id;
        else chosen = sessions.find(s => s.id === it.id);
      }
      let targetId = backId;
      if (backId) {
        while (sessionStack.length && sessionStack[sessionStack.length - 1].id === backId) sessionStack.pop();
      } else if (chosen) {
        targetId = chosen.id;
      }
      if (!targetId) return;
      if (currentSession && currentSession.id === targetId) {
        ui.showInfo('当前就在这个会话中');
        return;
      }
      const full = loadSession(targetId);
      if (!full) { ui.showError('读取历史会话失败: ' + targetId); return; }
      const label = (chosen && chosen.title) || full.title || '（未命名）';
      const turns = (chosen && chosen.turns) || (full.display || []).filter(d => d.role === 'user').length;
      // 先把当前会话存盘并入栈，之后可用 /history 顶部的「回到会话」切回来
      if (persistSession() && currentSession) {
        const curTitle = currentSession.title || '（未命名）';
        if (!sessionStack.length || sessionStack[sessionStack.length - 1].id !== currentSession.id) {
          sessionStack.push({ id: currentSession.id, title: curTitle });
          if (sessionStack.length > 20) sessionStack.shift();
        }
      }
      currentSession = {
        id: full.id, title: label, model: config.model, cwd: full.cwd || process.cwd(),
        createdAt: full.createdAt || Date.now(), updatedAt: Date.now(),
        messages: full.messages.slice(), display: full.display.slice()
      };
      ui.endStream();
      ui.print(chalk.magenta(`── ${backId ? '回到会话' : '历史对话'} ${full.id} · ${formatTime(full.updatedAt)} · ${turns} 轮 · ${full.model || '未知模型'} ──`));
      for (const d of full.display.slice(-60)) {
        const text = String(d && d.text != null ? d.text : '');
        if (!text) continue;
        if (d.role === 'user') ui.print(chalk.green('❯ ') + chalk.white(text));
        else if (d.role === 'tool') ui.print(chalk.gray(text));
        else ui.print(chalk.cyan(text));
      }
      ui.print(chalk.magenta('────────────────────────────────────────'));
      const ok = typeof engine.loadMessages === 'function' ? engine.loadMessages(full.messages) : false;
      if (ok) ui.showInfo(`已恢复会话「${label}」（${turns} 轮），可直接继续输入消息；/history 顶部可回到刚才的会话`);
      else ui.showInfo('该会话只有回放记录，没有可恢复的上下文');
    },
    resetSession: () => {
      persistSession();
      currentSession = null;
      sessionStack.length = 0;
    },
    pickModel: async () => {
      ui.setBusy(true, '获取模型列表');
      let probe = { models: [], error: null };
      try {
        probe = await fetchModelsForConfig(config);
      } catch (e) {
        probe = { models: [], error: e.message };
      }
      ui.setBusy(false);
      const models = probe.models || [];
      if (models.length === 0) {
        ui.showError('无法获取模型列表: ' + (probe.error || '未知'));
        ui.showInfo('当前模型: ' + config.model + '（可用 /model <名称> 手动切换）');
        return;
      }
      lastModelList = models;
      const items = models.map(m => ({
        type: 'choice',
        id: m,
        label: m + (m === config.model ? '（当前）' : ''),
        desc: ''
      }));
      const it = await ui.pick(items, '选择模型 · ↑↓ 选择 · Enter 或数字确认 · Esc 取消 · 鼠标可点');
      if (!it) {
        ui.showInfo('已取消，仍使用: ' + config.model);
        return;
      }
      engine.switchModel(it.id);
      config.model = it.id;
      ui.config.model = it.id;
      ui.showInfo('已切换到模型: ' + it.id);
    }
  };

  async function handleDockSubmit(rawText) {
    let userMessage = String(rawText || '').trim();
    if (!userMessage) return;

    // # 快捷记忆：写入项目长期记忆并刷新系统提示
    {
      const { parseHashMemory, appendMemory } = require('../src/memory');
      const memText = parseHashMemory(userMessage);
      if (memText) {
        try {
          appendMemory(memText, { scope: 'project', rootDir: process.cwd() });
          if (typeof engine.refreshMemory === 'function') engine.refreshMemory();
          ui.showInfo('已写入项目记忆：' + memText);
        } catch (e) { ui.showError('写入记忆失败: ' + (e && e.message ? e.message : e)); }
        ui.drawInputLine();
        return;
      }
    }

    // 输入框已经清空，正文区回显用户消息
    ui.print(chalk.green('❯ ') + chalk.white(userMessage));

    if (userMessage.startsWith('/')) {
      // 自定义斜杠命令（.apicode/commands/*.md）：展开模板后作为普通消息发送
      try {
        const { isCustomCommand, expandCommand } = require('../src/commands');
        const builtin = DOCK_SLASH_COMMANDS.map(c => c.cmd.slice(1));
        const custom = isCustomCommand(userMessage, process.cwd(), builtin);
        if (custom) {
          userMessage = expandCommand(custom, userMessage.slice(custom.command.length).trim()) || custom.body;
        } else {
          const follow = await handleFixedCommand(userMessage, engine, ui, config, null, skillUi);
          if (typeof follow === 'string' && follow) userMessage = follow;
          else { ui.drawInputLine(); return; }
        }
      } catch (e) {
        const follow = await handleFixedCommand(userMessage, engine, ui, config, null, skillUi);
        if (typeof follow === 'string' && follow) userMessage = follow;
        else { ui.drawInputLine(); return; }
      }
    }

    ui.setBusy(true, '思考中');
    const taskStartedAt = Date.now();
    let taskFailed = false;
    abortController = new AbortController();
    const myAbort = abortController;
    const sess = ensureSession();
    sess.display.push({ role: 'user', text: userMessage });
    if (!sess.title) sess.title = makeTitle(userMessage);
    let assistantText = '';
    let streamedAny = false;

    try {
      const res = await engine.sendMessage(userMessage, {
        signal: myAbort.signal,
        onText: (text) => { streamedAny = true; ui.stream(chalk.cyan(text)); },
        onReasoning: (text) => ui.streamReasoning(text),
        onNotice: (text) => ui.stream(chalk.yellow(text)),
        onToolStart: ({ id, name, args }) => ui.startTool({ id, name, args }),
        onToolResult: ({ id, name, result, diffs }) => ui.endTool({ id, name, result, diffs }),
        confirm: makeConfirm(confirmState),
        onComplete: (content, usage, sessionStats) => {
          if (!myAbort.signal.aborted) {
            assistantText = typeof content === 'string' ? content : String(content == null ? '' : content);
            ui.endStream();
            ui.print('');
            ui.updateStats(sessionStats);
          }
        }
      });
      if (typeof res.content === 'string' && !assistantText) assistantText = res.content;
      // 兜底：模型没有流式输出任何正文就直接返回了结果（如步数上限/空响应），也要显示出来
      if (!streamedAny && typeof res.content === 'string' && res.content.trim() && !myAbort.signal.aborted) {
        ui.endStream();
        ui.print(chalk.cyan(res.content));
      }
    } catch (error) {
      if (error.name !== 'AbortError' && error.code !== 'ABORT_ERR') {
        taskFailed = true;
        ui.endStream();
        ui.showError(error.message);
      }
    } finally {
      if (assistantText) currentSession && currentSession.display.push({ role: 'assistant', text: assistantText });
      persistSession();
      if (abortController === myAbort) abortController = null;
      confirmState.allowAll = false;
      ui.setBusy(false);
      const elapsedMs = Date.now() - taskStartedAt;
      if (myAbort.signal.aborted) {
        if (typeof ui.notifyDone === 'function') ui.notifyDone({ aborted: true });
      } else if (taskFailed) {
        if (typeof ui.notifyDone === 'function') ui.notifyDone({ ok: false, elapsedMs });
      } else {
        // 类似 Claude Code 的完成行：✻ 完成 · 用时 Xs
        const secs = elapsedMs / 1000;
        const dur = secs >= 60 ? `${Math.floor(secs / 60)}m ${(secs % 60).toFixed(0)}s` : `${secs.toFixed(1)}s`;
        ui.print(chalk.gray(`✻ 已完成 · 用时 ${dur}`));
        if (typeof ui.notifyDone === 'function') ui.notifyDone({ ok: true, elapsedMs });
      }
      ui.drawInputLine();
    }
  }

  // ── 初始化界面 ──
  ui.setUiStyle(config.style);
  ui.init();
  ui.sessionStats = engine.getSessionStats();
  ui.printStats();

  if (config.skills.length > 0) {
    ui.showInfo(`本机发现 ${config.skills.length} 个技能：输入 / 搜索（打字过滤、↑↓ 选择、PgUp/PgDn 翻页、回车加载进上下文；也可鼠标点击）`);
  }
  if (config.style !== DEFAULT_STYLE) {
    ui.showInfo(`当前风格：${styleTag(config.style)}（只改表达方式，代码能力与危险操作确认不变；/style code 切回）`);
  }
  if (config.mode !== 'default') {
    ui.showInfo(`当前运行模式：${config.mode}（${(MODES_META[config.mode] || {}).desc || ''}；/mod 可切换）`);
  }
  notifyStartupContext(engine, ui);
  bootMcpAsync(engine, ui);

  // 启动后异步检查更新，发现新版本自动后台下载安装（不阻塞界面）
  startAutoUpdate({
    currentVersion: require('../package.json').version,
    enabled: config.autoUpdate !== false,
    notify: (msg) => { try { ui.showInfo(msg); } catch (e) { /* ignore */ } }
  });
}

/**
 * 底部固定输入框 REPL（TTY 默认界面）的启动与主循环（从 bin/cli.js 拆出）。
 */
const chalk = require('chalk');
const REPLDockUI = require('../repl-dock-ui');
const { newSessionId, makeTitle, saveSession, loadSession, listSessions, formatTime } = require('../sessions');
const { listStyles, styleTag, DEFAULT_STYLE } = require('../styles');
const { normalizeReasoningEffort, listReasoningLevels } = require('../reasoning');
const { MODES, MODES_META, normalizeMode, listModes } = require('../modes');
const { startAutoUpdate } = require('../updater');
const { fetchModelsForConfig } = require('../api');
const { handleFixedCommand, DOCK_SLASH_COMMANDS, buildDockChoiceItems, reportDockSkillQueue } = require('./commands');
const { applyStyleChoice, applyReasoningChoice, applyModeChoice, notifyStartupContext, bootMcpAsync } = require('./actions');
const { setLastModelList } = require('./setup');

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
  try { customCommands = require('../commands').loadCustomCommands(process.cwd()).map(c => ({ cmd: c.command, desc: c.description })); } catch (e) { customCommands = []; }
  const ui = new REPLDockUI(config, {
    commands: DOCK_SLASH_COMMANDS.concat(customCommands),
    fileCompletions: (q) => require('../tui/file-completion').listFiles(process.cwd(), q),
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
      setLastModelList(models);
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
      const { parseHashMemory, appendMemory } = require('../memory');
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
        const { isCustomCommand, expandCommand } = require('../commands');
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

  // 启动后异步检查更新，发现新版本只提示用户手动更新（不静默下载/安装）
  startAutoUpdate({
    currentVersion: require('../../package.json').version,
    enabled: config.autoUpdate !== false,
    autoInstall: config.autoUpdateInstall === true,
    notify: (msg) => { try { ui.showInfo(msg); } catch (e) { /* ignore */ } }
  });
}
module.exports = { startDockREPL };

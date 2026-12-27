/**
 * 斜杠命令处理（从 bin/cli.js 拆出）：
 *   - handleFixedCommand  底部固定输入框 / 全屏 REPL 的命令
 *   - handleScrollCommand 旧滚动模式（保留兼容）
 *   - handleCommand       旧全屏模式（保留兼容）
 *   - DOCK_SLASH_COMMANDS 候选面板命令表
 */
const chalk = require('chalk');
const termkit = require('terminal-kit');
const term = termkit.terminal;
const { discoverSkills, findSkill } = require('../skills');
const { listStyles, isValidStyle, styleTag, DEFAULT_STYLE } = require('../styles');
const { REASONING_LEVELS, normalizeReasoningEffort, listReasoningLevels } = require('../reasoning');
const { MODES, normalizeMode, listModes, isValidMode } = require('../modes');
const { listSessions, formatTime } = require('../sessions');
const { getStats } = require('../tracker');
const { loadHookConfig } = require('../hooks');
const { applyStyleChoice, applyModeChoice, applyReasoningChoice } = require('./actions');
const { pickModelInteractive, getLastModelList } = require('./setup');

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
      ui.print(chalk.gray('  /map [查询] · /progress · /queue [run|clear] · /steer 追加要求'));
      ui.print(chalk.gray('  /resolve 序号 done|retry  - 核实操作是否生效，序号见 /progress'));
      ui.print(chalk.gray('  /help   - 显示帮助'));
      ui.print(chalk.gray('  /update - 检查版本、立即更新或选择仅提醒和自动更新'));
      ui.print(chalk.gray('  /whats-new [版本号] - 查看最近更新或指定版本的说明'));
      ui.print(chalk.gray('  /clear  - 清空会话'));
      ui.print(chalk.gray('  /model  - 查看/切换模型'));
      ui.print(chalk.gray('  /think  - 调整思考强度（off / low / medium / high / xhigh / ultra / persistent；直接回车弹选择面板）'));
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
      ui.print(chalk.gray('  /history - 查看会话和任务状态，选择继续执行、仅恢复会话或查看进度。/history back 返回上一个会话'));
      ui.print(chalk.gray('  /attach - 从剪贴板挂入文件（资源管理器 Ctrl+C 复制文件后执行，等同拖拽；也可直接在输入框按 Ctrl+V）'));
      ui.print(chalk.gray('  /paste  - 从剪贴板粘贴文件 / 文本 / 截图（图片会保存为临时 PNG 并提示用 read_image 查看）'));
      ui.print(chalk.gray('  /todo   - 查看当前任务清单（模型用 todo_write 维护）'));
      ui.print(chalk.gray('  /fork   - 分叉当前会话（复制全部上下文到新分支，后续对话互不影响）'));
      ui.print(chalk.gray('  /retry  - 重跑上一条用户消息；/edit <新内容> 编辑上一条消息后重跑'));
      ui.print(chalk.gray('  /memory - 查看长期记忆（/memory reload 重新读取；/memory add <内容> 写入项目记忆）'));
      ui.print(chalk.gray('  /trace  - 查看最近一次运行的耗时 trace（模型与工具调用）'));
      ui.print(chalk.gray('  /log    - 查看/设置日志级别（silent/error/warn/info/debug）'));
      ui.print(chalk.gray('  /cost   - 费用统计（按模型 / 工具拆分；/cost 查看，config.budgetUSD 可设预算）'));
      ui.print(chalk.gray('  /doctor - 透明诊断：模型是否被换 / 思考量有没有掉 / 缓存命中 / 首轮固定 token 开销 / 沙箱·MCP·浏览器就绪（/doctor ping 附带一次探活测延迟）'));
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
        return skillUi.pickHistory(parts.slice(1).join(' ').trim());
      }
      {
        const list = listSessions(20);
        if (!list.length) { ui.showInfo('还没有历史对话（发出第一条消息后自动保存）'); break; }
        ui.print(chalk.cyan('\n历史对话:'));
        list.forEach((s, i) => {
          ui.print(chalk.white(`  ${i + 1}. [${s.status}] [${formatTime(s.updatedAt)}] ${s.title}`) + chalk.gray(`  (${s.turns} 轮 · ${s.model || '未知模型'} · ${s.id})`));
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
        if (/^\d+$/.test(arg) && getLastModelList()[Number(arg) - 1]) {
          target = getLastModelList()[Number(arg) - 1];
        }
        engine.switchModel(target);
        config.model = target;
        ui.config.model = target;
        ui.showInfo('已切换到模型: ' + target);
      }
      break;
    }

    case '/update':
      if (typeof skillUi.pickUpdate === 'function') await skillUi.pickUpdate();
      else ui.showInfo('请在系统终端执行 apicode update，或用 apicode autoupdate on|off|status 管理自动安装');
      break;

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

    case '/map': {
      const root = engine.agent?.rootDir || process.cwd();
      const map = require('../repo-map').buildRepoMap(root);
      ui.print('项目地图 · ' + map.files.length + ' 个文件 · ' + map.edges.length + ' 条内部依赖');
      ui.print(require('../architecture').describe(map, parts.slice(1).join(' ')));
      break;
    }
    case '/resolve': {
      const [, number, decision] = command.trim().split(/\s+/);
      try { ui.showInfo(require('../task-reliability').reconcile(engine.agent?.taskState, number, decision)); }
      catch (e) { ui.showError(e.message); }
      break;
    }
    case '/progress': {
      ui.print(require('../task-progress').describe(engine.agent?.taskState));
      break;
    }
    case '/context': {
      if (!engine.agent) ui.showInfo('请先选择模型');
      else ui.print(require('../context-report').formatContext(engine.agent, engine.config?.compactThreshold));
      break;
    }

    case '/doctor': {
      // 透明诊断：模型是否被换 / 思考量有没有掉 / 缓存命中 / 首轮固定开销 / 沙箱·MCP·浏览器就绪
      //   /doctor        查看最近 50 轮快照与就绪状态
      //   /doctor ping   额外发一次极短探活请求，测端到端延迟并核对响应返回的实际模型
      const doctor = require('../doctor');
      const ag = engine.agent || null;
      const report = doctor.collectReport({ agent: ag, engine, savedConfig: config && typeof config === 'object' ? config : undefined });
      ui.print(doctor.formatReport(report, { color: true }));
      const sub = (parts[1] || '').toLowerCase();
      if (sub === 'ping') {
        ui.showInfo('正在探活（一次极短请求）…');
        const res = await doctor.pingProbe({ agent: ag, timeoutMs: 30000 });
        ui.print(doctor.formatPing(res, { color: true }));
      } else {
        ui.showInfo('提示：/doctor ping 可发一次极短探活请求测延迟并核对实际返回的模型');
      }
      break;
    }

    case '/cost': {
      const ag = engine.agent;
      const summary = ag && ag.cost && typeof ag.cost.summary === 'function' ? ag.cost.summary() : null;
      if (!summary) { ui.showInfo('当前没有费用统计'); break; }
      let trace = null;
      try { trace = typeof engine.getTrace === 'function' ? engine.getTrace() : null; } catch (e) { trace = null; }
      const { formatCostReport } = require('../cost');
      ui.print(chalk.cyan('\n费用统计:'));
      ui.print(formatCostReport(summary, { trace }));
      break;
    }

    case '/agents': {
      const { availableRoles } = require('../subagents');
      const defs = availableRoles(process.cwd());
      ui.print(chalk.cyan('\n子 Agent 类型（.apicode/agents/*.md）:'));
      if (!defs.length) ui.print(chalk.gray('  （无）在 .apicode/agents/<名称>.md 定义，模型可用 task 工具指定 subagent_type'));
      for (const d of defs) ui.print(chalk.white('  ' + d.name + ' — ' + d.description) + chalk.gray((d.scope === 'builtin' ? ' · 内置' : ' · 自定义') + (d.tools ? ' · tools=' + d.tools.join(',') : '')));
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
        ui.print(chalk.gray(`  在 ${require('../paths').displayDir()}/mcp.json（或 config.json 的 mcpServers 字段）配置，例如：`));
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
      const wn = require('../whats-new');
      ui.print(chalk.cyan('\n' + wn.formatPlain(require('../../package.json').version, parts.slice(1).join(' '))));
      break;
    }

    case '/vim': {
      const on = typeof ui.toggleVim === 'function' ? ui.toggleVim() : false;
      ui.showInfo(on ? 'vim 模式已开启：Esc 进入 normal，i/a/A/I/o/O 回到插入；Ctrl+J 换行' : 'vim 模式已关闭');
      break;
    }

    case '/todo': {
      const { formatTodos } = require('../tools-extra');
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
      const { loadMemories, memoryPaths, appendMemory } = require('../memory');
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
      const { LEVELS, logDir } = require('../logger');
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
      const hub = require('../hub');
      const res = await hub.runHubFullscreen(ui, { config, rootDir: process.cwd(), engine, indexUrl: config.marketplaceIndex });
      if (res && res.created) {
        const pc = require('../plugin-create');
        const c = res.created;
        ui.showInfo(`✅ 已创建${c.type === 'skill' ? '技能' : '插件'}骨架：${c.dir}（${c.files.join('、')}）— 回到聊天区继续制作`);
        return pc.agentPromptFor(c, '');
      }
      break;
    }

    case '/create':
    case '/creat': {
      const pc = require('../plugin-create');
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
      const hub = require('../hub');
      const mk = require('../marketplace');
      const pc = require('../plugin-create');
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
            { type: 'choice', id: 'global', label: '仅自己使用 · 安装到全局', desc: `装入 ${require('../paths').displayDir()}/，所有项目可用` }
          ];
          const picked = await ui.pick(items, `${insp.type === 'skill' ? '技能' : '插件'} ${insp.name}@${insp.version} · 选择发布到市场还是自己使用`);
          if (!picked) break;
          action = picked.id;
        } else action = 'market';
      }
      if (action === 'market') {
        ui.showInfo('正在提交到 GitHub marketplace/ …');
        const r = await hub.hubPublish(abs, { config, token: require('../hub').resolveToken({}) || undefined });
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
      const mk = require('../marketplace');
      const hub = require('../hub');
      const sub = (parts[1] || '').toLowerCase();
      const arg = parts.slice(2).join(' ').trim();
      const rootDir = process.cwd();
      if (!sub) {
        await hub.runPluginForUI(ui, { config, rootDir, engine, indexUrl: config.marketplaceIndex });
        break;
      }
      if (sub === 'verify' || sub === 'upgrade') {
        if (!arg) { ui.showError('用法：/plugin '+sub+' <名称>'); break; }
        const options={type:'plugin',rootDir,config};
        const result=sub==='verify' ? mk.verifyInstalled(arg,options) : await mk.upgradeInstalled(arg,options);
        if (!result.ok) { ui.showError(result.error); break; }
        if (sub==='upgrade') hub.reloadEnginePlugins(engine);
        ui.showInfo(arg+'@'+result.version+' · '+(sub==='verify'?'文件校验通过':'已升级并重新加载'));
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
          r = !hubRes.ok && hubRes.error?.startsWith('市场里没有') ? await mk.installPlugin(arg, { rootDir }) : hubRes;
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
      try { await require('../hooks').fireHooks(config.hooksConfig || loadHookConfig(config, process.cwd()), 'SessionEnd', { cwd: process.cwd() }, { cwd: process.cwd() }); } catch (e) { /* ignore */ }
      ui.cleanup();
      term.clear();
      term.cyan('\n再见！👋\n\n');
      process.exit(0);
      break;

    default: {
      // 插件导出的斜杠命令：commands: [{ name:'/hello' | 'hello', description, run(args, ctx) }]
      let handled = false;
      try {
        const plugins = require('../marketplace').loadPlugins(process.cwd());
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
  { cmd: '/map', desc: '项目结构、依赖、接口与测试，如 /map login' },
  { cmd: '/resolve', desc: '核实中断的外部操作 · 序号 done 或 retry' },
  { cmd: '/progress', desc: '查看当前计划、动态调整与待验证项' },
  { cmd: '/queue', desc: '查看消息队列，run 继续或 clear 清空' },
  { cmd: '/steer', desc: '运行中追加当前任务的要求' },
  { cmd: '/help', desc: '显示帮助' },
  { cmd: '/clear', desc: '清空会话' },
  { cmd: '/model', desc: '查看/切换模型' },
  { cmd: '/update', desc: '检查版本、立即更新、仅提醒或自动更新' },
  { cmd: '/think', desc: '调整思考强度（off/low/medium/high/xhigh/ultra/persistent）' },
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
  { cmd: '/history', desc: '历史会话、任务进度与继续执行' },
  { cmd: '/todo', desc: '查看当前任务清单（todo_write）' },
  { cmd: '/vim', desc: '切换 vim 模式（Esc 进入 normal，i/a/A/I/o/O 返回插入）' },
  { cmd: '/whats-new', desc: '查看最近更新或指定版本的说明' },
  { cmd: '/fork', desc: '分叉当前会话（复制上下文，后续互不影响）' },
  { cmd: '/retry', desc: '重跑上一条用户消息' },
  { cmd: '/edit', desc: '编辑上一条用户消息并重跑（/edit <新内容>）' },
  { cmd: '/memory', desc: '查看长期记忆（/memory reload | /memory add <内容>）' },
  { cmd: '/trace', desc: '查看最近一次运行的耗时 trace' },
  { cmd: '/log', desc: '日志级别（/log silent|error|warn|info|debug）' },
  { cmd: '/cost', desc: '费用统计（按模型 / 工具拆分）' },
  { cmd: '/context', desc: '查看上下文、工具定义与项目规范的 Token 占用' },
  { cmd: '/doctor', desc: '透明诊断：模型是否被换 / 思考量 / 缓存 / 首轮开销 / 就绪检查' },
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
module.exports = {
  handleFixedCommand, handleScrollCommand, handleCommand, updateTotalStats, cleanup,
  DOCK_SLASH_COMMANDS, buildDockChoiceItems, reportDockSkillQueue
};

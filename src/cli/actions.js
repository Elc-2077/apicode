/**
 * 会话内动作：/style、/mod、/think 的生效与持久化，以及启动时的 AGENTS.md / MCP 提示。
 */
const { loadConfig, saveConfig } = require('../config');
const { listStyles, isValidStyle, styleTag } = require('../styles');
const { REASONING_LEVELS, REASONING_META, normalizeReasoningEffort } = require('../reasoning');
const { MODES, MODES_META, normalizeMode } = require('../modes');
const { loadMcpServers } = require('../mcp');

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
module.exports = { applyStyleChoice, notifyStartupContext, bootMcpAsync, applyModeChoice, applyReasoningChoice };

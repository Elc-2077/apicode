// @ts-check
/**
 * 工具配置档（tool profile）：默认只把核心工具暴露给模型，减少提示词体积、加快启动并避免稀释注意力。
 *
 * 核心 9 个工具（读 / 写 / 改 / 搜 / 终端 / 子任务）：
 *   read_file, list_dir, glob, grep, write_file, edit_file, run_shell, task, todo_write
 *
 * 其余工具按需启用：
 *   - config.json: { "toolProfile": "full" }  或  { "enabledTools": ["browser", "git", "web_search"] }
 *   - 环境变量: APICODE_TOOL_PROFILE=full  /  APICODE_ENABLED_TOOLS=browser,git
 *   - enabledTools 里可以写分组名（见 TOOL_GROUPS）或具体工具名；
 *   - MCP 工具、自定义插件工具不受此限制（按需加载的插件始终可见）。
 */

/** @typedef {'core' | 'full'} ToolProfile */

const CORE_TOOLS = Object.freeze([
  'read_file',
  'list_dir',
  'glob',
  'grep',
  'write_file',
  'edit_file',
  'run_shell',
  'task',
  'todo_write'
]);

const TOOL_GROUPS = Object.freeze({
  core: CORE_TOOLS,
  batch: ['batch_edit', 'apply_patch', 'ast_edit', 'create_dir', 'notebook_edit'],
  quality: ['run_build', 'run_tests', 'diagnostics', 'code_review', 'visual_check', 'visual_approve'],
  git: ['git_status', 'git_diff', 'git_log', 'git_blame', 'git_commit'],
  web: ['web_search', 'web_fetch'],
  media: ['read_image', 'video_frames', 'transcribe_audio'],
  code: ['search_symbols', 'repo_map', 'search_code', 'vector_index', 'file_outline', 'find_definition', 'find_references', 'call_graph', 'notebook_execute'],
  subagents: ['parallel_tasks', 'task_status', 'task_cancel', 'orchestrate'],
  browser: ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot', 'browser_eval', 'browser_close', 'browser_click_text', 'browser_tabs', 'browser_network', 'browser_scroll'],
  computer: ['computer_screenshot', 'computer_click', 'computer_type', 'computer_key'],
  memory: ['remember', 'memory_search', 'load_skill']
});

/**
 * 归一化配置档名称。
 * @param {unknown} v
 * @returns {ToolProfile}
 */
function normalizeToolProfile(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'full' || s === 'all' || s === '1' || s === 'true') return 'full';
  return 'core';
}

/**
 * 解析启用工具列表（分组名展开为工具名；未知项原样保留，允许直接写工具名）。
 * @param {unknown} list
 * @returns {string[]}
 */
function expandEnabledTools(list) {
  const out = new Set();
  const items = Array.isArray(list) ? list : (typeof list === 'string' ? list.split(/[\s,]+/) : []);
  for (const raw of items) {
    const name = String(raw == null ? '' : raw).trim();
    if (!name) continue;
    const group = TOOL_GROUPS[name.toLowerCase()];
    if (group) group.forEach(t => out.add(t));
    else out.add(name);
  }
  return Array.from(out);
}

/**
 * 计算当前配置下允许暴露给模型的工具集合。
 * 返回 null 表示不限制（full 档，或用户显式给了 allowedTools 白名单）。
 * @param {{ toolProfile?: unknown, enabledTools?: unknown, allowedTools?: unknown, env?: Record<string, string | undefined> }} opts
 * @returns {Set<string> | null}
 */
function resolveToolProfile(opts = {}) {
  const env = opts.env || process.env;
  if (Array.isArray(opts.allowedTools) && opts.allowedTools.length) return null;
  const rawProfile = opts.toolProfile != null && opts.toolProfile !== '' ? opts.toolProfile : env.APICODE_TOOL_PROFILE;
  if (normalizeToolProfile(rawProfile) === 'full') return null;
  const extra = opts.enabledTools != null && opts.enabledTools !== '' ? opts.enabledTools : env.APICODE_ENABLED_TOOLS;
  const allowed = new Set(CORE_TOOLS);
  for (const t of expandEnabledTools(extra)) allowed.add(t);
  return allowed;
}

module.exports = { CORE_TOOLS, TOOL_GROUPS, normalizeToolProfile, expandEnabledTools, resolveToolProfile };

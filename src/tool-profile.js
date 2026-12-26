// @ts-check
/**
 * 工具配置档（tool profile）：控制向模型暴露哪些内置工具，减少首轮提示词体积、加快启动并避免稀释注意力。
 *
 * 三档（默认 lazy）：
 *   - lazy（默认）：首轮只暴露 Core-9 + 一个极轻量的 search_tools 工具。
 *       模型需要 Git / 浏览器 / 向量索引 / 质量检查等扩展工具时，先调用 search_tools 按关键词或分组解锁，
 *       解锁的工具追加在工具列表末尾（不打断 Prompt Cache）并进入会话级动态集合，本会话内持续可用。
 *   - core：只暴露 Core-9（不开 search_tools，严格最小提示词）。
 *   - full：一次性暴露全部内置工具（旧行为）。
 *
 * 核心 9 个工具（读 / 写 / 改 / 搜 / 终端 / 子任务）：
 *   read_file, list_dir, glob, grep, write_file, edit_file, run_shell, task, todo_write
 *
 * 配置方式：
 *   - config.json: { "toolProfile": "lazy" | "core" | "full" }  或  { "enabledTools": ["browser", "git", "web_search"] }
 *   - 环境变量: APICODE_TOOL_PROFILE=lazy|core|full  /  APICODE_ENABLED_TOOLS=browser,git
 *   - enabledTools 里可以写分组名（见 TOOL_GROUPS）或具体工具名（直接进入基础工具集，无需 search_tools）；
 *   - MCP 工具、自定义插件工具不受此限制（按需加载的插件始终可见）。
 *   - allowedTools（子 Agent / 白名单）是权威白名单，不叠加档位限制。
 */

/** @typedef {'core' | 'lazy' | 'full'} ToolProfile */

const SEARCH_TOOLS_TOOL = 'search_tools';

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

/** lazy 档首轮暴露的工具：Core-9 + search_tools */
const LAZY_TOOLS = Object.freeze(CORE_TOOLS.concat([SEARCH_TOOLS_TOOL]));

const TOOL_GROUPS = Object.freeze({
  core: CORE_TOOLS,
  batch: ['batch_edit', 'apply_patch', 'ast_edit', 'create_dir', 'notebook_edit'],
  quality: ['run_build', 'run_tests', 'diagnostics', 'code_review', 'visual_check', 'visual_approve'],
  git: ['git_status', 'git_diff', 'git_log', 'git_blame', 'git_commit'],
  web: ['web_search', 'web_fetch'],
  media: ['read_image', 'video_frames', 'transcribe_audio'],
  code: ['search_symbols', 'repo_map', 'search_code', 'vector_index', 'file_outline', 'find_definition', 'find_references', 'call_graph', 'notebook_execute'],
  subagents: ['ask_user', 'parallel_tasks', 'task_status', 'task_cancel', 'worktree', 'run_workflow', 'orchestrate'],
  browser: ['browser_flow', 'browser_review', 'browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot', 'browser_eval', 'browser_close', 'browser_click_text', 'browser_tabs', 'browser_network', 'browser_scroll'],
  computer: ['computer_screenshot', 'computer_click', 'computer_type', 'computer_key'],
  memory: ['remember', 'memory_search', 'load_skill']
});

/** 不属于 core 的可解锁分组名（供 search_tools 目录 / 提示词使用） */
const EXTENSION_GROUPS = Object.freeze(Object.keys(TOOL_GROUPS).filter(g => g !== 'core'));

/**
 * 归一化配置档名称：'full' → full；'core' → core；其余（含空 / 未设置 / 未知值）→ lazy（默认档）。
 * @param {unknown} v
 * @returns {ToolProfile}
 */
function normalizeToolProfile(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'full' || s === 'all' || s === '1' || s === 'true') return 'full';
  if (s === 'core' || s === 'strict' || s === 'minimal' || s === '0' || s === 'false') return 'core';
  return 'lazy';
}

/**
 * 解析当前生效的档位名（不考虑 allowedTools 白名单；白名单优先级见 resolveToolProfile）。
 * @param {{ toolProfile?: unknown, env?: Record<string, string | undefined> }} [opts]
 * @returns {ToolProfile}
 */
function resolveProfileName(opts = {}) {
  const env = opts.env || process.env;
  const raw = opts.toolProfile != null && opts.toolProfile !== '' ? opts.toolProfile : env.APICODE_TOOL_PROFILE;
  return normalizeToolProfile(raw);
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
 * 计算当前配置下允许暴露给模型的基础工具集合。
 * 返回 null 表示不限制（full 档，或用户显式给了 allowedTools 白名单）。
 * 注意：lazy 档下集合之外的工具仍可通过 search_tools 在会话内动态解锁（见 Agent._toolAllowed）。
 * @param {{ toolProfile?: unknown, enabledTools?: unknown, allowedTools?: unknown, env?: Record<string, string | undefined> }} opts
 * @returns {Set<string> | null}
 */
function resolveToolProfile(opts = {}) {
  const env = opts.env || process.env;
  if (Array.isArray(opts.allowedTools) && opts.allowedTools.length) return null;
  const profile = resolveProfileName(opts);
  if (profile === 'full') return null;
  const extra = opts.enabledTools != null && opts.enabledTools !== '' ? opts.enabledTools : env.APICODE_ENABLED_TOOLS;
  const allowed = new Set(profile === 'core' ? CORE_TOOLS : LAZY_TOOLS);
  for (const t of expandEnabledTools(extra)) allowed.add(t);
  return allowed;
}

module.exports = {
  CORE_TOOLS,
  LAZY_TOOLS,
  SEARCH_TOOLS_TOOL,
  TOOL_GROUPS,
  EXTENSION_GROUPS,
  normalizeToolProfile,
  resolveProfileName,
  expandEnabledTools,
  resolveToolProfile
};

/**
 * Agent 提示词与通用小工具（从 agent.js 拆出，保持原有行为不变）。
 * 包含：系统提示词组装、Anthropic 提示缓存、权限模式归一化、工具格式转换、并发控制与确认串行化。
 */

const { TOOL_SCHEMAS } = require('./agent-tools');
const { EXTENSION_GROUPS, SEARCH_TOOLS_TOOL } = require('./tool-profile');
const { buildSkillIndex } = require('./skills');
const { buildStylePrompt } = require('./styles');
const { normalizeMode } = require('./modes');
const { buildAgentsPrompt } = require('./agents-md');
const { buildMemoryPrompt } = require('./memory');
const { buildFamilyPrompt } = require('./model-family');

/** 权限模式归一化：default / acceptEdits（自动批准编辑类工具） / plan / bypassPermissions（全部自动批准） */
function normalizePermissionMode(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[_-]/g, '');
  if (s === 'acceptedits' || s === 'accept') return 'acceptEdits';
  if (s === 'bypasspermissions' || s === 'bypass' || s === 'yolo') return 'bypassPermissions';
  if (s === 'plan' || s === 'planmode') return 'plan';
  return 'default';
}

// 单轮工具循环的默认步数上限（可用 config.maxSteps 或环境变量 APICODE_MAX_STEPS 覆盖）
const DEFAULT_MAX_STEPS = 100;

/** Anthropic 提示缓存：system / 最后一个工具 / 最后一条消息打上 cache_control（ephemeral） */
function applyAnthropicCache(system, tools, messages) {
  const sys = Array.isArray(system) ? system : [{ type: 'text', text: String(system || ''), cache_control: { type: 'ephemeral' } }];
  const t = Array.isArray(tools) ? tools.slice() : [];
  if (t.length) t[t.length - 1] = Object.assign({}, t[t.length - 1], { cache_control: { type: 'ephemeral' } });
  const msgs = Array.isArray(messages) ? messages.slice() : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.role === 'system') continue;
    if (typeof m.content === 'string') {
      if (m.content.trim()) msgs[i] = Object.assign({}, m, { content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] });
      break;
    }
    if (Array.isArray(m.content) && m.content.length) {
      const arr = m.content.slice();
      // 从后往前找最后一个可缓存块（thinking / redacted_thinking 块不能带 cache_control）
      for (let j = arr.length - 1; j >= 0; j--) {
        const blk = arr[j];
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'thinking' || blk.type === 'redacted_thinking') continue;
        arr[j] = Object.assign({}, blk, { cache_control: { type: 'ephemeral' } });
        msgs[i] = Object.assign({}, m, { content: arr });
        break;
      }
      break;
    }
  }
  return { system: sys, tools: t, messages: msgs };
}

function buildModePrompt(mode) {
  if (mode === 'auto') {
    return `\n\n【运行模式：auto（自动模式）】\n当前为自动模式：所有工具调用（包括写文件、编辑、执行命令、编译、测试）都会自动批准，不会弹出确认框。请仍然保持谨慎：不要执行不可逆的破坏性操作（大范围删除、强制推送、格式化等），每一步先想清楚再调用工具，完成后照常运行构建与测试。`;
  }
  if (mode === 'plan') {
    return `\n\n【运行模式：plan（计划模式）】\n当前为计划模式：你只能使用只读工具（read_file / list_dir / glob / grep / read_image / load_skill）调研代码，所有写入、编辑、建目录、执行命令、编译、测试工具都会被系统拒绝。请充分调研后输出一份结构化的实施计划（目标、涉及文件与具体改动点、风险、验证步骤），不要尝试调用危险工具；等用户确认并切换模式后再执行。`;
  }
  return '';
}

// 拼接顺序固定：base → AGENTS.md 规范 → 运行模式 → 技能索引 → 风格段落（风格放最后，近因效应最强，且默认风格为空串）
function buildSystemPrompt(modelName, skills, styleId, opts = {}) {
  const mode = normalizeMode(opts && opts.mode);
  const agentsMd = opts && opts.agentsMd;
  // opts.tools：当前实际暴露给模型的工具名（数组或 Set）。不传时视为全部可用（兼容旧调用方）。
  // 提示词只提及实际启用的工具，避免默认 core 档下模型幻觉调用未暴露的 batch_edit / run_build / git_* 等。
  const enabled = opts && opts.tools ? new Set(opts.tools) : null;
  const has = (name) => !enabled || enabled.has(name);
  const hasAny = (...names) => names.some(has);
  const list = (...names) => names.filter(has).join(' / ');

  const caps = [];
  if (hasAny('read_file', 'list_dir', 'glob', 'grep')) {
    caps.push(hasAny('write_file', 'edit_file', 'batch_edit', 'apply_patch', 'ast_edit', 'create_dir') ? '读写文件、搜索代码' : '读取文件、搜索代码');
  }
  if (has('run_shell')) caps.push('执行终端命令');
  const capText = caps.length ? `你可以${caps.join('、')}来完成用户的编程任务。` : '请使用当前可用的工具来完成用户的编程任务。';

  const guide = [];
  guide.push(`你是一个专业的编码助手，当前使用的模型是 ${modelName}。${capText}`);
  guide.push('准则：');
  const readTools = list('read_file', 'list_dir', 'glob', 'grep');
  if (readTools) guide.push(`- 动手前先用 ${readTools} 了解现状，不要凭空猜测文件内容。`);
  const editParts = [];
  if (has('edit_file')) editParts.push('修改已有文件优先用 edit_file（精确替换）');
  if (has('write_file')) editParts.push('新建文件用 write_file');
  if (has('batch_edit')) editParts.push('多处或跨文件修改优先用 batch_edit（一次校验、原子落盘、只确认一次）');
  if (editParts.length) guide.push(`- ${editParts.join('；')}。`);
  guide.push('- 每一步只做必要的操作，危险操作会由用户确认，被拒绝时换方案或询问。');
  const taskParts = [];
  if (has('todo_write')) taskParts.push('多步骤任务用 todo_write 按用户需求逐项跟踪，验证后才标记完成');
  if (has('task')) taskParts.push('独立子任务可用 task 同模型协作，验收合并后再复测');
  if (taskParts.length) guide.push(`- ${taskParts.join('；')}。`);
  const extraParts = [];
  if (has('remember')) extraParts.push('长期有效的用户偏好、约定或结论用 remember 保存');
  const webTools = list('web_search', 'web_fetch');
  if (webTools) extraParts.push(`查资料用 ${webTools}`);
  const gitTools = list('git_status', 'git_diff', 'git_log', 'git_blame', 'git_commit');
  if (gitTools) extraParts.push(`Git 操作用 ${gitTools}`);
  if (has('ast_edit')) extraParts.push('JS/TS 结构化改动可用 ast_edit（先 list 查看符号）');
  if (extraParts.length) guide.push(`- ${extraParts.join('；')}。`);
  guide.push('- 完成后用简洁中文说明你做了什么。');
  guide.push(`- 当用户询问你是什么模型时，直接回答：我是 ${modelName}。`);
  guide.push('');
  guide.push('代码规范与工作流程（必须遵守）：');
  guide.push('- 项目根目录及上级目录存在 AGENTS.md（或 AGENT.md）时，其规范条文会自动加载到本提示词下方，必须逐条遵守其中的代码风格、目录结构、提交与测试要求。');
  guide.push('- 最小改动原则：只改与需求直接相关的代码，不顺手重构无关文件、不重命名无关符号、不批量格式化未改动的代码；新增依赖前先确认项目里已有可复用的实现。');
  guide.push('- 备份与回滚：每次写入 / 编辑 / 批量编辑前，系统都会自动备份原始未改动版本（用户可用 /rollback 回滚）。不要未经 read_file 就覆盖已有文件，不要删除或改动备份目录。');
  const lintTools = list('run_build', 'diagnostics');
  guide.push(`- 编辑后系统会自动运行项目已配置的 lint / format 检查（eslint / prettier / ruff / flake8 / black / gofmt），返回的问题必须修复${lintTools ? `；需要时也可手动调用 ${lintTools} 复查` : ''}。`);
  guide.push('- 完成后自检：逐项检查未使用的 import / 变量、调试输出（console.log / debugger / print）、遗留 TODO / FIXME、残留冲突标记、临时文件与硬编码密钥，发现问题先修复再汇报。');
  if (has('code_review')) guide.push('- 代码评审：改动较大、涉及公共模块或核心逻辑时，在最终汇报前调用 code_review 工具做一次只读评审，并根据评审意见修复真实问题。');
  if (has('run_build') && has('run_tests')) {
    guide.push('- 完成任何需求后：先运行 run_build 编译 / 类型检查，再运行 run_tests 跑相关测试；涉及公共模块、核心逻辑或用户要求时用 run_tests（full=true）跑全量测试。构建或测试失败必须修复并重跑，直到通过再汇报；run_tests 失败时会给出【失败摘要】，先据此定位再修复。');
  } else if (has('run_tests')) {
    guide.push('- 完成任何需求后：运行 run_tests 跑相关测试；涉及公共模块、核心逻辑或用户要求时用 run_tests（full=true）跑全量测试。测试失败必须修复并重跑，直到通过再汇报；run_tests 失败时会给出【失败摘要】，先据此定位再修复。');
  } else if (has('run_build')) {
    guide.push('- 完成任何需求后：运行 run_build 编译 / 类型检查，失败必须修复并重跑，直到通过再汇报。');
  } else {
    guide.push('- 完成任何需求后：自行验证改动（运行相关命令或检查），确认无误再汇报。');
  }
  guide.push('- 汇报时列出改动的文件、备份与回滚方式（/rollback）、构建与测试结果。');
  // lazy 工具档：只在初始化时附一行静态的扩展分组目录（不随解锁动态改写，保住 Prompt Cache 前缀）。
  // 目录里只写分组名、不写具体工具名，避免模型幻觉调用尚未解锁的工具。
  if (opts && opts.lazyTools && has(SEARCH_TOOLS_TOOL)) {
    guide.push(`- 扩展工具默认未加载（分组：${EXTENSION_GROUPS.join(' / ')}）：需要向用户提问（ask_user）、Git、联网、浏览器、质量检查、代码索引等扩展能力时，先调用 ${SEARCH_TOOLS_TOOL}（query 关键词 / groups 分组名 / list 查看目录）按需解锁；解锁后的工具会追加到工具列表末尾并在本会话内保持可用，不要直接调用尚未解锁的工具。`);
  }
  const base = guide.join('\n');
  const memory = opts && opts.memory;
  // 模型家族差异化调优（Claude / GPT / DeepSeek）：按模型名选择固定段落，放在风格段落之前（风格近因效应最强）
  const familyPrompt = buildFamilyPrompt(modelName, opts && opts.type, { enabled: !(opts && opts.familyTuning === false) });
  return base + buildAgentsPrompt(agentsMd) + buildModePrompt(mode) + buildSkillIndex(skills) + (memory ? buildMemoryPrompt(memory) : '') + familyPrompt + buildStylePrompt(styleId);
}

function normalizeBaseUrl(baseUrl, type) {
  let b = (baseUrl || '').trim();
  if (!b) return undefined;
  if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
  b = b.replace(/\/+$/, '');
  if (type === 'anthropic') return b.replace(/\/v1$/i, '') || undefined;
  return /\/v1$/i.test(b) ? b : b + '/v1';
}

/** 单个内置工具 schema → OpenAI function 工具；Anthropic 用 toAnthropicTool */
function toOpenAITool(t) {
  return { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } };
}
/** 单个内置工具 schema → Anthropic tool（input_schema） */
function toAnthropicTool(t) {
  return { name: t.name, description: t.description, input_schema: t.parameters || { type: 'object', properties: {} } };
}
function toOpenAITools(extra) {
  const all = Array.isArray(extra) && extra.length ? TOOL_SCHEMAS.concat(extra) : TOOL_SCHEMAS;
  return all.map(toOpenAITool);
}
function toAnthropicTools(extra) {
  const all = Array.isArray(extra) && extra.length ? TOOL_SCHEMAS.concat(extra) : TOOL_SCHEMAS;
  return all.map(toAnthropicTool);
}

/**
 * 限制并发数的 map：按顺序把任务交给最多 limit 个 worker 同时执行，结果顺序与输入一致。
 */
function mapWithConcurrency(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const n = list.length;
  if (!n) return Promise.resolve([]);
  const lim = Math.max(1, Math.min(n, Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : n));
  const results = new Array(n);
  let next = 0;
  const workers = [];
  for (let w = 0; w < lim; w++) {
    workers.push((async () => {
      while (true) {
        const i = next++;
        if (i >= n) return;
        results[i] = await fn(list[i], i);
      }
    })());
  }
  return Promise.all(workers).then(() => results);
}

/**
 * 把 confirm 回调串行化：并行执行多个工具时，危险操作确认框一次只弹一个，
 * 用户按 a（本次全部同意）后，排队中的后续确认会直接通过。
 */
function serializeConfirm(fn) {
  if (typeof fn !== 'function') return undefined;
  let chain = Promise.resolve();
  return (req) => {
    const run = chain.then(() => fn(req));
    chain = run.then(() => {}, () => {});
    return run;
  };
}

module.exports = {
  normalizePermissionMode,
  DEFAULT_MAX_STEPS,
  applyAnthropicCache,
  buildModePrompt,
  buildSystemPrompt,
  normalizeBaseUrl,
  toOpenAITool,
  toAnthropicTool,
  toOpenAITools,
  toAnthropicTools,
  mapWithConcurrency,
  serializeConfirm
};

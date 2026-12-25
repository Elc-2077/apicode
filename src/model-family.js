// @ts-check
/**
 * 按模型家族（Claude / GPT / DeepSeek / 其他）差异化调优：
 *   1. 提示词调优：buildSystemPrompt 在风格段落之前追加一段简短的家族调优说明
 *      （只依赖模型名 / 协议，同一会话内固定不变，不破坏 Prompt Cache 前缀）。
 *   2. 失败自纠偏：空响应、只返回思考、工具参数不是合法 JSON、相同工具调用连续重复时，
 *      按家族习惯给出更有针对性的纠偏提示（各 runner 与 executeToolBatch 共用）。
 *
 * 可通过 config.familyTuning = false / 环境变量 APICODE_FAMILY_TUNING=0 关闭提示词段落
 * （纠偏提示仍生效，可用 config.familyCorrection = false 关闭）。
 */

const FAMILY_IDS = /** @type {const} */ (['claude', 'gpt', 'deepseek', 'qwen', 'glm', 'kimi', 'generic']);

/**
 * 从模型名 / 协议判断模型家族。
 * @param {string} [model]
 * @param {string} [type]   'openai' | 'anthropic' | 'responses' 等
 * @returns {'claude'|'gpt'|'deepseek'|'generic'}
 */
function classifyFamily(model, type) {
  const name = String(model || '').toLowerCase();
  const t = String(type || '').toLowerCase();
  if (/claude|anthropic|opus|sonnet|haiku/.test(name)) return 'claude';
  if (/deepseek/.test(name)) return 'deepseek';
  if (/qwen|tongyi/.test(name)) return 'qwen';
  if (/glm|zhipu/.test(name)) return 'glm';
  if (/kimi|moonshot/.test(name)) return 'kimi';
  if (/gpt|chatgpt|codex|openai/.test(name)) return 'gpt';
  if (/(^|[/\-_])o[134](?=[\-_.]|$)/.test(name)) return 'gpt';
  // 模型名看不出家族时，按协议兜底：Anthropic 协议基本就是 Claude
  if (t === 'anthropic') return 'claude';
  return 'generic';
}

/** 各家族调优配置（提示词 + 失败自纠偏文案；{xxx} 为占位符） */
const PROFILES = {
  claude: {
    id: 'claude',
    label: 'Claude',
    prompt: '【模型调优 · Claude】你擅长长上下文与工具协作：动手前先用一两句话说明打算；互不依赖的读取 / 搜索可以在同一轮并行发起；先查证再下结论，不确定就调用工具确认；结论先行、条理清晰，不复述已知上下文。',
    loopLimit: 3,
    nudges: {
      empty: '上一条回复没有返回正文内容。请直接继续当前任务：需要时调用工具，不需要时用简洁文字给出结论。',
      thinkingOnly: '上一条只输出了思考过程，没有正文。请基于已有思考直接给出结论或调用工具，不要再次只输出思考。',
      malformedArgs: '工具调用 {name} 的参数不是合法 JSON（{error}），本次未执行。请重新发起该工具调用，arguments 必须是合法的 JSON 对象，不要混入注释或多余文字。',
      toolLoop: '【自纠偏】你已经连续 {count} 次以相同参数调用 {name}，结果不会变化。请停止重复：检查已有结果，换参数 / 换工具或调整方案后继续。',
      truncatedTools: '上一条回复因长度限制被截断，工具调用参数不完整已被丢弃。请重新发起该工具调用，并把大内容拆成多次较小的调用（例如分段写入文件）。'
    }
  },
  gpt: {
    id: 'gpt',
    label: 'GPT',
    prompt: '【模型调优 · GPT】严格遵循用户给出的输出格式与约束，不擅自扩展需求；不要臆测未读取的文件内容或接口；工具调用只传 schema 中定义的参数，写操作前先读文件；最终答复简洁列出改动与验证结果。',
    loopLimit: 3,
    nudges: {
      empty: '上一条回复为空。请继续当前任务：先确认还缺什么信息，再调用工具或直接给出结论，不要输出空消息。',
      thinkingOnly: '上一条只返回了推理过程，没有正文或工具调用。请直接给出结论或调用工具，不要再次只输出推理。',
      malformedArgs: '工具调用 {name} 的参数 JSON 解析失败（{error}），本次未执行。请检查并重新调用 {name}：只传 schema 中定义的字段，arguments 必须是合法 JSON。',
      toolLoop: '【自纠偏】{name} 已用相同参数连续调用 {count} 次且结果不变，这是无效循环。请根据已有结果决定下一步：换参数、换工具，或说明卡在哪里。',
      truncatedTools: '上一条回复因长度限制被截断，工具调用参数不完整已被丢弃。请重新发起该工具调用；内容过大时拆分成多次较小的调用，不要重复已输出的部分。'
    }
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    prompt: '【模型调优 · DeepSeek】先在思考中理清步骤再行动，正文只写结论与必要说明；调用工具时使用准确的工具名和合法 JSON 参数，不臆造工具或不存在的参数；工具失败时依据返回信息修正后再试，不要原样重复同一调用；修改文件用 edit_file 局部替换，避免整文件重写。',
    loopLimit: 2,
    nudges: {
      empty: '上一条没有返回正文内容。请继续当前任务：需要时调用工具，不需要时直接写出结论，不要只输出思考过程。',
      thinkingOnly: '上一条只输出了思考内容。请停止重复思考，直接给出结论或调用工具。',
      malformedArgs: '工具调用 {name} 的参数不是合法 JSON（{error}），本次未执行。请只输出一个工具调用，并确保 arguments 是完整合法的 JSON 对象（字符串内的引号、换行要正确转义）。',
      toolLoop: '【自纠偏】相同参数调用 {name} 已连续重复 {count} 次，结果不会再变。请立即停止重复：检查参数是否正确，换一种做法或说明遇到的问题。',
      truncatedTools: '上一条回复因长度限制被截断，工具调用参数不完整已被丢弃。请重新发起该工具调用并精简参数；大文件请拆成多次较小的 edit_file / write_file 调用。'
    }
  },
  qwen: {
    id: 'qwen', label: 'Qwen', loopLimit: 2,
    prompt: '【模型调优 · Qwen】使用原生工具调用，不在正文中模拟调用。参数使用单个 JSON 对象，严格按类型传值。'
  },
  glm: {
    id: 'glm', label: 'GLM', loopLimit: 2,
    prompt: '【模型调优 · GLM】只使用已提供的工具。按依赖顺序执行写入和检查，每步核对返回状态再继续。'
  },
  kimi: {
    id: 'kimi', label: 'Kimi', loopLimit: 3,
    prompt: '【模型调优 · Kimi】长任务先索引相关文件，再按范围读取。保留原始需求并逐项核对改动与测试证据。'
  },
  generic: {
    id: 'generic',
    label: '通用',
    prompt: '',
    loopLimit: 3,
    nudges: {
      empty: '上一条没有返回正文内容。请接着刚才的任务继续输出或调用工具，不要只输出思考过程。',
      thinkingOnly: '上一条只返回了思考内容。请接着刚才的任务继续输出或调用工具，不要只输出思考过程。',
      malformedArgs: '工具调用 {name} 的参数不是合法 JSON（{error}），本次未执行。请重新发起该工具调用，并确保参数是合法的 JSON 对象。',
      toolLoop: '【自纠偏】相同参数调用 {name} 已连续重复 {count} 次，结果不会变化。请停止重复，换一种参数或做法后继续。',
      truncatedTools: '上一条回复因长度限制被截断，工具调用参数不完整已被丢弃。请重新发起该工具调用；如果内容过大，请拆分成多次较小的调用（例如分段写入文件），不要重复已经输出的部分。'
    }
  }
};

/**
 * 取家族配置（只读）。
 * @param {string} [model]
 * @param {string} [type]
 */
function getFamilyProfile(model, type) {
  const id = classifyFamily(model, type);
  return PROFILES[id] || PROFILES.generic;
}

/**
 * 生成系统提示词里的家族调优段落（含前导空行；generic 或关闭时返回 ''）。
 * @param {string} [model]
 * @param {string} [type]
 * @param {{ enabled?: boolean }} [opts]
 */
function buildFamilyPrompt(model, type, opts = {}) {
  if (opts && opts.enabled === false) return '';
  const p = getFamilyProfile(model, type);
  return p.prompt ? '\n\n' + p.prompt : '';
}

/**
 * 按家族生成失败自纠偏文案。
 * @param {'empty'|'thinkingOnly'|'malformedArgs'|'toolLoop'|'truncatedTools'} kind
 * @param {string} [model]
 * @param {string} [type]
 * @param {{ name?: string, error?: string, count?: number }} [vars]
 * @returns {string}
 */
function familyNudge(kind, model, type, vars = {}) {
  const p = getFamilyProfile(model, type);
  const tpl = (p.nudges && p.nudges[kind]) || PROFILES.generic.nudges[kind] || '';
  return String(tpl)
    .replace(/\{name\}/g, String(vars.name || '工具'))
    .replace(/\{error\}/g, String(vars.error || '解析失败').slice(0, 120))
    .replace(/\{count\}/g, String(vars.count == null ? '' : vars.count));
}

/** 稳定序列化工具参数（键排序），用于判断「相同参数的重复调用」 */
function stableArgsKey(args) {
  try {
    const seen = new WeakSet();
    const norm = (v) => {
      if (v === null || typeof v !== 'object') return v;
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      if (Array.isArray(v)) return v.map(norm);
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = norm(v[k]);
      return out;
    };
    return JSON.stringify(norm(args == null ? {} : args));
  } catch (e) { return '{}'; }
}

/**
 * 记录一次工具调用并判断是否在连续重复相同调用。
 * 结果保存在 agent._toolCallRepeat 上：{ key, count }；不同调用到来时重置计数。
 * @param {any} agent
 * @param {string} name
 * @param {any} args
 * @returns {{ count: number, repeated: boolean }}
 */
function trackToolRepeat(agent, name, args, result = '') {
  const key = String(name || '') + '|' + stableArgsKey(args);
  const prev = agent && agent._toolCallRepeat;
  if (prev && prev.key === key && prev.result === result) prev.count = (Number(prev.count) || 0) + 1;
  else if (agent) agent._toolCallRepeat = { key, result, count: 1 };
  const count = agent && agent._toolCallRepeat ? Number(agent._toolCallRepeat.count) || 1 : 1;
  const limit = getFamilyProfile(agent && agent.model, agent && agent.type).loopLimit || 3;
  return { count, repeated: count >= limit };
}

/** 家族是否开启提示词调优（配置 / 环境变量可关） */
function familyTuningEnabled(config) {
  if (process.env.APICODE_FAMILY_TUNING === '0') return false;
  if (config && config.familyTuning === false) return false;
  return true;
}

/** 家族纠偏是否开启 */
function familyCorrectionEnabled(config) {
  if (process.env.APICODE_FAMILY_CORRECTION === '0') return false;
  if (config && config.familyCorrection === false) return false;
  return true;
}

module.exports = {
  FAMILY_IDS, PROFILES, classifyFamily, getFamilyProfile, buildFamilyPrompt,
  familyNudge, familyTuningEnabled, familyCorrectionEnabled, stableArgsKey, trackToolRepeat
};

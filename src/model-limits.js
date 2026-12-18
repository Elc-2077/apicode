/**
 * 模型上下文窗口与输出上限表 + max_tokens 自适应。
 *
 * 不同模型的上下文窗口 / 单次最大输出差异很大：写死 32000 既可能超出小模型上限，
 * 也可能浪费大窗口模型的输出能力。这里按「模型表 + 当前输入估算」动态计算：
 *   max_tokens = clamp(contextWindow - inputTokens - 安全余量, 1024, model.maxOutput)
 * 可用 config.maxOutputTokens 或环境变量 APICODE_MAX_OUTPUT_TOKENS 显式覆盖上限。
 */

const DEFAULT_CONTEXT = 128000;
const DEFAULT_MAX_OUTPUT = 16384;
const SAFETY_MARGIN = 2048;
const MIN_OUTPUT = 1024;

// 按顺序匹配（更具体的放前面）
const MODEL_TABLE = [
  { re: /claude-(opus|sonnet|haiku|fable|instant)|claude-5|claude-4/i, context: 200000, maxOutput: 64000 },
  { re: /^claude-3/i, context: 200000, maxOutput: 8192 },
  { re: /gpt-4\.1|gpt-4\.5/i, context: 1000000, maxOutput: 32768 },
  { re: /gpt-5/i, context: 400000, maxOutput: 128000 },
  { re: /^o[134](-|$)/i, context: 200000, maxOutput: 100000 },
  { re: /gpt-4o|chatgpt-4o/i, context: 128000, maxOutput: 16384 },
  { re: /gpt-4-turbo|gpt-4-0125|gpt-4-1106/i, context: 128000, maxOutput: 4096 },
  { re: /^gpt-4(-|$)/i, context: 8192, maxOutput: 4096 },
  { re: /gpt-3\.5/i, context: 16385, maxOutput: 4096 },
  { re: /deepseek-(chat|reasoner|v3|r1)/i, context: 128000, maxOutput: 8192 },
  { re: /deepseek/i, context: 64000, maxOutput: 8192 },
  { re: /gemini-2\.5/i, context: 1048576, maxOutput: 65536 },
  { re: /gemini-1\.5/i, context: 1000000, maxOutput: 8192 },
  { re: /gemini/i, context: 128000, maxOutput: 8192 },
  { re: /qwen|glm|moonshot|kimi|yi-/i, context: 128000, maxOutput: 8192 },
  { re: /llama|mistral|mixtral/i, context: 128000, maxOutput: 8192 }
];

function getModelLimits(model) {
  const m = String(model || '');
  for (const row of MODEL_TABLE) {
    if (row.re.test(m)) return { context: row.context, maxOutput: row.maxOutput };
  }
  return { context: DEFAULT_CONTEXT, maxOutput: DEFAULT_MAX_OUTPUT };
}

/**
 * 计算本次请求的 max_tokens。
 * @param {{model?:string, inputTokens?:number, override?:number, reasoningBudget?:number}} o
 * @returns {number}
 */
function computeMaxTokens(o = {}) {
  const limits = getModelLimits(o.model);
  const envOverride = Number(process.env.APICODE_MAX_OUTPUT_TOKENS);
  const override = Number(o.override) > 0 ? Number(o.override) : (Number.isFinite(envOverride) && envOverride > 0 ? envOverride : 0);
  const cap = override > 0 ? Math.min(override, limits.maxOutput) : limits.maxOutput;
  const input = Math.max(0, Number(o.inputTokens) || 0);
  const budget = Number(o.reasoningBudget) > 0 ? Number(o.reasoningBudget) : 0;
  const room = limits.context - input - SAFETY_MARGIN;
  // cap 是「总输出上限」（含思考预算）；先按 cap 与窗口余量取小，再扣掉思考预算得到可见输出
  let out = Math.min(cap, room) - budget;
  if (!Number.isFinite(out) || out < MIN_OUTPUT) {
    // 输入已经接近/超过窗口：至少保留最小输出，压缩逻辑会介入
    out = Math.min(cap, MIN_OUTPUT);
  }
  return Math.floor(out);
}

module.exports = { DEFAULT_CONTEXT, DEFAULT_MAX_OUTPUT, SAFETY_MARGIN, MIN_OUTPUT, MODEL_TABLE, getModelLimits, computeMaxTokens };

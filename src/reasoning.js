/**
 * 思考强度（reasoning effort）注册表：CLI / Agent / 配置共用同一份定义。
 *
 * 档位从低到高：off → low → medium → high → xhigh（最高，对应 OpenAI 的 xhigh）。
 * 各协议映射：
 *   - OpenAI 兼容：reasoning_effort = low / medium / high / xhigh（原样透传）
 *   - Anthropic：thinking = { type: 'enabled', budget_tokens: N }（需 max_tokens 大于预算）
 * 不认识这些参数的站点由 Agent 在 400 时自动去掉参数重试一次。
 */

const REASONING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh'];

const REASONING_META = {
  off:    { id: 'off',    name: 'off',    desc: '关闭思考链（最快，兼容性最好）', budget: 0 },
  low:    { id: 'low',    name: 'low',    desc: '轻度思考（省 token，适合简单任务）', budget: 1024 },
  medium: { id: 'medium', name: 'medium', desc: '中等思考（日常推荐）', budget: 4096 },
  high:   { id: 'high',   name: 'high',   desc: '深度思考（复杂任务，耗时更长）', budget: 10000 },
  xhigh:  { id: 'xhigh',  name: 'xhigh',  desc: '超高强度思考（最深推理；支持 xhigh 的模型效果最佳，最慢）', budget: 16000 }
};

function normalizeReasoningEffort(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  if (REASONING_LEVELS.includes(v)) return v;
  if (v === 'none' || v === 'minimal' || v === '0') return 'off';
  if (v === '1' || v === 'lowest') return 'low';
  if (v === '2' || v === 'mid' || v === 'normal' || v === 'default') return 'medium';
  if (v === '3') return 'high';
  if (v === '4' || v === 'highest' || v === 'max' || v === 'x-high' || v === 'x_high') return 'xhigh';
  return 'off';
}

function listReasoningLevels() {
  return REASONING_LEVELS.map(id => REASONING_META[id]);
}

function nextReasoningLevel(current) {
  const cur = normalizeReasoningEffort(current);
  const i = REASONING_LEVELS.indexOf(cur);
  return REASONING_LEVELS[(i + 1) % REASONING_LEVELS.length];
}

module.exports = {
  REASONING_LEVELS,
  REASONING_META,
  normalizeReasoningEffort,
  listReasoningLevels,
  nextReasoningLevel
};

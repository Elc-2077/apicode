/**
 * 思考强度（reasoning effort）注册表：CLI / Agent / 配置共用同一份定义。
 *
 * 原五档编号不变。Ultra 与 Persistent 是本地策略，按协议转换，不能直接作为推理参数发送。
 * Persistent 仅在任务未完成时提供更长的有限续写和验收预算，显式配置优先。
 */

const REASONING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'];

const REASONING_META = {
  off:    { id: 'off',    name: 'off',    desc: '关闭思考链（最快，兼容性最好）', budget: 0 },
  low:    { id: 'low',    name: 'low',    desc: '轻度思考（省 token，适合简单任务）', budget: 1024 },
  medium: { id: 'medium', name: 'medium', desc: '中等思考（日常推荐）', budget: 4096 },
  high:   { id: 'high',   name: 'high',   desc: '深度思考（复杂任务，耗时更长）', budget: 10000 },
  xhigh:  { id: 'xhigh',  name: 'xhigh',  desc: '极高强度思考（需模型支持 xhigh）', budget: 16000 },
  ultra: { id:'ultra', name:'ultra', desc:'使用模型的 max 强度，可能更慢、消耗更多额度', budget:24576, effort:'max' },
  persistent: { id:'persistent', name:'persistent', desc:'max 强度，遇到截断默认最多续写 10 次，仍受权限和费用限制', budget:32768, effort:'max' }
};

function normalizeReasoningEffort(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  if (REASONING_LEVELS.includes(v)) return v;
  if (v === 'none' || v === 'minimal' || v === '0') return 'off';
  if (v === '1' || v === 'lowest') return 'low';
  if (v === '2' || v === 'mid' || v === 'normal' || v === 'default') return 'medium';
  if (v === '3') return 'high';
  if (v === '5') return 'ultra';
  if (v === '6' || v === '∞') return 'persistent';
  if (v === '4' || v === 'highest' || v === 'max' || v === 'x-high' || v === 'x_high') return 'xhigh';
  return 'off';
}

function providerEffort(level) {
  return REASONING_META[level]?.effort || level;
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
  providerEffort,
  nextReasoningLevel
};

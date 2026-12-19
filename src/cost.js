/**
 * 成本核算与预算：
 *   - 内置常见模型每百万 token 的输入/输出/缓存命中价格（美元，近似公开价，可被 config.pricing 覆盖）
 *   - estimateCost(model, usage) 计算单次费用
 *   - CostTracker：累计会话费用、预算上限告警（config.budgetUSD / --max-cost）
 *   - breakdownFromTrace(trace)：按工具/模型拆分耗时与 token
 */

// 价格单位：美元 / 1M tokens（cacheRead 为缓存命中输入价）
const PRICING = [
  { re: /claude-(opus|sonnet|haiku|fable)/i, input: 3, output: 15, cacheRead: 0.3 },
  { re: /gpt-4o-mini/i, input: 0.15, output: 0.6, cacheRead: 0.075 },
  { re: /gpt-4o|chatgpt-4o/i, input: 2.5, output: 10, cacheRead: 1.25 },
  { re: /gpt-4\.1/i, input: 2, output: 8, cacheRead: 0.5 },
  { re: /gpt-5/i, input: 1.25, output: 10, cacheRead: 0.125 },
  { re: /^o[134](-|$)/i, input: 3, output: 15, cacheRead: 0.75 },
  { re: /deepseek/i, input: 0.27, output: 1.1, cacheRead: 0.07 },
  { re: /gemini-2\.5/i, input: 1.25, output: 10, cacheRead: 0.31 },
  { re: /gemini/i, input: 0.5, output: 1.5, cacheRead: 0.125 },
  { re: /qwen|glm|kimi|moonshot|yi-/i, input: 0.5, output: 1.5, cacheRead: 0.1 },
  { re: /llama|mistral|mixtral/i, input: 0.3, output: 0.6, cacheRead: 0.05 }
];
const DEFAULT_PRICE = { input: 1, output: 3, cacheRead: 0.25 };

function priceFor(model, overrides) {
  const m = String(model || '');
  if (overrides && typeof overrides === 'object') {
    for (const [key, p] of Object.entries(overrides)) {
      if (key && m.includes(key) && p && typeof p === 'object') {
        return { input: Number(p.input) || 0, output: Number(p.output) || 0, cacheRead: Number(p.cacheRead) || Number(p.input) || 0 };
      }
    }
  }
  for (const row of PRICING) if (row.re.test(m)) return row;
  return DEFAULT_PRICE;
}

/**
 * @param {string} model
 * @param {{inputTokens?:number, outputTokens?:number, cachedTokens?:number, cacheWriteTokens?:number}} usage
 * @param {object} [overrides] config.pricing
 * @returns {{usd:number, inputUSD:number, outputUSD:number, cacheUSD:number, price:object}}
 */
function estimateCost(model, usage = {}, overrides) {
  const price = priceFor(model, overrides);
  const input = Math.max(0, Number(usage.inputTokens) || 0);
  const output = Math.max(0, Number(usage.outputTokens) || 0);
  const cached = Math.min(input, Math.max(0, Number(usage.cachedTokens) || 0));
  const billableInput = input - cached;
  const inputUSD = (billableInput / 1e6) * price.input;
  const cacheUSD = (cached / 1e6) * (price.cacheRead != null ? price.cacheRead : price.input);
  const outputUSD = (output / 1e6) * price.output;
  return { usd: inputUSD + cacheUSD + outputUSD, inputUSD, outputUSD, cacheUSD, price };
}

function formatUSD(n) {
  const v = Number(n) || 0;
  if (v === 0) return '$0.00';
  if (Math.abs(v) < 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}

class CostTracker {
  constructor(opts = {}) {
    this.budgetUSD = Number(opts.budgetUSD) > 0 ? Number(opts.budgetUSD) : 0; // 0 = 不限制
    this.pricing = opts.pricing || null;
    this.entries = []; // {model, usage, usd, ts}
    this.totalUSD = 0;
    this.warned = false;
    this.onBudgetExceeded = opts.onBudgetExceeded || null;
    this.onBudgetWarn = opts.onBudgetWarn || null;
  }

  add(model, usage = {}) {
    const c = estimateCost(model, usage, this.pricing);
    this.entries.push({ model, usage: Object.assign({}, usage), usd: c.usd, ts: Date.now() });
    this.totalUSD += c.usd;
    if (this.budgetUSD > 0) {
      if (!this.warned && this.totalUSD >= this.budgetUSD * 0.8) {
        this.warned = true;
        if (this.onBudgetWarn) { try { this.onBudgetWarn({ totalUSD: this.totalUSD, budgetUSD: this.budgetUSD }); } catch (e) { /* ignore */ } }
      }
      if (this.totalUSD >= this.budgetUSD) {
        if (this.onBudgetExceeded) { try { this.onBudgetExceeded({ totalUSD: this.totalUSD, budgetUSD: this.budgetUSD }); } catch (e) { /* ignore */ } }
        return { exceeded: true, usd: c.usd, totalUSD: this.totalUSD, budgetUSD: this.budgetUSD };
      }
    }
    return { exceeded: false, usd: c.usd, totalUSD: this.totalUSD, budgetUSD: this.budgetUSD };
  }

  exceeded() { return this.budgetUSD > 0 && this.totalUSD >= this.budgetUSD; }

  summary() {
    const byModel = {};
    for (const e of this.entries) {
      const k = e.model || '(unknown)';
      if (!byModel[k]) byModel[k] = { usd: 0, inputTokens: 0, outputTokens: 0, calls: 0 };
      byModel[k].usd += e.usd;
      byModel[k].inputTokens += Number(e.usage.inputTokens) || 0;
      byModel[k].outputTokens += Number(e.usage.outputTokens) || 0;
      byModel[k].calls++;
    }
    return { totalUSD: this.totalUSD, budgetUSD: this.budgetUSD, byModel, entries: this.entries.length };
  }
}

/** 按工具 / 模型聚合 trace 中的 span */
function breakdownFromTrace(trace) {
  const spans = (trace && Array.isArray(trace.spans)) ? trace.spans : [];
  const byTool = {}, byModel = {};
  let totalMs = 0;
  for (const s of spans) {
    const ms = Number(s.durationMs) || 0;
    totalMs += ms;
    const name = String(s.name || '');
    if (name.startsWith('tool.')) {
      const tool = (s.attrs && s.attrs.tool) || name.slice(5);
      if (!byTool[tool]) byTool[tool] = { calls: 0, ms: 0, errors: 0 };
      byTool[tool].calls++; byTool[tool].ms += ms;
      if (s.status === 'error') byTool[tool].errors++;
    } else if (name.startsWith('model.')) {
      const model = (s.attrs && s.attrs.model) || name.slice(6);
      if (!byModel[model]) byModel[model] = { calls: 0, ms: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
      byModel[model].calls++; byModel[model].ms += ms;
      byModel[model].inputTokens += Number(s.inputTokens) || 0;
      byModel[model].outputTokens += Number(s.outputTokens) || 0;
      byModel[model].cachedTokens += Number(s.cachedTokens) || 0;
    }
  }
  return { totalMs, byTool, byModel };
}

/** 生成可读的成本报表文本 */
function formatCostReport(summary, opts = {}) {
  const lines = [];
  lines.push(`总费用: ${formatUSD(summary.totalUSD)}${summary.budgetUSD ? ` / 预算 ${formatUSD(summary.budgetUSD)}` : ''}`);
  const models = Object.entries(summary.byModel || {});
  if (models.length) {
    lines.push('按模型:');
    for (const [m, v] of models) lines.push(`  - ${m}: ${formatUSD(v.usd)}（${v.calls} 次调用，输入 ${v.inputTokens} / 输出 ${v.outputTokens} tokens）`);
  }
  const trace = opts.trace;
  if (trace) {
    const bd = breakdownFromTrace(trace);
    const tools = Object.entries(bd.byTool);
    if (tools.length) {
      lines.push('按工具:');
      for (const [t, v] of tools.sort((a, b) => b[1].ms - a[1].ms)) lines.push(`  - ${t}: ${v.calls} 次，${v.ms}ms${v.errors ? `，${v.errors} 次失败` : ''}`);
    }
  }
  return lines.join('\n');
}

module.exports = { PRICING, DEFAULT_PRICE, priceFor, estimateCost, formatUSD, CostTracker, breakdownFromTrace, formatCostReport };

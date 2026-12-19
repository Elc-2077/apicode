/**
 * 自动模型路由 + 提示缓存前缀优化。
 *
 * 路由（config.routing）：
 *   {
 *     "enabled": true,
 *     "simple": "gpt-4o-mini",       // 简单任务用的小模型
 *     "default": "claude-sonnet-4-5", // 默认 / 中等任务
 *     "complex": "claude-opus-4-1",   // 复杂任务用的大模型
 *     "rules": [{ "pattern": "正则", "model": "模型名" }],
 *     "longChars": 1200                // 超过该字符数视为复杂任务
 *   }
 * 也可用 config.modelRouter 作为别名。只做「单轮开始时选模型」，不改变会话里用户手动 /model 的选择逻辑：
 * 路由结果仅作用于本次 run()，下一次 run() 会按原始模型重新评估。
 *
 * 提示缓存前缀优化（OpenAI / DeepSeek 等）：
 *   - OpenAI 官方端点：在请求里加稳定的 prompt_cache_key（按 system prompt + 工具列表 + 项目根哈希），
 *     服务端据此复用相同前缀的 KV 缓存（官方会自动缓存 >=1024 token 的前缀，显式 key 提高命中率）。
 *   - DeepSeek / 通义等自动前缀缓存：保证 system 消息是纯静态前缀，不把时间戳/动态内容拼在系统提示最前面；
 *     本模块提供 buildStableSystemPrefix 把动态内容（记忆、技能）放到缓存断点之后。
 */

const crypto = require('crypto');

const COMPLEX_RE = /(架构|重构|设计模式|设计方案|系统设计|性能优化|排查|调试|根因|证明|推导|多步骤|完整实现|从零实现|迁移|重写|安全审计|并发|分布式|算法|architect|refactor|design|debug|investigate|root cause|optimi[sz]e|multi-?step|implement from scratch|migrate|rewrite|security audit|race condition|deadlock)/i;
const SIMPLE_RE = /^(你好|hi|hello|嗨|在吗|谢谢|thanks?|ok|好的|继续|解释一下|什么是|什么是|翻译|格式化|列出|list|what is|explain|translate|format|rename|typo|拼写|注释|comment)[\s\S]{0,120}$/i;

function normalizeRouting(cfg) {
  const r = cfg && typeof cfg === 'object' ? cfg : null;
  if (!r) return null;
  if (r.enabled === false) return null;
  if (!r.simple && !r.default && !r.complex && !(Array.isArray(r.rules) && r.rules.length)) return null;
  return {
    enabled: true,
    simple: r.simple ? String(r.simple) : null,
    default: r.default ? String(r.default) : null,
    complex: r.complex ? String(r.complex) : null,
    rules: Array.isArray(r.rules) ? r.rules.filter(x => x && x.pattern && x.model).map(x => ({ pattern: String(x.pattern), model: String(x.model), flags: x.flags ? String(x.flags) : 'i' })) : [],
    longChars: Number(r.longChars) > 0 ? Number(r.longChars) : 1200,
    toolHeavySteps: Number(r.toolHeavySteps) > 0 ? Number(r.toolHeavySteps) : 6
  };
}

/**
 * 为单轮输入选择模型。
 * @param {{prompt?:string, messages?:Array, config?:object, currentModel?:string}} o
 * @returns {{model:string, tier:'rule'|'complex'|'simple'|'default'|'none', reason:string}}
 */
function routeModel(o = {}) {
  const routing = normalizeRouting(o.config && (o.config.routing || o.config.modelRouter));
  const current = String(o.currentModel || (o.config && o.config.model) || '');
  if (!routing) return { model: current, tier: 'none', reason: '未启用模型路由' };
  const prompt = String(o.prompt == null ? '' : o.prompt).trim();
  const msgs = Array.isArray(o.messages) ? o.messages : [];

  // 1) 显式规则优先
  for (const rule of routing.rules) {
    let re;
    try { re = new RegExp(rule.pattern, rule.flags); } catch (e) { continue; }
    if (re.test(prompt)) return { model: rule.model, tier: 'rule', reason: `命中路由规则 /${rule.pattern}/` };
  }

  // 2) 复杂任务：关键词 / 超长输入 / 历史里工具调用很多（已在处理大工程）
  let toolMsgs = 0;
  for (const m of msgs) {
    if (!m) continue;
    if (m.role === 'tool') toolMsgs++;
    else if (Array.isArray(m.content)) {
      for (const b of m.content) if (b && (b.type === 'tool_use' || b.type === 'tool_result')) toolMsgs++;
    }
  }
  const complexHit = COMPLEX_RE.test(prompt);
  const isComplex = complexHit || prompt.length >= routing.longChars || toolMsgs >= routing.toolHeavySteps;
  if (isComplex) {
    const model = routing.complex || routing.default || current;
    const why = complexHit ? '复杂任务关键词' : (prompt.length >= routing.longChars ? `输入较长（${prompt.length} 字符）` : `工具调用轮次较多（${toolMsgs} 条）`);
    return { model, tier: 'complex', reason: why };
  }

  // 3) 简单任务：短问答 / 单文件小改
  const looksSimple = SIMPLE_RE.test(prompt) && prompt.length <= 200;
  if (looksSimple && routing.simple) {
    return { model: routing.simple, tier: 'simple', reason: '简单短问答' };
  }

  // 4) 默认
  return { model: routing.default || current, tier: 'default', reason: '默认档位' };
}

/** 判断是否为 OpenAI 官方端点（prompt_cache_key 只发给官方，避免兼容网关报 400） */
function isOfficialOpenAI(baseUrl) {
  const b = String(baseUrl || '').toLowerCase();
  if (!b) return false;
  return /(^|\/\/|\.)api\.openai\.com(\/|:|$)/.test(b);
}

/** 稳定的提示缓存 key：同一 system + 工具集合 + 项目根 => 同一 key */
function promptCacheKey(parts = {}) {
  const h = crypto.createHash('sha256');
  h.update(String(parts.systemPrompt || ''));
  h.update('\u0000');
  const tools = Array.isArray(parts.tools) ? parts.tools : [];
  for (const t of tools) {
    const name = t && (t.name || (t.function && t.function.name)) || '';
    h.update(String(name));
    h.update(',');
  }
  h.update('\u0000');
  h.update(String(parts.rootDir || ''));
  return 'apicode-' + h.digest('hex').slice(0, 40);
}

/**
 * 为 OpenAI 兼容请求加提示缓存字段（原地修改 requestOptions 并返回）。
 * 仅当 promptCaching !== false：
 *   - 官方端点：加 prompt_cache_key（稳定 key），让相同前缀命中服务端缓存。
 *   - 其他兼容网关（DeepSeek 等自动前缀缓存）：不动请求体，只保证 system 消息位于最前且稳定。
 */
function applyOpenAIPromptCache(requestOptions, opts = {}) {
  if (!requestOptions || opts.promptCaching === false) return requestOptions;
  const baseUrl = opts.baseUrl || '';
  if (isOfficialOpenAI(baseUrl) || opts.forceCacheKey === true) {
    requestOptions.prompt_cache_key = promptCacheKey({
      systemPrompt: opts.systemPrompt || '',
      tools: requestOptions.tools || [],
      rootDir: opts.rootDir || ''
    });
  }
  // 自动前缀缓存类网关（DeepSeek / 通义 / Moonshot 等）：保证 system 在首位
  if (Array.isArray(requestOptions.messages) && requestOptions.messages.length) {
    const sysIdx = requestOptions.messages.findIndex(m => m && m.role === 'system');
    if (sysIdx > 0) {
      const [sys] = requestOptions.messages.splice(sysIdx, 1);
      requestOptions.messages.unshift(sys);
    }
  }
  return requestOptions;
}

module.exports = { COMPLEX_RE, SIMPLE_RE, normalizeRouting, routeModel, isOfficialOpenAI, promptCacheKey, applyOpenAIPromptCache };

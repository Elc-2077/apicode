const { estimateTokens, resolveCompactThreshold } = require('./context-compact');
const { countTokens } = require('./tokenizer');
const { buildAgentsPrompt } = require('./agents-md');
const { toAnthropicTool, toOpenAITool } = require('./agent-prompt');

// Only collapse exact duplicate text. Keep the newest copy, tool IDs and every user instruction.
function deduplicateResults(messages) {
  const seen = new Set();
  let saved = 0;
  function compact(block) {
    const text = block.content;
    if (typeof text !== 'string' || text.length < 800) return block;
    if (!seen.has(text)) { seen.add(text); return block; }
    const content = '[与后续工具结果完全相同，保留最新副本]';
    saved += text.length - content.length;
    return { ...block, content };
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === 'tool') messages[i] = compact(msg);
    if (msg?.role === 'user' && Array.isArray(msg.content)) {
      const content = msg.content.map(b => b?.type === 'tool_result' ? compact(b) : b);
      messages[i] = { ...msg, content };
    }
  }
  return saved;
}

function contextReport(agent) {
  const count = text => countTokens(text || '', agent.model);
  const rules = count(buildAgentsPrompt(agent.agentsMd));
  const skills = count(require('./skills').buildSkillIndex(agent.skills));
  const memory = agent.memoryEnabled && agent.memory ? count(require('./memory').buildMemoryPrompt(agent.memory)) : 0;
  const system = count(agent.systemPrompt);
  const schema = agent.type === 'anthropic' ? toAnthropicTool : toOpenAITool;
  const tools = count(JSON.stringify(agent._activeToolSchemas().map(schema)));
  const [chat, results] = [[], []];
  for (const m of agent.messages) {
    if (m.role === 'system') continue;
    const tool = m.role === 'tool' || (Array.isArray(m.content) && m.content.some(b => b?.type === 'tool_result'));
    (tool ? results : chat).push(m);
  }
  const conversation = estimateTokens(chat, '', agent.model);
  const outputs = estimateTokens(results, '', agent.model);
  return { total: system + tools + conversation + outputs, rules, skills, memory, system: Math.max(0, system - rules - skills - memory),
    tools, conversation, outputs, savedChars: agent.savedContextChars || 0,
    threshold: resolveCompactThreshold(agent.config.compactThreshold, agent.model) };
}

function formatContext(agent, threshold) {
  const r = contextReport(agent);
  return [
    '上下文估算 ' + r.total + ' tokens · 自动压缩阈值 ' + (threshold || r.threshold),
    '系统提示 ' + r.system + ' · 技能 ' + r.skills + ' · 记忆 ' + r.memory + ' · 项目规范 ' + r.rules + ' · 工具定义 ' + r.tools,
    '对话 ' + r.conversation + ' · 工具结果 ' + r.outputs + ' · 已去重 ' + r.savedChars + ' 字符'
  ].join('\n');
}

module.exports = { contextReport, formatContext, deduplicateResults };

/**
 * 类型化子 Agent 定义：从以下目录读取 Markdown（带 YAML 风格 frontmatter）：
 *   - 项目：<root>/.apicode/agents/*.md
 *   - 用户：~/.api-usage-tracker/agents/*.md
 *
 * frontmatter 支持字段：
 *   name: 子 Agent 名称（默认取文件名）
 *   description: 何时使用（展示给主 Agent 的 task 工具说明）
 *   model: 覆盖模型（可选）
 *   tools: 允许使用的工具，逗号分隔（可选；缺省继承全部工具）
 *   reasoning: off/low/medium/high/xhigh（可选）
 *   background: true/false（可选，默认允许后台运行）
 * 正文：作为该子 Agent 的附加系统提示。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

function userAgentsDir() {
  return path.join(os.homedir(), '.api-usage-tracker', 'agents');
}

function parseFrontmatter(text) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(src);
  if (!m) return { meta: {}, body: src };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const mm = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!mm) continue;
    let val = mm[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (val === 'true') val = true;
    else if (val === 'false') val = false;
    else if (/^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
    meta[mm[1]] = val;
  }
  return { meta, body: src.slice(m[0].length).trim() };
}

function parseAgentFile(file, scope) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch (e) { return null; }
  const { meta, body } = parseFrontmatter(raw);
  const name = String(meta.name || path.basename(file, '.md')).trim();
  if (!name) return null;
  const tools = meta.tools === undefined ? null : (Array.isArray(meta.tools) ? meta.tools.map(String) : String(meta.tools).split(/[,\s]+/).filter(Boolean));
  return {
    name,
    description: String(meta.description || body.split('\n').find(l => l.trim()) || name).trim(),
    model: meta.model ? String(meta.model) : null,
    tools: tools && tools.length ? tools : null,
    reasoning: meta.reasoning ? String(meta.reasoning) : null,
    background: meta.background === true,
    prompt: body,
    file,
    scope: scope || 'project'
  };
}

function listSubagents(rootDir, opts = {}) {
  const dirs = [
    { dir: path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'agents'), scope: 'project' },
    { dir: opts.userDir || userAgentsDir(), scope: 'user' }
  ];
  const map = new Map();
  for (const { dir, scope } of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.md')); } catch (e) { continue; }
    for (const f of files.sort()) {
      const def = parseAgentFile(path.join(dir, f), scope);
      if (def) map.set(def.name, def); // 项目级覆盖用户级
    }
  }
  return Array.from(map.values());
}

function getSubagent(name, rootDir, opts = {}) {
  const list = listSubagents(rootDir, opts);
  const key = String(name || '').trim();
  return list.find(a => a.name === key) || null;
}

/** 构造子 Agent 的工具限制说明（附加到系统提示） */
function buildSubagentPrompt(def) {
  if (!def) return '';
  const parts = [];
  if (def.prompt) parts.push(def.prompt);
  if (def.tools && def.tools.length) parts.push(`【可用工具限制】你只能使用以下工具：${def.tools.join(', ')}。其他工具调用会被系统拒绝。`);
  return parts.length ? '\n\n' + parts.join('\n\n') : '';
}

module.exports = { parseFrontmatter, parseAgentFile, listSubagents, getSubagent, buildSubagentPrompt, userAgentsDir };

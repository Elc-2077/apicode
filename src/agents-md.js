/**
 * 自动加载项目规范 AGENTS.md（兼容 AGENT.md）。
 *
 * 查找顺序：从 rootDir 逐级向上到文件系统根（跳过 node_modules 等无关目录），
 * 收集每一层的 AGENTS.md / AGENT.md（同一目录优先 AGENTS.md，不重复读）。
 * 内容进 system prompt，模型每轮都会遵循项目规范；改动文件后可通过 setAgentsMd 热更新。
 */

const fs = require('fs');
const path = require('path');

const AGENTS_FILE_NAMES = ['AGENTS.md', 'AGENT.md', 'agents.md'];
const MAX_FILE_BYTES = 60 * 1024;   // 单个文件上限
const MAX_TOTAL_CHARS = 80000;      // 注入 system prompt 的总上限

function readOne(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    if (stat.size > MAX_FILE_BYTES) {
      const text = fs.readFileSync(file, 'utf-8').slice(0, MAX_FILE_BYTES);
      return { path: file, name: path.basename(file), content: text, chars: text.length, truncated: true };
    }
    const text = fs.readFileSync(file, 'utf-8');
    return { path: file, name: path.basename(file), content: text, chars: text.length, truncated: false };
  } catch (e) {
    return null;
  }
}

// Explicit opt-in only. Unmarked rules, including inherited ones, always stay in the prompt.
function inlineReferences(text) {
  return text.replace(/^<!-- apicode:reference ([^\r\n]+?) -->\r?\n([\s\S]*?)^<!-- \/apicode:reference -->[ \t]*$/gm,
    (match, title, body) => body.includes('<!-- apicode:reference ') ? match :
      '【按需参考】' + title + '（涉及此主题时先用 read_file 读取本文件对应段落）');
}

/** 查找 rootDir 及其父目录里的 AGENTS.md / AGENT.md，由近到远返回 */
function findAgentsFiles(rootDir) {
  const out = [];
  if (!rootDir) return out;
  let dir = path.resolve(rootDir);
  const seen = new Set();
  for (let depth = 0; depth < 40; depth++) {
    let found = null;
    for (const name of AGENTS_FILE_NAMES) {
      const file = path.join(dir, name);
      const key = process.platform === 'win32' ? file.toLowerCase() : file;
      if (seen.has(key)) continue;
      seen.add(key);
      const rec = readOne(file);
      if (rec) { found = rec; break; }
    }
    if (found) out.push(found);
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return out;
}

/**
 * @returns {{files: Array<{path:string,name:string,content:string,chars:number}>, text: string, chars: number}}
 */
function loadAgentsMd(rootDir) {
  const files = findAgentsFiles(rootDir);
  const blocks = [];
  let total = 0;
  for (const f of files) {
    const header = `【项目规范 ${f.name}（${f.path}）】`;
    let body = inlineReferences(f.content).trim();
    if (!body) continue;
    if (total + body.length > MAX_TOTAL_CHARS) {
      body = body.slice(0, Math.max(0, MAX_TOTAL_CHARS - total)) + '\n... [AGENTS.md 总长超限，已截断]';
    }
    total += body.length;
    blocks.push(header + '\n' + body);
    if (total >= MAX_TOTAL_CHARS) break;
  }
  const text = blocks.join('\n\n');
  return { files, text, chars: text.length };
}

/** 拼到 system prompt 里的段落（没有文件时返回空串） */
function buildAgentsPrompt(agentsMd) {
  const text = typeof agentsMd === 'string' ? agentsMd.trim() : (agentsMd && agentsMd.text ? agentsMd.text.trim() : '');
  if (!text) return '';
  return `\n\n【项目规范（自动加载自 AGENTS.md）】\n以下是当前项目根目录及上级目录中的 AGENTS.md 规范条文，必须严格遵守（若与通用偏好冲突，以项目规范为准）：\n${text}`;
}

module.exports = {
  inlineReferences, AGENTS_FILE_NAMES,
  MAX_FILE_BYTES,
  MAX_TOTAL_CHARS,
  findAgentsFiles,
  loadAgentsMd,
  buildAgentsPrompt
};

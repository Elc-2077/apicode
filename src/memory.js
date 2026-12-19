/**
 * 分层记忆 / 跨会话长期记忆。
 *
 * 三层：
 *   1. 全局长期记忆：~/.api-usage-tracker/memory.md（所有项目共享）
 *   2. 项目长期记忆：<项目根>/.apicode/memory.md（随项目走，可提交到仓库）
 *   3. 会话摘要记忆：上下文压缩生成的摘要（由 context-compact 负责，不进这里）
 *
 * 长期记忆以 Markdown 列表保存，每条带时间戳。启动时自动拼进 system prompt（有长度上限）；
 * 模型可通过 remember 工具写入新条目，通过 memory_search 关键字检索。
 * 也可手动编辑文件，或用 /memory 命令查看。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_PROMPT_CHARS = 6000;
const MAX_ENTRY_CHARS = 2000;

function memoryPaths(rootDir) {
  return {
    global: path.join(os.homedir(), '.api-usage-tracker', 'memory.md'),
    project: path.join(rootDir || process.cwd(), '.apicode', 'memory.md')
  };
}

function readFileSafe(file) {
  try { return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''; } catch (e) { return ''; }
}

/** 读取两层长期记忆 */
function loadMemories(rootDir) {
  const paths = memoryPaths(rootDir);
  const globalText = readFileSafe(paths.global).trim();
  const projectText = readFileSafe(paths.project).trim();
  return { paths, global: globalText, project: projectText, chars: globalText.length + projectText.length };
}

/**
 * 追加一条长期记忆。
 * @param {string} text
 * @param {{scope?:'project'|'global', rootDir?:string, now?:number}} [opts]
 */
function appendMemory(text, opts = {}) {
  const entry = String(text == null ? '' : text).replace(/\r/g, '').trim();
  if (!entry) throw new Error('记忆内容不能为空');
  const scope = opts.scope === 'global' ? 'global' : 'project';
  const paths = memoryPaths(opts.rootDir);
  const file = scope === 'global' ? paths.global : paths.project;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const stamp = new Date(opts.now == null ? Date.now() : opts.now).toISOString().slice(0, 16).replace('T', ' ');
  const clipped = entry.length > MAX_ENTRY_CHARS ? entry.slice(0, MAX_ENTRY_CHARS) + '…' : entry;
  const line = `- [${stamp}] ${clipped.replace(/\n/g, '\n  ')}\n`;
  let prefix = '';
  if (!fs.existsSync(file)) prefix = `# apicode ${scope === 'global' ? '全局' : '项目'}记忆\n\n`;
  fs.appendFileSync(file, prefix + line, 'utf8');
  return { file, scope, line: line.trim() };
}

/** 在两层的条目中按关键字（不区分大小写）检索 */
function searchMemories(rootDir, query, limit = 20) {
  const q = String(query || '').trim().toLowerCase();
  const mem = loadMemories(rootDir);
  const rows = [];
  for (const [scope, text] of [['project', mem.project], ['global', mem.global]]) {
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line.startsWith('- ')) continue;
      if (q && !line.toLowerCase().includes(q)) continue;
      rows.push({ scope, text: line.slice(2) });
    }
  }
  // 项目级在前；各自取最新的（倒序）
  const seen = new Set();
  const out = [];
  for (const scope of ['project', 'global']) {
    const list = rows.filter(r => r.scope === scope).reverse();
    for (const r of list) {
      const key = r.text;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/** 拼 system prompt 里的记忆段落（无记忆时返回空串） */
function buildMemoryPrompt(mem) {
  if (!mem) return '';
  const parts = [];
  if (mem.project) parts.push('### 项目记忆（' + mem.paths.project + '）\n' + mem.project);
  if (mem.global) parts.push('### 全局记忆（' + mem.paths.global + '）\n' + mem.global);
  if (!parts.length) return '';
  let text = parts.join('\n\n');
  if (text.length > MAX_PROMPT_CHARS) text = text.slice(0, MAX_PROMPT_CHARS) + '\n...(记忆过长，已截断)';
  return `\n\n【长期记忆】以下是跨会话保存的用户偏好、约定与历史结论，回答与操作时应遵循；需要新增或更正时调用 remember 工具（scope=project 仅当前项目，scope=global 所有项目共享）：\n${text}`;
}

/**
 * 从文本中启发式提取「值得记住」的句子（自动记忆候选）：
 * 含「记住 / 以后都 / 永远 / 不要 / 必须 / 偏好 / 习惯 / remember / always / never」等指令性措辞的行。
 */
function extractMemoryCandidates(text) {
  const re = /(记住|以后都|以后请|永远|始终|不要|别再|必须|一律|偏好|习惯|默认用|remember|always|never|prefer|from now on)/i;
  const out = [];
  for (const raw of String(text == null ? '' : text).replace(/\r/g, '').split('\n')) {
    const line = raw.trim().replace(/^[-*•]\s*/, '');
    if (!line || line.length < 4 || line.length > 300) continue;
    if (!re.test(line)) continue;
    if (!out.includes(line)) out.push(line);
  }
  return out.slice(0, 5);
}

/** 处理输入框的 `# 记忆内容` 快捷写入：返回去掉前缀的文本；不是记忆输入时返回 null */
function parseHashMemory(input) {
  const s = String(input == null ? '' : input);
  const m = /^\s*#\s+(.+)$/s.exec(s);
  if (!m) return null;
  return m[1].trim();
}

module.exports = { memoryPaths, loadMemories, appendMemory, searchMemories, buildMemoryPrompt, extractMemoryCandidates, parseHashMemory, MAX_PROMPT_CHARS };

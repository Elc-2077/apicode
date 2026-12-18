/**
 * 扩展工具集（从 agent-tools.js 拆出，保持主文件聚焦核心文件工具）：
 *   - web_search / web_fetch        联网搜索与网页抓取
 *   - git_status / git_diff / git_log / git_blame / git_commit   Git 操作
 *   - task                           子 Agent（独立上下文，可并行）
 *   - todo_write                     任务清单
 *   - remember / memory_search       跨会话长期记忆
 *   - ast_edit                       AST 级结构化修改（JS/JSX）
 */

const fs = require('fs');
const path = require('path');
const { webSearch, webFetch, formatSearchResult, formatFetchResult } = require('./web-tools');
const git = require('./git-tools');
const { appendMemory, searchMemories } = require('./memory');
const astEdit = require('./ast-edit');
const { ensureBackup } = require('./backups');

const EXTRA_SCHEMAS = [
  {
    name: 'web_search',
    description: '搜索网页，返回标题、链接与摘要。用于查询最新文档、报错信息、API 用法等实时信息。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        limit: { type: 'integer', description: '返回结果数量（默认 8，最多 20）' }
      },
      required: ['query']
    }
  },
  {
    name: 'web_fetch',
    description: '抓取一个网页（http/https）并返回标题与纯文本正文（HTML 自动转纯文本，最多约 30000 字符）。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '网页地址' },
        max_chars: { type: 'integer', description: '正文最大字符数（可选）' }
      },
      required: ['url']
    }
  },
  {
    name: 'git_status',
    description: '查看当前 Git 仓库状态（分支与已修改/未跟踪文件）。',
    parameters: { type: 'object', properties: { cwd: { type: 'string', description: '仓库目录（默认项目根目录）' } }, required: [] }
  },
  {
    name: 'git_diff',
    description: '查看 Git 差异（默认工作区未暂存改动；staged=true 看已暂存；ref 可指定提交/分支；path 限定文件）。',
    parameters: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: '是否查看已暂存（--cached）的差异' },
        ref: { type: 'string', description: '对比的提交 / 分支（可选）' },
        path: { type: 'string', description: '限定文件或目录（可选）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: []
    }
  },
  {
    name: 'git_log',
    description: '查看 Git 提交历史（短哈希、日期、作者、标题）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多条数（默认 15）' },
        ref: { type: 'string', description: '分支 / 提交（可选）' },
        path: { type: 'string', description: '限定文件或目录（可选）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: []
    }
  },
  {
    name: 'git_blame',
    description: '查看文件每一行的最后修改提交与作者（可指定起止行）。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '文件路径' },
        start_line: { type: 'integer', description: '起始行（1 起，可选）' },
        end_line: { type: 'integer', description: '结束行（可选）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: ['file']
    }
  },
  {
    name: 'git_commit',
    description: '暂存全部改动（git add -A）并提交。危险操作，执行前需用户确认。',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '提交信息' },
        add_all: { type: 'boolean', description: '是否先 git add -A（默认 true）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: ['message']
    }
  },
  {
    name: 'task',
    description: '启动一个子 Agent 处理独立的子任务：拥有全新的上下文（看不到当前对话），只能看到你给的 prompt，完成后只返回最终结论。适合大范围调研、并行探索多个模块、互不依赖的子任务。description 是一句话概括（用于界面显示），prompt 要写清目标、范围、已知信息与期望输出。',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '子任务的一句话描述' },
        prompt: { type: 'string', description: '交给子 Agent 的完整任务说明' }
      },
      required: ['description', 'prompt']
    }
  },
  {
    name: 'todo_write',
    description: '创建或更新当前会话的任务清单（待办列表）。复杂任务开始前先列清单，执行中随时更新每一项状态，完成后再检查一遍。',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整任务清单（覆盖旧清单）',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '任务内容（祈使句）' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '状态' },
              activeForm: { type: 'string', description: '进行中的描述（可选）' }
            },
            required: ['content', 'status']
          }
        }
      },
      required: ['todos']
    }
  },
  {
    name: 'remember',
    description: '把一条值得跨会话保留的信息（用户偏好、项目约定、重要结论）写入长期记忆，下次启动自动注入上下文。scope=project 写入当前项目的 .apicode/memory.md；scope=global 写入全局记忆（所有项目共享）。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记住的内容（简洁、自包含）' },
        scope: { type: 'string', enum: ['project', 'global'], description: '记忆范围（默认 project）' }
      },
      required: ['text']
    }
  },
  {
    name: 'memory_search',
    description: '在项目记忆与全局记忆中按关键字检索已保存的长期记忆。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键字（留空返回最近的记忆）' },
        limit: { type: 'integer', description: '最多条数（默认 20）' }
      },
      required: []
    }
  },
  {
    name: 'ast_edit',
    description: 'AST 级结构化修改 JavaScript 文件：按符号名（函数 / 类 / 方法 / 变量）精确定位并整体替换、前后插入或删除，不会误伤注释和字符串里的同名文本。op=list 先列出符号；op=replace 替换符号声明（new_text 为完整新声明）；op=insert_after / insert_before 插入代码（text）；op=delete 删除声明。危险操作，需确认。TypeScript 类型语法不支持，请改用 edit_file。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        op: { type: 'string', enum: ['list', 'replace', 'insert_after', 'insert_before', 'delete'], description: '操作类型（默认 list）' },
        symbol: { type: 'string', description: '符号名（函数名 / 类名 / 方法名 / 变量名）' },
        kind: { type: 'string', description: '符号种类过滤：function / class / method / field / variable（可选）' },
        parent: { type: 'string', description: '所属类名（查找方法时可选）' },
        index: { type: 'integer', description: '同名符号的第几个（从 0 起，可选）' },
        new_text: { type: 'string', description: 'replace 时的完整新声明代码' },
        text: { type: 'string', description: 'insert_after / insert_before 时插入的代码' }
      },
      required: ['path']
    }
  }
];

const EXTRA_DANGEROUS = new Set(['git_commit', 'ast_edit']);

function formatTodos(todos) {
  if (!todos.length) return '(任务清单为空)';
  const mark = { pending: '[ ]', in_progress: '[>]', completed: '[x]' };
  const done = todos.filter(t => t.status === 'completed').length;
  return `任务清单（${done}/${todos.length} 完成）：\n` + todos.map((t, i) => `  ${i + 1}. ${mark[t.status] || '[ ]'} ${t.content}${t.status === 'in_progress' && t.activeForm ? '（' + t.activeForm + '）' : ''}`).join('\n');
}

function normalizeTodos(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw) continue;
    const content = String(raw.content == null ? '' : raw.content).trim();
    if (!content) continue;
    let status = String(raw.status || 'pending').toLowerCase();
    if (!['pending', 'in_progress', 'completed'].includes(status)) status = 'pending';
    const t = { content, status };
    if (raw.activeForm) t.activeForm = String(raw.activeForm);
    out.push(t);
  }
  return out;
}

/**
 * 执行扩展工具。返回 string；不是扩展工具时返回 null。
 */
async function runExtraTool(name, args, ctx = {}) {
  args = args && typeof args === 'object' ? args : {};
  const rootDir = ctx.rootDir || process.cwd();
  const resolve = (p) => path.resolve(rootDir, p || '.');

  switch (name) {
    case 'web_search': {
      const r = await webSearch(args.query, { limit: args.limit });
      return formatSearchResult(r);
    }
    case 'web_fetch': {
      const r = await webFetch(args.url, { maxChars: args.max_chars });
      return formatFetchResult(r);
    }
    case 'git_status': {
      const r = await git.gitStatus(args.cwd ? resolve(args.cwd) : rootDir);
      return r.ok ? r.text : `❌ git status 失败：${r.error}`;
    }
    case 'git_diff': {
      const r = await git.gitDiff(args.cwd ? resolve(args.cwd) : rootDir, { staged: args.staged, ref: args.ref, path: args.path });
      if (!r.ok) return `❌ git diff 失败：${r.error}`;
      const max = 30000;
      return r.text.length > max ? r.text.slice(0, max) + `\n... [diff 过长，已截断，共 ${r.text.length} 字符]` : r.text;
    }
    case 'git_log': {
      const r = await git.gitLog(args.cwd ? resolve(args.cwd) : rootDir, { limit: args.limit, ref: args.ref, path: args.path });
      return r.ok ? r.text : `❌ git log 失败：${r.error}`;
    }
    case 'git_blame': {
      const r = await git.gitBlame(args.cwd ? resolve(args.cwd) : rootDir, { file: args.file, startLine: args.start_line, endLine: args.end_line });
      if (!r.ok) return `❌ git blame 失败：${r.error}`;
      const max = 30000;
      return r.text.length > max ? r.text.slice(0, max) + `\n... [已截断]` : r.text;
    }
    case 'git_commit': {
      const r = await git.gitCommit(args.cwd ? resolve(args.cwd) : rootDir, { message: args.message, addAll: args.add_all !== false });
      return r.ok ? `✅ 已提交：\n${r.text}` : `❌ git commit 失败：${r.error}`;
    }
    case 'task': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（task 工具不可用）。';
      try {
        const out = await ctx.runSubagent({ description: args.description || '子任务', prompt: String(args.prompt || '') });
        return out == null ? '（子 Agent 未返回内容）' : String(out);
      } catch (e) {
        return `❌ 子 Agent 执行失败：${e && e.message ? e.message : e}`;
      }
    }
    case 'todo_write': {
      const todos = normalizeTodos(args.todos);
      if (ctx.sessionState) ctx.sessionState.todos = todos;
      if (Array.isArray(ctx.todos)) { ctx.todos.length = 0; ctx.todos.push(...todos); }
      return formatTodos(todos) + '\n\n（清单已更新）';
    }
    case 'remember': {
      const r = appendMemory(args.text, { scope: args.scope === 'global' ? 'global' : 'project', rootDir });
      if (ctx.sessionState) {
        if (!Array.isArray(ctx.sessionState.memoryNotes)) ctx.sessionState.memoryNotes = [];
        ctx.sessionState.memoryNotes.push({ scope: r.scope, text: String(args.text).trim() });
      }
      return `✅ 已记住（${r.scope === 'global' ? '全局' : '项目'}记忆）：${r.file}`;
    }
    case 'memory_search': {
      const rows = searchMemories(rootDir, args.query, args.limit);
      if (!rows.length) return args.query ? `未找到与「${args.query}」相关的记忆。` : '记忆为空。';
      return rows.map((r, i) => `${i + 1}. [${r.scope === 'global' ? '全局' : '项目'}] ${r.text}`).join('\n');
    }
    case 'ast_edit': {
      const p = resolve(args.path);
      const code = fs.readFileSync(p, 'utf-8');
      const res = astEdit.applyOp(code, args);
      if (res.code !== code) {
        if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
        fs.writeFileSync(p, res.code, 'utf-8');
        if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
      }
      return `✅ ${res.message}${res.code !== code ? '（原文件已备份，/rollback 可回滚）' : ''}`;
    }
    default:
      return null;
  }
}

module.exports = { EXTRA_SCHEMAS, EXTRA_DANGEROUS, runExtraTool, formatTodos, normalizeTodos };

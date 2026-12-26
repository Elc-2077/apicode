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
const { applyUnifiedDiff, unifiedDiff } = require('./diff');
const { collectDiagnostics } = require('./lsp-client');
const video = require('./video');
const symbolIndex = require('./symbol-index');
const codeIndex = require('./code-index');
const browser = require('./browser');
const computer = require('./computer');
const repoMap = require('./repo-map');
const vectorIndex = require('./vector-index');
const notebook = require('./notebook');
const voice = require('./voice');
const orchestrator = require('./orchestrator');
const visual = require('./visual-regression');
const { createWorktree } = require('./checkpoints');

const { EXTRA_SCHEMAS, EXTRA_DANGEROUS } = require('./tools-extra-schemas');
const { runBrowserComputerTool } = require('./tools-extra-browser');

let _codeIndexCache = { rootDir: '', at: 0, index: null };
/** 同一轮里多次调用 AST 工具时复用索引（1.5 秒内不重复扫描；文件变更靠 mtime 缓存兜底） */
function getCodeIndex(ctx, rootDir) {
  const now = Date.now();
  if (_codeIndexCache.index && _codeIndexCache.rootDir === rootDir && now - _codeIndexCache.at < 1500) return _codeIndexCache.index;
  const index = codeIndex.buildCodeIndex(rootDir, { cacheDir: ctx && ctx.cacheDir });
  _codeIndexCache = { rootDir, at: now, index };
  return index;
}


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

  // 浏览器 / 电脑控制类工具已拆到 tools-extra-browser.js
  if (name === 'browser_flow') return (await require('./browser-flow').runFlow(args,ctx)).text;
  if (name === 'browser_review') return require('./layout-review').review(args, ctx);
  if (name.startsWith('browser_') || name.startsWith('computer_')) {
    return runBrowserComputerTool(name, args);
  }

  switch (name) {
    case 'ask_user': {
      if (!ctx.askUser) return '当前无交互输入，请在最终回复中提出问题，不要假定用户回答。';
      const clean = v => String(v || '').replace(/[\x00-\x1f\x7f-\x9f]/g,' ').trim();
      const question = clean(args.question).slice(0, 500);
      if (!question) return '❌ 需要明确的问题';
      const options = Array.isArray(args.options) ? args.options.slice(0, 6).map(v => clean(v).slice(0,120)).filter(Boolean) : [];
      const answer = await ctx.askUser({ question, options });
      return answer ? '用户回答：' + answer : '用户未作答，请暂停当前决定。';
    }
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
        const taskReq = { description: args.description || '子任务', prompt: String(args.prompt || '') };
        if (args.subagent_type) taskReq.subagent_type = args.subagent_type;
        if (args.background === true) taskReq.background = true;
        if (args.cwd) taskReq.cwd = String(args.cwd);
        if (Number(args.timeout_sec) > 0) taskReq.timeout_sec = Number(args.timeout_sec);
        if (Number.isFinite(Number(args.priority))) taskReq.priority = Number(args.priority);
        const out = await ctx.runSubagent(taskReq);
        return out == null ? '（子 Agent 未返回内容）' : String(out);
      } catch (e) {
        return `❌ 子 Agent 执行失败：${e && e.message ? e.message : e}`;
      }
    }
    case 'parallel_tasks': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（parallel_tasks 工具不可用）。';
      const list = Array.isArray(args.tasks) ? args.tasks : [];
      if (!list.length) return '❌ tasks 不能为空。';
      const perTaskMax = Number(args.max_result_chars) > 0 ? Math.floor(Number(args.max_result_chars)) : 4000;
      const clipResult = (s) => {
        const str = String(s == null ? '' : s);
        return str.length > perTaskMax ? str.slice(0, perTaskMax) + `\n... [子任务结果过长已截断，原长 ${str.length} 字符]` : str;
      };
      const outcomes = await Promise.all(list.map(async (t, i) => {
        const desc = (t && t.description) || `子任务 ${i + 1}`;
        const retries = Math.max(0, Math.min(5, Number.isFinite(Number(t && t.retries)) ? Math.floor(Number(t.retries)) : 0));
        const req = { description: desc, prompt: String((t && t.prompt) || ''), subagent_type: t && t.subagent_type };
        if (Number(t && t.timeout_sec) > 0) req.timeout_sec = Number(t.timeout_sec);
        let lastErr = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
          try {
            const out = await ctx.runSubagent(req);
            if (/^❌/.test(String(out))) throw new Error(String(out));
            return { i, desc, ok: true, text: clipResult(out == null ? '（未返回内容）' : out), attempts: attempt + 1 };
          } catch (e) {
            lastErr = e;
          }
        }
        return { i, desc, ok: false, text: `❌ 失败：${lastErr && lastErr.message ? lastErr.message : lastErr}`, attempts: retries + 1 };
      }));
      const okCount = outcomes.filter(o => o.ok).length;
      const failCount = outcomes.length - okCount;
      const blocks = outcomes.map(o => `### ${o.i + 1}. ${o.desc}${o.ok ? (o.attempts > 1 ? `（第 ${o.attempts} 次尝试成功）` : '') : ' ❌'}\n${o.text}`);
      const head = failCount
        ? `并行子 Agent 全部完成（${list.length} 个，成功 ${okCount} / 失败 ${failCount}）：`
        : `并行子 Agent 全部完成（${list.length} 个）：`;
      return `${head}\n\n` + blocks.join('\n\n');
    }
    case 'task_status': {
      const jobs = ctx.subagentJobs;
      if (!jobs || typeof jobs.values !== 'function') return '没有后台子 Agent 任务。';
      const fmt = (j) => {
        const bits = [`${j.id} [${j.status}] ${j.description}（启动于 ${new Date(j.startedAt).toISOString()}）`];
        if (j.status === 'running' && j.progress) {
          bits.push(`进度：已调用工具 ${j.progress.toolCalls || 0} 次，最近：${j.progress.lastTool || '（无）'}`);
        }
        if (j.tokens && (j.tokens.total || j.tokens.input || j.tokens.output)) bits.push(`tokens：in ${j.tokens.input || 0} / out ${j.tokens.output || 0}`);
        if (j.timeoutSec) bits.push(`超时：${j.timeoutSec}s`);
        if (j.error) bits.push(`错误：${j.error}`);
        return bits.join(' · ') + (j.result ? '\n' + String(j.result).slice(0, 4000) : '');
      };
      const sched = typeof ctx.schedulerStats === 'function' ? ctx.schedulerStats() : null;
      const schedLine = sched ? `调度器：运行 ${sched.running}/${sched.limit} · 排队 ${sched.queued}${sched.queuedLabels && sched.queuedLabels.length ? '（' + sched.queuedLabels.join('、') + '）' : ''} · 已完成 ${sched.completed}` : '';
      if (args.id) {
        const j = jobs.get(String(args.id));
        return j ? fmt(j) : `未找到后台任务：${args.id}`;
      }
      const all = Array.from(jobs.values());
      if (!all.length) return '没有后台子 Agent 任务。';
      return (schedLine ? schedLine + '\n\n' : '') + all.map(fmt).join('\n\n');
    }
    case 'task_cancel': {
      if (typeof ctx.cancelSubagent !== 'function') return '❌ 当前环境不支持取消后台子 Agent。';
      return ctx.cancelSubagent(String(args.id || ''));
    }
    case 'worktree': {
      const sw = require('./subagent-worktree');
      const action = String(args.action || 'list');
      if (action === 'list') {
        const list = sw.listPendingWorktrees().filter(w => path.resolve(w.rootDir) === path.resolve(rootDir));
        if (!list.length) return '没有待验收的 worktree 改动。';
        return '待验收的 worktree 改动：\n' + list.map(w => `- ${w.id} · ${w.description || ''} · 分支 ${w.branch} · ${(w.files || []).length} 个文件${w.files && w.files.length ? '（' + w.files.slice(0, 8).join(', ') + (w.files.length > 8 ? ' …' : '') + '）' : ''}`).join('\n');
      }
      const id = String(args.id || '');
      const rec = sw.getPendingWorktree(id);
      if (!rec || path.resolve(rec.rootDir) !== path.resolve(rootDir)) return `❌ 未找到待验收的 worktree：${id || '（缺少 id）'}`;
      if (action === 'diff') {
        const diff = sw.worktreeDiff({ path: rec.path, base: rec.base });
        if (!diff.trim()) return '（该 worktree 没有改动）';
        const max = 20000;
        return diff.length > max ? diff.slice(0, max) + `\n... [diff 过长已截断，原长 ${diff.length} 字符]` : diff;
      }
      if (action === 'accept') {
        const r = sw.acceptSubagentWorktree({ path: rec.path, base: rec.base, rootDir: rec.rootDir });
        if (!r.ok) return `❌ 合并失败（可能存在冲突，请查看 diff 后手动处理）：${r.error || ''}\n改动仍在 ${rec.path}（分支 ${rec.branch}）。`;
        if (ctx.noteEditedFiles) ctx.noteEditedFiles(r.files);
        sw.removeWorktreeFiles(rec);
        sw.removePendingWorktree(id);
        ctx.onReviewClosed?.(id);
        return `✅ 已把 worktree ${id} 的改动合并进主工作区（${r.files.length} 个文件：${r.files.join(', ')}）。改动尚未提交，请验收（测试 / 构建）后统一 git_commit。`;
      }
      if (action === 'discard') {
        sw.removeWorktreeFiles(rec);
        sw.removePendingWorktree(id);
        ctx.onReviewClosed?.(id);
        return `✅ 已丢弃并删除 worktree ${id}（分支 ${rec.branch}）。`;
      }
      return `❌ 未知的 worktree 操作：${action}（支持 list / diff / accept / discard）`;
    }
    case 'run_workflow': {
      const wf = require('./workflow');
      const action = String(args.action || 'run');
      if (action === 'list') {
        const list = wf.listWorkflows(rootDir);
        if (!list.length) return '当前项目没有定义工作流。可在 .apicode/workflows/<name>.json 或 .js 中定义（步骤类型：command / prompt / fanout / foreach / aggregate / gate）。';
        return '可用工作流：\n' + list.map(w => `- ${w.name}${w.description ? '：' + w.description : ''}（${(w.steps || []).length} 步${w.file ? '，' + w.file : ''}）`).join('\n');
      }
      const name = String(args.name || '');
      if (!name) return '❌ 缺少工作流名称 name（可用 action="list" 查看）。';
      const spec = wf.loadWorkflow(name, rootDir);
      if (!spec) {
        const names = wf.listWorkflows(rootDir).map(w => w.name);
        return `❌ 未找到工作流「${name}」。${names.length ? '可用：' + names.join(', ') : '项目里还没有 .apicode/workflows/*.json|js。'}`;
      }
      const vars = (args.vars && typeof args.vars === 'object') ? args.vars : {};
      const res = await wf.runWorkflow(spec, {
        runSubagent: ctx.runSubagent, rootDir, vars,
        onNotice: (n) => { if (typeof ctx.onNotice === 'function') ctx.onNotice(n); },
        signal: ctx.signal
      });
      return wf.formatWorkflowResult(res);
    }
    case 'apply_patch': {
      const p = resolve(args.path);
      let old;
      try { old = fs.readFileSync(p, 'utf-8'); } catch (e) { return `❌ 读取文件失败：${e.message}`; }
      const r = applyUnifiedDiff(old, args.patch);
      if (!r.ok) return `❌ 补丁应用失败：${r.error}（文件未改动）`;
      if (r.content === old.replace(/\r\n/g, '\n')) return '（补丁无实际改动）';
      if (ctx.checkpoints && typeof ctx.checkpoints.snapshotFile === 'function') { try { ctx.checkpoints.snapshotFile(p); } catch (e) { /* ignore */ } }
      if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
      fs.writeFileSync(p, r.content, 'utf-8');
      if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
      if (Array.isArray(ctx._diffs)) { try { const d = unifiedDiff(old.replace(/\r\n/g, '\n'), r.content, { label: path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p), maxLines: 400 }); if (d) ctx._diffs.push({ path: path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p), diff: d, absPath: p, oldText: old.replace(/\r\n/g, '\n'), newText: r.content }); } catch (e) { /* ignore */ } }
      return `✅ 已应用补丁到 ${p}（原文件已备份，/rollback 可回滚）\n${unifiedDiff(old, r.content, { label: path.basename(p), maxLines: 80 })}`;
    }
    case 'notebook_edit': {
      const p = resolve(args.path);
      const oldRaw = (() => { try { return fs.readFileSync(p, 'utf-8'); } catch (e) { return ''; } })();
      let nb;
      try { nb = JSON.parse(oldRaw); } catch (e) { return `❌ 读取或解析 Notebook 失败：${e.message}`; }
      if (!Array.isArray(nb.cells)) nb.cells = [];
      const mode = String(args.mode || 'replace');
      const toSource = (text) => { const lines = String(text == null ? '' : text).split('\n'); return lines.map((l, i) => i < lines.length - 1 ? l + '\n' : l); };
      const idx = Number.isInteger(args.cell) ? args.cell : -1;
      const needIdx = mode === 'replace' || mode === 'insert_after' || mode === 'delete';
      if (needIdx && (idx < 0 || idx >= nb.cells.length)) return `❌ 单元格下标越界：${args.cell}（共 ${nb.cells.length} 个单元格）`;
      let summary = '';
      if (mode === 'delete') {
        nb.cells.splice(idx, 1);
        summary = `已删除单元格 #${idx}（剩余 ${nb.cells.length} 个）`;
      } else {
        if (args.source === undefined) return '❌ 缺少 source 参数。';
        const src = toSource(args.source);
        const newCell = (type) => ({ cell_type: type || args.cell_type || 'code', metadata: {}, source: src, ...(String(type || args.cell_type || 'code') === 'code' ? { outputs: [], execution_count: null } : {}) });
        if (mode === 'replace') { nb.cells[idx].source = src; summary = `已替换单元格 #${idx} 的源码`; }
        else if (mode === 'insert_after') { nb.cells.splice(idx + 1, 0, newCell()); summary = `已在单元格 #${idx} 后插入新单元格（共 ${nb.cells.length} 个）`; }
        else if (mode === 'append') { nb.cells.push(newCell()); summary = `已追加新单元格（共 ${nb.cells.length} 个）`; }
        else return `❌ 未知 mode：${mode}`;
      }
      if (ctx.checkpoints && typeof ctx.checkpoints.snapshotFile === 'function') { try { ctx.checkpoints.snapshotFile(p); } catch (e) { /* ignore */ } }
      if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
      const nbText = JSON.stringify(nb, null, 1) + '\n';
      fs.writeFileSync(p, nbText, 'utf-8');
      if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
      if (Array.isArray(ctx._diffs)) { try { const label = path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p); const d = unifiedDiff(oldRaw.replace(/\r\n/g, '\n'), nbText, { label, maxLines: 400 }); if (d) ctx._diffs.push({ path: label, diff: d, absPath: p, oldText: oldRaw.replace(/\r\n/g, '\n'), newText: nbText }); } catch (e) { /* ignore */ } }
      return `✅ ${summary}（原文件已备份，/rollback 可回滚）`;
    }
    case 'diagnostics': {
      const p = resolve(args.path);
      if (typeof ctx.runDiagnostics === 'function') return await ctx.runDiagnostics(p);
      const cfg = ctx.lspConfig || (ctx.config && ctx.config.lsp) || {};
      const r = await collectDiagnostics({ file: p, rootDir, config: cfg });
      if (r.skipped) return '未配置 LSP 语言服务器（config.json 的 lsp.servers），无法收集诊断。';
      if (!r.ok) return `❌ 诊断失败：${r.error}`;
      return r.text || `✅ ${p} 无诊断问题。`;
    }
    case 'video_frames': {
      const p = resolve(args.path);
      const r = await video.extractFramesAsync(p, { count: args.count, timestamps: args.timestamps, format: args.format, ffmpeg: ctx.config && ctx.config.video && ctx.config.video.ffmpeg });
      return video.formatFramesResult(r);
    }
    case 'search_symbols': {
      const r = symbolIndex.searchSymbols({ query: args.query, rootDir, path: args.path, kind: args.kind, lang: args.lang, exact: args.exact, limit: args.limit });
      return symbolIndex.formatSymbols(r, rootDir);
    }
    case 'repo_map': {
      const map = repoMap.buildRepoMap(rootDir, { force: args.refresh === true, cacheDir: ctx.cacheDir });
      const limit = Math.max(500, Math.min(20000, Number(args.max_chars) || 6000));
      const overview = require('./architecture').describe(map, args.focus, Math.floor(limit * 0.55));
      return (overview + '\n' + repoMap.renderRepoMap(map, { focus: args.focus, maxChars: limit - overview.length })).slice(0,limit);
    }
    case 'search_code': {
      const budget = Math.max(200, Math.min(20000,Number(args.max_chars)||6000));
      const mode = args.mode === 'vector' || args.mode === 'keyword' ? args.mode : 'auto';
      if (mode !== 'keyword') {
        const vopts = { limit: args.limit, cacheDir: ctx.cacheDir, refresh: args.refresh === true, config: ctx.config };
        try {
          const vr = await vectorIndex.searchVector(rootDir, args.query, vopts);
          if (vr.ok && vr.results && vr.results.length) return vectorIndex.formatVectorResults(vr).slice(0,budget);
          if (vr.ok) {
            // 向量没有命中：auto 模式回退关键字检索补充
            const r = repoMap.searchCode(rootDir, args.query, { limit: args.limit, cacheDir: ctx.cacheDir, refresh: args.refresh === true });
            const text = repoMap.formatSearchCode(r,budget);
            return `语义向量检索未命中，已回退关键字检索（TF-IDF）：\n${text}`;
          }
          if (mode === 'vector') {
            const why = vr.reason === 'no-api-key' || vr.reason === 'disabled'
              ? '未配置 embedding（可在 config.json 设置 embeddings.apiKey/baseUrl/model，或环境变量 APICODE_EMBEDDINGS_API_KEY）'
              : `${vr.reason || '不可用'}${vr.error ? ': ' + vr.error : ''}`;
            return `❌ 语义向量检索不可用：${why}`;
          }
        } catch (e) {
          if (mode === 'vector') return `❌ 语义向量检索失败：${String(e && e.message || e)}`;
        }
      }
      const r = repoMap.searchCode(rootDir, args.query, { limit: args.limit, cacheDir: ctx.cacheDir, refresh: args.refresh === true });
      const text = repoMap.formatSearchCode(r,budget);
      if (mode !== 'keyword' && !vectorIndex.resolveEmbeddingConfig(ctx.config).available) {
        return text + '\n（提示：未配置 embeddings，当前为 TF-IDF 词袋检索；配置后可启用语义向量索引）';
      }
      return text;
    }
    case 'vector_index': {
      const action = args.action || 'status';
      const cacheOpts = { cacheDir: ctx.cacheDir };
      if (action === 'clear') {
        const file = vectorIndex.indexFileFor(rootDir, cacheOpts);
        let removed = false;
        try { if (fs.existsSync(file)) { fs.unlinkSync(file); removed = true; } } catch (e) {}
        return removed ? `已清空向量索引缓存：${file}` : `没有可清空的向量索引缓存（${file}）`;
      }
      const cfg = vectorIndex.resolveEmbeddingConfig(ctx.config);
      if (action === 'build') {
        if (!cfg.available) return `❌ 无法建立向量索引：${cfg.reason === 'disabled' ? 'embeddings.enabled=false' : '未配置 embedding（config.json 的 embeddings.apiKey/baseUrl/model 或环境变量 APICODE_EMBEDDINGS_API_KEY）'}`;
        const info = await vectorIndex.updateVectorIndex(rootDir, {
          cacheDir: ctx.cacheDir,
          config: ctx.config,
          refresh: args.refresh === true,
          maxChunksPerRun: args.max_chunks
        });
        if (!info.ok && !info.chunks && info.failed) return `❌ 建立向量索引失败：${info.error || info.reason}`;
        return `向量索引已${args.refresh ? '重建' : '更新'}：模型 ${info.model}，${info.files} 个文件 / ${info.chunks} 个块（本次新嵌入 ${info.embeddedChunks}，复用 ${info.reusedChunks}${info.pending ? `，仍有 ${info.pending} 个块待下次继续` : ''}${info.failed ? `，失败 ${info.failed} 个块` : ''}）`;
      }
      const idx = vectorIndex.loadIndex(rootDir, cacheOpts);
      const configured = cfg.available ? `已配置（模型 ${cfg.model}，端点 ${cfg.baseUrl}）` : `未配置（${cfg.reason}）`;
      if (!idx) return `向量索引：尚未建立。embedding 配置：${configured}。可用 vector_index action=build 或 search_code 自动建立。`;
      return `向量索引：模型 ${idx.model}，维度 ${idx.dimensions}，${idx.entries.length} 个块，更新于 ${new Date(idx.updatedAt).toLocaleString()}。embedding 配置：${configured}。`;
    }
    case 'file_outline': {
      const idx = getCodeIndex(ctx, rootDir);
      const p = resolve(args.path);
      const rel = path.relative(rootDir, p) || args.path;
      return codeIndex.formatOutline(codeIndex.fileOutline(idx, rel, { locals: args.locals === true }));
    }
    case 'find_definition': {
      const idx = getCodeIndex(ctx, rootDir);
      return codeIndex.formatDefinitions(codeIndex.findDefinitions(idx, args.name, { kind: args.kind, exact: args.exact !== false, limit: args.limit }));
    }
    case 'find_references': {
      const idx = getCodeIndex(ctx, rootDir);
      return codeIndex.formatReferences(codeIndex.findReferences(idx, args.name, { kind: args.kind, skipMembers: args.skip_members === true, limit: args.limit }));
    }
    case 'call_graph': {
      const idx = getCodeIndex(ctx, rootDir);
      return codeIndex.formatCallGraph(codeIndex.callGraph(idx, args.name, { direction: args.direction, depth: args.depth, limit: args.limit }));
    }
    case 'notebook_execute': {
      const p = resolve(args.path);
      if (ctx.checkpoints && typeof ctx.checkpoints.snapshotFile === 'function') { try { ctx.checkpoints.snapshotFile(p); } catch (e) { /* ignore */ } }
      if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
      const r = notebook.executeNotebook(p, { timeout: args.timeout, kernel: args.kernel });
      if (!r.ok) return `❌ Notebook 执行失败：${r.error}`;
      if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
      return `✅ 已执行 ${p}（输出已写回文件，原文件已备份）\n${r.text}`;
    }
    case 'transcribe_audio': {
      const p = resolve(args.path);
      let r;
      if (typeof ctx.transcribe === 'function') r = await ctx.transcribe(p, { language: args.language, prompt: args.prompt });
      else r = await voice.transcribeFile(p, { config: ctx.config, language: args.language, prompt: args.prompt });
      if (!r || !r.ok) return `❌ 音频转写失败：${(r && r.error) || '未知错误'}`;
      return `🎙 转写结果（${r.model || voice.DEFAULT_MODEL}）：\n${r.text || '（空）'}`;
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
        if (Array.isArray(ctx._diffs)) { try { const label = path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p); const d = unifiedDiff(code.replace(/\r\n/g, '\n'), res.code, { label, maxLines: 400 }); if (d) ctx._diffs.push({ path: label, diff: d, absPath: p, oldText: code.replace(/\r\n/g, '\n'), newText: res.code }); } catch (e) { /* ignore */ } }
      }
      return `✅ ${res.message}${res.code !== code ? '（原文件已备份，/rollback 可回滚）' : ''}`;
    }
    case 'orchestrate': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（orchestrate 工具不可用）。';
      const deps = {
        concurrency: args.concurrency,
        retries: args.retries,
        persistDir: rootDir,
        runStep: async (step, c) => {
          const out = await ctx.runSubagent({ description: step.description || step.name || step.id, prompt: c.prompt, subagent_type: step.subagent_type, cwd: c.workdir || undefined });
          const text = out == null ? '' : String(out);
          // 子 Agent 返回以 ❌ 开头视为失败，触发重试 / 失败处理
          if (/^❌/.test(text.trim())) return { ok: false, output: text, error: text.trim() };
          return { ok: true, output: text };
        },
        withWorktree: async (step, invoke) => {
          let wt;
          try { wt = createWorktree(rootDir, `orch-${step.id}`); } catch (e) { return { ok: false, output: '', error: `创建 worktree 失败：${e && e.message ? e.message : e}` }; }
          let r;
          try { r = await invoke(wt.path); } catch (e) { r = { ok: false, output: '', error: String(e && e.message || e) }; }
          if (r && typeof r === 'object' && r.ok === false) { try { wt.remove(true); } catch (e) { /* ignore */ } return r; }
          const text = r && typeof r === 'object' ? String(r.output || '') : String(r == null ? '' : r);
          return { ok: true, output: text + `\n\n[worktree] 分支 ${wt.branch} · 目录 ${wt.path}` + '\n[worktree] 改动已保留在独立 worktree 中，确认后可自行合并或删除（git worktree remove）。', workdir: wt.path, branch: wt.branch };
        }
      };
      if (args.signal && typeof args.signal === 'object') deps.signal = args.signal;
      if (ctx.signal) deps.signal = ctx.signal;
      if (typeof ctx.onOrchestrateEvent === 'function') deps.onEvent = ctx.onOrchestrateEvent;
      try {
        const r = await orchestrator.runOrchestration({ goal: args.goal, concurrency: args.concurrency, retries: args.retries, steps: args.steps }, deps);
        if (r.status === 'invalid') return `❌ 编排定义无效：${r.error}`;
        return r.report + (r.stateFile ? `\n\n状态文件：${r.stateFile}` : '');
      } catch (e) {
        return `❌ 编排执行异常：${e && e.message ? e.message : e}`;
      }
    }
    case 'visual_check': {
      const name = args.name || 'snapshot';
      const r = await visual.checkPageVisual({
        rootDir, name, url: args.url, file: args.file, selector: args.selector,
        fullPage: args.full_page === true, threshold: args.threshold, pixelThreshold: args.pixel_threshold, update: args.update === true
      });
      r.name = name;
      return visual.formatVisualResult(r);
    }
    case 'visual_approve': {
      const r = visual.approveVisual(rootDir, args.name || 'snapshot');
      return r.ok ? `✅ 已批准视觉基线：${r.baseline}（${r.width}x${r.height}）` : `❌ ${r.error}`;
    }
    case 'code_review': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（code_review 不可用）。';
      try {
        const qualityGate = require('./quality-gate');
        let files = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : [];
        if (!files.length) {
          const st = await git.gitExec(['status', '--porcelain'], rootDir);
          if (st.ok) {
            files = st.stdout.split('\n').map(l => l.slice(3).trim()).filter(Boolean)
              .map(f => f.replace(/^.* -> /, '').replace(/^"(.*)"$/, '$1'));
          }
        }
        files = Array.from(new Set(files)).slice(0, 30);
        let diff = '';
        try {
          const d1 = await git.gitDiff(rootDir, { ref: args.base || undefined });
          if (d1.ok && d1.text && d1.text !== '(没有差异)') diff = String(d1.text).slice(0, 12000);
          if (!args.base) {
            const d2 = await git.gitDiff(rootDir, { staged: true });
            if (d2.ok && d2.text && d2.text !== '(没有差异)') diff += (diff ? '\n' : '') + String(d2.text).slice(0, 4000);
          }
        } catch (e) { /* git 不可用时仍可基于文件列表评审 */ }
        if (!files.length && !diff) return '❌ 没有检测到改动文件，请传入 files 或先修改文件再评审。';
        const findings = qualityGate.scanChangedFiles(rootDir, files);
        const prompt = qualityGate.buildReviewPrompt({ files, diff, findings, focus: args.focus });
        const req = { description: '代码评审', prompt, allowedTools: qualityGate.REVIEW_TOOLS.slice() };
        if (Number(args.timeout_sec) > 0) req.timeout_sec = Number(args.timeout_sec);
        const out = await ctx.runSubagent(req);
        const head = findings.length
          ? `静态扫描发现 ${findings.length} 处疑似问题：\n` + findings.map(f => `- ${f}`).join('\n') + '\n\n'
          : '';
        return head + '【代码评审结果】\n' + (out == null ? '（评审子 Agent 未返回内容）' : String(out));
      } catch (e) {
        return `❌ 代码评审失败：${e && e.message ? e.message : e}`;
      }
    }
    default:
      return null;
  }
}

module.exports = { EXTRA_SCHEMAS, EXTRA_DANGEROUS, runExtraTool, formatTodos, normalizeTodos };

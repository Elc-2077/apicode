/**
 * 基准测试 / 自检（apicode bench）：
 *
 *   apicode bench            离线自检（默认，不联网）：逐项验证核心链路是否工作正常
 *   apicode bench --live     在线评测：用当前配置的模型跑一组真实编码任务（工具调用 / 读写文件 / 多步推理），
 *                            输出通过率、token 消耗与耗时；可用 --tasks <file.json> 自定义任务
 *   apicode bench --json     输出 JSON（便于 CI 或脚本消费）
 *
 * 离线项覆盖：diff 补丁、沙箱、符号索引、模型路由、记忆向量、hooks、工具 schema、仓库地图、
 * 子 Agent 任务持久化、终端图片协议、Notebook 输出解析、音频配置解析、提示缓存 key。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function timeIt(fn) {
  const t0 = Date.now();
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.then(v => ({ ok: !!v, detail: typeof v === 'string' ? v : '', ms: Date.now() - t0 }), e => ({ ok: false, detail: String(e && e.message || e), ms: Date.now() - t0 }));
    return { ok: !!r, detail: typeof r === 'string' ? r : '', ms: Date.now() - t0 };
  } catch (e) { return { ok: false, detail: String(e && e.message || e), ms: Date.now() - t0 }; }
}

async function runOfflineBench(opts = {}) {
  const results = [];
  const add = async (name, fn) => { const r = await timeIt(fn); results.push({ name, ok: !!r.ok, detail: r.detail || '', ms: r.ms }); };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-bench-'));
  try {
    await add('diff: unifiedDiff → applyUnifiedDiff 往返', () => {
      const { unifiedDiff, applyUnifiedDiff } = require('./diff');
      const a = 'line1\nline2\nline3\n';
      const b = 'line1\nLINE2\nline3\nline4\n';
      const patch = unifiedDiff(a, b, { label: 'f.txt' });
      const r = applyUnifiedDiff(a, patch);
      return r.ok && r.content === b;
    });
    await add('sandbox: 危险命令拦截 + 安全命令放行', () => {
      const sb = require('./sandbox');
      const s = sb.createSandbox({ mode: 'soft', rootDir: tmp });
      return sb.isDangerousCommand('rm -rf /').dangerous === true && sb.isDangerousCommand('npm test').dangerous === false && s.kind === 'soft';
    });
    await add('symbol-index: 函数/类提取', () => {
      const si = require('./symbol-index');
      const syms = si.extractSymbolsFromText('export function foo() {}\nclass Bar {}\nconst baz = () => 1;\n', 'a.ts', 'ts');
      const names = syms.map(s => s.name);
      return names.includes('foo') && names.includes('Bar');
    });
    await add('model-router: 四档路由与缓存 key', () => {
      const mr = require('./model-router');
      const cfg = { routing: { enabled: true, simple: 's', default: 'd', complex: 'c' } };
      const a = mr.routeModel({ prompt: '重构整个模块并做性能优化', config: cfg, currentModel: 'd' });
      const b = mr.routeModel({ prompt: '你好', config: cfg, currentModel: 'd' });
      const k1 = mr.promptCacheKey({ systemPrompt: 'x', tools: [], rootDir: tmp });
      const k2 = mr.promptCacheKey({ systemPrompt: 'x', tools: [], rootDir: tmp });
      return a.tier === 'complex' && a.model === 'c' && b.model === 's' && k1 === k2;
    });
    await add('model-limits: 不限覆盖 + 服务商拒绝自动调低判定', () => {
      const ml = require('./model-limits');
      const room = ml.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 1000, override: 'max' });
      const capped = ml.computeMaxTokens({ model: 'claude-sonnet-5-5', inputTokens: 1000, override: 'max', hardCap: 4096 });
      const err = Object.assign(new Error('invalid max_tokens value, the valid range of max_tokens is [1, 8192]'), { status: 400 });
      const ctxErr = Object.assign(new Error("This model's maximum context length is 128000 tokens"), { status: 400 });
      return room === 200000 - 1000 - ml.SAFETY_MARGIN && capped === 4096 && ml.isMaxTokensError(err) && !ml.isMaxTokensError(ctxErr);
    });
    await add('memory-vector: 语义检索排序', () => {
      const mv = require('./memory-vector');
      const r = mv.rankBySimilarity(['偏好使用 pnpm', '部署前跑测试', '使用 TypeScript'], '包管理器 pnpm');
      return r[0].index === 0;
    });
    await add('memory: 写入 / 检索 / 自动记忆去重', () => {
      const mem = require('./memory');
      const root = fs.mkdtempSync(path.join(tmp, 'mem-'));
      mem.appendMemory('偏好使用 tabs 缩进', { scope: 'project', rootDir: root });
      const hit = mem.searchMemories(root, '缩进偏好');
      const a1 = mem.autoRemember(root, '记住：以后都用单引号', { scope: 'project' });
      const a2 = mem.autoRemember(root, '记住：以后都用单引号', { scope: 'project' });
      return hit.length >= 1 && a1.length === 1 && a2.length === 0;
    });
    await add('hooks: SessionStart 附加上下文', async () => {
      const hooks = require('./hooks');
      const cfg = { SessionStart: [{ command: 'node -e "console.log(JSON.stringify({additionalContext:\'bench-ctx\'}))"' }] };
      const r = await hooks.runHooks(cfg, 'SessionStart', { event: 'SessionStart', cwd: tmp }, { cwd: tmp });
      return r.contexts.includes('bench-ctx');
    });
    await add('tools: schema 名称唯一且非空', () => {
      const { TOOL_SCHEMAS } = require('./agent-tools');
      const { EXTRA_SCHEMAS } = require('./tools-extra');
      const base = TOOL_SCHEMAS || [];
      const baseNames = new Set(base.map(t => t.name));
      const all = base.concat((EXTRA_SCHEMAS || []).filter(t => !baseNames.has(t.name)));
      const names = all.map(t => t.name);
      return names.length > 20 && new Set(names).size === names.length && names.every(Boolean);
    });
    await add('repo-map: 构建 + 渲染 + 代码检索', () => {
      const rm = require('./repo-map');
      const root = fs.mkdtempSync(path.join(tmp, 'repo-'));
      fs.writeFileSync(path.join(root, 'a.js'), "const b = require('./b');\nfunction alpha() { return b.beta(); }\nmodule.exports = { alpha };\n");
      fs.writeFileSync(path.join(root, 'b.js'), "function beta() { return 'beta-value'; }\nmodule.exports = { beta };\n");
      const map = rm.buildRepoMap(root, { cacheDir: path.join(tmp, 'cache'), force: true });
      const text = rm.renderRepoMap(map, { maxChars: 2000 });
      const s = rm.searchCode(root, 'beta-value', { cacheDir: path.join(tmp, 'cache') });
      return map.scanned === 2 && map.edges.length === 1 && text.includes('a.js') && s.ok && s.results.length > 0 && s.results[0].file === 'b.js';
    });
    await add('subagent-jobs: 持久化往返', () => {
      const jobs = require('./subagent-jobs');
      const store = jobs.createJobStore(tmp, { dir: path.join(tmp, 'jobs') });
      store.save({ id: 'bg-bench', description: 'x', status: 'done', result: 'ok' });
      return jobs.createJobStore(tmp, { dir: path.join(tmp, 'jobs') }).get('bg-bench').result === 'ok';
    });
    await add('term-image: 协议检测与编码', () => {
      const ti = require('./term-image');
      const png = path.join(tmp, 'x.png');
      fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
      const it = ti.renderImage(png, { protocol: 'iterm' });
      const kt = ti.renderImage(png, { protocol: 'kitty' });
      return ti.detectImageProtocol({ TERM_PROGRAM: 'iTerm.app' }) === 'iterm' && ti.detectImageProtocol({ KITTY_WINDOW_ID: '1' }) === 'kitty' && it.data.startsWith('\x1b]1337;File=') && kt.data.includes('\x1b_G');
    });
    await add('notebook: 输出摘要解析', () => {
      const nb = require('./notebook');
      const items = nb.summarizeOutputs({ cells: [{ cell_type: 'code', source: 'print(1)', outputs: [{ output_type: 'stream', name: 'stdout', text: '1\n' }] }] });
      return items.length === 1 && items[0].text === '1';
    });
    await add('voice: 音频配置解析', () => {
      const v = require('./voice');
      const c = v.resolveAudioConfig({ baseUrl: 'https://api.x/v1', apiKey: 'k', audio: { model: 'whisper-1', language: 'zh' } });
      return c.baseUrl === 'https://api.x/v1' && c.apiKey === 'k' && c.model === 'whisper-1' && c.language === 'zh';
    });
    await add('marketplace: 索引搜索', () => {
      const mk = require('./marketplace');
      const idx = { skills: [{ name: 'pdf-tools', description: '处理 PDF' }, { name: 'git-helper', description: 'git 工作流' }] };
      return mk.searchCatalog(idx, 'pdf', { type: 'skill' })[0].name === 'pdf-tools' && mk.searchCatalog(idx, '不存在', { type: 'skill' }).length === 0;
    });
    await add('code-index: AST 定义 / 引用 / 调用图', () => {
      const ci = require('./code-index');
      if (!ci.hasTypeScript()) return false;
      const r = ci.parseFile('function a() { return b(1); }\nfunction b(x) { return x; }\nclass C { m() { return a(); } }', 'x.ts', 'ts');
      const defs = r.defs.map(d => d.kind + ':' + d.name);
      return r.parser === 'ast' && defs.includes('function:a') && defs.includes('function:b') && defs.includes('method:m')
        && r.calls.some(c => c.caller === 'a' && c.callee === 'b') && r.calls.some(c => c.caller === 'C.m' && c.callee === 'a');
    });
    await add('sandbox: Windows AppContainer 参数', () => {
      const sb = require('./sandbox');
      const args = sb.winAppContainerArgs('echo hi', { rootDir: 'C:/p', cwd: 'C:/p', nodeDir: 'C:/node', timeoutSec: 10 });
      return args.includes('-ProjectRoot') && args.includes('-Name') && !args.includes('-AllowNetwork') && sb.appContainerName('C:/p') === sb.appContainerName('C:/p');
    });
    await add('marketplace: 仓库内置目录校验', () => {
      const { spawnSync } = require('child_process');
      const r = spawnSync(process.execPath, [require('path').join(__dirname, '..', 'scripts', 'validate-marketplace.js')], { encoding: 'utf8' });
      return r.status === 0;
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  const passed = results.filter(r => r.ok).length;
  return { mode: 'offline', passed, total: results.length, ok: passed === results.length, results };
}

const DEFAULT_LIVE_TASKS = [
  { name: '读取文件并回答', setup: { 'secret.txt': 'apicode-bench-secret-7421\n' }, prompt: '用 read_file 读取当前目录下的 secret.txt，然后只回答文件里的那个单词（不要多余解释）。', expect: 'apicode-bench-secret-7421' },
  { name: '写文件', setup: {}, prompt: '在当前目录创建 hello.txt，内容写 "hello from apicode bench"，然后回答"完成"。', verify: { file: 'hello.txt', includes: 'hello from apicode bench' } },
  { name: '多步工具调用', setup: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' }, prompt: '读取 a.txt 和 b.txt，把两个文件的内容合并写入 merged.txt（各占一行），最后回答"已合并"。', verify: { file: 'merged.txt', includes: 'beta' } }
];

/** 在线评测：用真实模型跑任务 */
async function runLiveBench(opts = {}) {
  const Agent = require('./agent');
  const config = opts.config || {};
  if (!config.apiKey || !config.model) return { mode: 'live', ok: false, error: '缺少模型配置（先 apicode 配置 API，或用 --api / --model 指定）', passed: 0, total: 0, results: [] };
  let tasks = opts.tasks;
  if (!tasks && opts.tasksFile) {
    try { tasks = JSON.parse(fs.readFileSync(opts.tasksFile, 'utf8')); } catch (e) { return { mode: 'live', ok: false, error: '读取任务文件失败：' + e.message, passed: 0, total: 0, results: [] }; }
  }
  if (!Array.isArray(tasks) || !tasks.length) tasks = DEFAULT_LIVE_TASKS;
  const results = [];
  for (const task of tasks) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-bench-live-'));
    try {
      for (const [f, content] of Object.entries(task.setup || {})) fs.writeFileSync(path.join(dir, f), content);
      const t0 = Date.now();
      const agent = new Agent(Object.assign({}, config, {
        rootDir: dir, maxSteps: task.maxSteps || 12, mode: 'auto', permissionMode: 'bypassPermissions',
        hooksEnabled: false, memoryEnabled: false, memory: null, skills: [], agentsMd: { files: [], text: '', chars: 0 },
        sandbox: 'off', backupSession: null, sessionState: null
      }));
      let content = '';
      try {
        const res = await agent.run(task.prompt, { confirm: async () => true, signal: opts.signal });
        content = String((res && res.content) || '');
      } catch (e) { content = 'ERROR: ' + (e && e.message || e); }
      let pass = true;
      const reasons = [];
      if (task.expect != null && !content.includes(String(task.expect))) { pass = false; reasons.push('回答未包含期望文本'); }
      if (task.expectRegex && !new RegExp(task.expectRegex).test(content)) { pass = false; reasons.push('回答不匹配正则'); }
      if (task.verify && task.verify.file) {
        let got = '';
        try { got = fs.readFileSync(path.join(dir, task.verify.file), 'utf8'); } catch (e) { pass = false; reasons.push('未生成 ' + task.verify.file); }
        if (got && task.verify.includes && !got.includes(task.verify.includes)) { pass = false; reasons.push('文件内容不符合预期'); }
      }
      results.push({ name: task.name || task.prompt.slice(0, 30), ok: pass, reasons, ms: Date.now() - t0, tokens: agent.usage.totalTokens || 0, inputTokens: agent.usage.inputTokens || 0, outputTokens: agent.usage.outputTokens || 0, answer: content.slice(0, 300) });
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  }
  const passed = results.filter(r => r.ok).length;
  return { mode: 'live', ok: passed === results.length, passed, total: results.length, results };
}

function formatBenchReport(r) {
  if (!r) return '';
  if (r.error) return `基准测试失败：${r.error}`;
  const lines = [];
  lines.push(`apicode bench（${r.mode === 'live' ? '在线评测' : '离线自检'}）：${r.passed}/${r.total} 通过${r.ok ? ' ✅' : ' ❌'}`);
  for (const x of r.results || []) {
    const mark = x.ok ? '✔' : '✘';
    const extra = r.mode === 'live'
      ? `  ${x.ms}ms · ${x.tokens || 0} tokens${x.reasons && x.reasons.length ? ' · ' + x.reasons.join('；') : ''}`
      : `  ${x.ms}ms${!x.ok && x.detail ? ' · ' + x.detail : ''}`;
    lines.push(`  ${mark} ${x.name}${extra}`);
  }
  return lines.join('\n');
}

module.exports = { runOfflineBench, runLiveBench, formatBenchReport, DEFAULT_LIVE_TASKS };

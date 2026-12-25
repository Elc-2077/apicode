/**
 * 确定性工作流编排（run_workflow）：用轻量 JSON / JS 配置定义固定流水线，由代码确定性地执行，
 * 而不是全靠模型临场发挥。例如：按模块扇出并行审查 → 汇总去重 → 逐个修复 → 全量测试闸门。
 *
 * 定义位置：<rootDir>/.apicode/workflows/<name>.json|.js、<dataDir>/workflows/<name>.json|.js。
 * 步骤类型（step.type）：
 *   - command   执行 shell 命令，记录 exitCode / stdout / stderr（失败默认中止，continueOnError=true 可忽略）
 *   - prompt    运行一个子 Agent，prompt 支持模板变量
 *   - fanout    对数组（over）或次数（count）并行扇出子 Agent（concurrency 默认 4）
 *   - foreach   顺序（或低并发）对数组逐项运行子 Agent（可设 isolation: 'worktree'）
 *   - aggregate 汇总去重：把来源步骤的输出按行 / 按项拆分、trim、去重、可选前缀过滤
 *   - gate      验收闸门：运行命令，失败则整个工作流失败（onFail: 'continue' 可降级为警告）
 * 模板变量：{{vars.x}}、{{item}}、{{index}}、{{steps.<id>.output}}、{{steps.<id>.outputs}}、{{steps.<id>.items}}
 * 运行入口：runWorkflow(spec, deps)；deps 注入 runSubagent / runCommand（测试可替换）。
 */

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const STEP_TYPES = new Set(['command', 'prompt', 'fanout', 'foreach', 'aggregate', 'gate']);

// ───────────────────────── 模板 ─────────────────────────

function getPath(obj, expr) {
  const parts = String(expr).split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function stringifyValue(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(stringifyValue).join('\n');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function lookup(expr, ctx) {
  const e = String(expr).trim();
  if (e === 'item') return ctx.item;
  if (e === 'index') return ctx.index;
  if (e.startsWith('vars.')) return getPath(ctx.vars || {}, e.slice(5));
  if (e.startsWith('steps.')) return getPath(ctx.steps || {}, e.slice(6));
  if (e.startsWith('env.')) return process.env[e.slice(4)];
  return undefined;
}

/** 解析模板：整个字符串恰好是 {{expr}} 时保留原始类型（数组 / 对象 / 数字），否则做字符串插值 */
function resolveTemplate(value, ctx) {
  if (typeof value === 'string') {
    const whole = value.match(/^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/);
    if (whole) {
      const v = lookup(whole[1], ctx);
      return v === undefined ? '' : v;
    }
    return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => stringifyValue(lookup(expr, ctx)));
  }
  if (Array.isArray(value)) return value.map(v => resolveTemplate(v, ctx));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = resolveTemplate(value[k], ctx);
    return out;
  }
  return value;
}

// ───────────────────────── 加载 ─────────────────────────

function workflowDirs(rootDir) {
  const dirs = [];
  if (rootDir) dirs.push(path.join(path.resolve(rootDir), '.apicode', 'workflows'));
  try { dirs.push(path.join(require('./paths').dataDir(), 'workflows')); } catch (e) { /* ignore */ }
  return dirs;
}

function readWorkflowFile(file) {
  try {
    if (file.endsWith('.js') || file.endsWith('.cjs')) {
      delete require.cache[require.resolve(file)];
      const mod = require(file);
      const spec = typeof mod === 'function' ? mod() : mod;
      return spec && typeof spec === 'object' ? Object.assign({ name: path.basename(file).replace(/\.c?js$/, '') }, spec) : null;
    }
    const spec = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return spec && typeof spec === 'object' ? Object.assign({ name: path.basename(file).replace(/\.json$/, '') }, spec) : null;
  } catch (e) { return null; }
}

/** 列出可用工作流（项目目录优先，同名覆盖用户目录） */
function listWorkflows(rootDir) {
  const map = new Map();
  for (const dir of workflowDirs(rootDir).reverse()) {
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => /\.(json|cjs|js)$/.test(f)); } catch (e) { continue; }
    for (const f of files) {
      const spec = readWorkflowFile(path.join(dir, f));
      if (!spec) continue;
      const key = spec.name || path.basename(f).replace(/\.(json|cjs|js)$/, '');
      map.set(key, Object.assign({}, spec, { name: key, file: path.join(dir, f) }));
    }
  }
  return Array.from(map.values());
}

function loadWorkflow(name, rootDir) {
  const key = String(name || '').replace(/\.(json|cjs|js)$/, '');
  const list = listWorkflows(rootDir);
  return list.find(w => w.name === key) || null;
}

// ───────────────────────── 校验 ─────────────────────────

function validateWorkflow(spec) {
  const errors = [];
  if (!spec || typeof spec !== 'object') return ['工作流定义必须是对象'];
  if (!Array.isArray(spec.steps) || spec.steps.length === 0) errors.push('steps 必须是非空数组');
  const seen = new Set();
  for (const [i, s] of (Array.isArray(spec.steps) ? spec.steps : []).entries()) {
    if (!s || typeof s !== 'object') { errors.push(`第 ${i + 1} 步不是对象`); continue; }
    if (!s.id) errors.push(`第 ${i + 1} 步缺少 id`);
    else if (seen.has(s.id)) errors.push(`步骤 id 重复：${s.id}`);
    else seen.add(s.id);
    if (!STEP_TYPES.has(s.type)) errors.push(`步骤 ${s.id || i + 1} 的类型不支持：${s.type}（支持 ${Array.from(STEP_TYPES).join(' / ')}）`);
    if ((s.type === 'command' || s.type === 'gate') && !s.command) errors.push(`步骤 ${s.id || i + 1} 缺少 command`);
    if ((s.type === 'prompt' || s.type === 'fanout' || s.type === 'foreach') && !s.prompt) errors.push(`步骤 ${s.id || i + 1} 缺少 prompt`);
    if ((s.type === 'fanout' || s.type === 'foreach') && s.over === undefined && s.count === undefined) errors.push(`步骤 ${s.id || i + 1} 需要 over 或 count`);
    if (s.type === 'aggregate' && s.from === undefined) errors.push(`步骤 ${s.id || i + 1} 缺少 from`);
  }
  return errors;
}

// ───────────────────────── 执行 ─────────────────────────

function defaultRunCommand(command, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  return new Promise((resolve) => {
    const child = exec(String(command), {
      cwd: opts.cwd || process.cwd(),
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
      env: Object.assign({}, process.env, { APICODE_WORKFLOW: '1' }, opts.env || {})
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || ''), timedOut: !!(error && error.killed && error.signal === 'SIGTERM') });
    });
    if (opts.onOutput && child.stdout) child.stdout.on('data', d => opts.onOutput(String(d)));
  });
}

/** 并发受限的 map（保持结果顺序） */
async function mapLimit(items, limit, fn) {
  const n = Math.max(1, Math.min(Number(limit) > 0 ? Math.floor(Number(limit)) : 4, items.length || 1));
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

function splitItems(raw, opts = {}) {
  let arr = raw;
  if (typeof raw === 'string') arr = raw.split(/\r?\n/);
  // 多路输出的数组：每个元素按行拆开再汇总去重（aggregate 的典型输入）
  else if (Array.isArray(raw)) arr = raw.flatMap(v => typeof v === 'string' ? v.split(/\r?\n/) : [v]);
  else arr = [raw];
  const seen = new Set();
  const out = [];
  for (let v of arr) {
    if (v == null) continue;
    if (typeof v === 'string') v = v.trim();
    if (typeof v === 'string' && v === '') continue;
    if (opts.prefix && !(typeof v === 'string' && v.startsWith(opts.prefix))) continue;
    if (opts.stripPrefix && typeof v === 'string' && v.startsWith(opts.stripPrefix)) v = v.slice(opts.stripPrefix.length).trim();
    const key = typeof v === 'string' ? v : JSON.stringify(v);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * 运行工作流。
 * @param {object} spec 工作流定义
 * @param {{ runSubagent?: Function, runCommand?: Function, vars?: object, rootDir?: string, onNotice?: Function, signal?: AbortSignal }} deps
 * @returns {Promise<{ ok:boolean, status:string, name:string, steps:object, error:string, durationMs:number }>}
 */
async function runWorkflow(spec, deps = {}) {
  const started = Date.now();
  const errors = validateWorkflow(spec);
  if (errors.length) return { ok: false, status: 'invalid', name: (spec && spec.name) || '', steps: {}, error: errors.join('；'), durationMs: Date.now() - started };
  const runSubagent = deps.runSubagent;
  const runCommand = deps.runCommand || ((cmd, opts) => defaultRunCommand(cmd, opts));
  const rootDir = deps.rootDir || process.cwd();
  const notice = typeof deps.onNotice === 'function' ? deps.onNotice : () => {};
  const ctx = {
    vars: Object.assign({}, spec.vars || {}, deps.vars || {}),
    steps: {},
    item: undefined,
    index: undefined
  };
  const results = {};
  const setStep = (id, rec) => { results[id] = rec; ctx.steps[id] = rec; };
  let status = 'ok';
  let failedStep = '';

  for (const step of spec.steps) {
    if (deps.signal && deps.signal.aborted) { status = 'aborted'; failedStep = step.id; break; }
    const t0 = Date.now();
    notice(`\n▶ 工作流步骤 [${step.id}] (${step.type})：${step.description || ''}\n`);
    try {
      if (step.type === 'command' || step.type === 'gate') {
        const cmd = String(resolveTemplate(step.command, ctx));
        const r = await runCommand(cmd, { cwd: step.cwd ? path.resolve(rootDir, String(resolveTemplate(step.cwd, ctx))) : rootDir, timeoutMs: step.timeoutMs || step.timeout_ms });
        const rec = { id: step.id, type: step.type, status: r.code === 0 ? 'ok' : 'failed', output: r.stdout || '', stderr: r.stderr || '', exitCode: r.code, command: cmd, durationMs: Date.now() - t0 };
        setStep(step.id, rec);
        if (r.code !== 0) {
          const soft = step.type === 'command' ? (step.continueOnError === true) : (step.onFail === 'continue');
          if (!soft) { status = 'failed'; failedStep = step.id; break; }
        }
      } else if (step.type === 'prompt') {
        if (typeof runSubagent !== 'function') throw new Error('当前环境不支持子 Agent（runSubagent 不可用）');
        const prompt = String(resolveTemplate(step.prompt, ctx));
        const output = await runSubagent({
          description: String(resolveTemplate(step.description || `工作流 ${spec.name || ''} · ${step.id}`, ctx)),
          prompt,
          subagent_type: step.subagent_type || undefined,
          allowedTools: Array.isArray(step.allowedTools) ? step.allowedTools : undefined,
          isolation: step.isolation
        });
        if (/^❌/.test(String(output))) throw new Error(String(output));
        setStep(step.id, { id: step.id, type: step.type, status: 'ok', output: output == null ? '' : String(output), durationMs: Date.now() - t0 });
      } else if (step.type === 'fanout' || step.type === 'foreach') {
        if (typeof runSubagent !== 'function') throw new Error('当前环境不支持子 Agent（runSubagent 不可用）');
        let items;
        if (step.over !== undefined) {
          const resolved = resolveTemplate(step.over, ctx);
          items = Array.isArray(resolved) ? resolved : splitItems(resolved, {});
        } else {
          items = Array.from({ length: Math.max(0, Math.floor(Number(resolveTemplate(step.count, ctx)) || 0)) }, (_, i) => i + 1);
        }
        const limit = step.type === 'foreach' ? (Number(step.concurrency) > 0 ? Number(step.concurrency) : 1) : (Number(step.concurrency) > 0 ? Number(step.concurrency) : 4);
        const outputs = await mapLimit(items, limit, async (item, index) => {
          const localCtx = Object.assign({}, ctx, { item, index });
          const prompt = String(resolveTemplate(step.prompt, localCtx));
          const description = String(resolveTemplate(step.description || `${spec.name || 'workflow'} · ${step.id} #{{index}}`, localCtx)).replace('#{{index}}', `#${index + 1}`);
          try {
            const out = await runSubagent({
              description,
              prompt,
              subagent_type: step.subagent_type || undefined,
              allowedTools: Array.isArray(step.allowedTools) ? step.allowedTools : undefined,
              isolation: step.isolation
            });
            if (/^❌/.test(String(out))) throw new Error(String(out));
            return { ok: true, item, index, output: out == null ? '' : String(out) };
          } catch (e) {
            return { ok: false, item, index, output: '', error: String(e && e.message || e) };
          }
        });
        const okOnes = outputs.filter(o => o.ok);
        const failOnes = outputs.filter(o => !o.ok);
        const rec = {
          id: step.id, type: step.type, status: failOnes.length ? 'failed' : 'ok',
          outputs: outputs.map(o => o.output), items: outputs.map(o => o.item),
          output: okOnes.map(o => `### ${step.id} #${o.index + 1}（${stringifyValue(o.item)}）\n${o.output}`).join('\n\n'),
          failures: failOnes.map(o => ({ index: o.index, item: o.item, error: o.error })),
          durationMs: Date.now() - t0
        };
        setStep(step.id, rec);
        if (failOnes.length && step.continueOnError !== true) { status = 'failed'; failedStep = step.id; break; }
      } else if (step.type === 'aggregate') {
        const raw = resolveTemplate(step.from, ctx);
        const items = splitItems(raw, { prefix: step.prefix, stripPrefix: step.stripPrefix });
        const max = Number(step.limit) > 0 ? Math.floor(Number(step.limit)) : 0;
        const kept = max ? items.slice(0, max) : items;
        setStep(step.id, {
          id: step.id, type: step.type, status: 'ok',
          items: kept, output: kept.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n'),
          total: items.length, durationMs: Date.now() - t0
        });
      }
    } catch (e) {
      setStep(step.id, { id: step.id, type: step.type, status: 'failed', output: '', error: String(e && e.message || e), durationMs: Date.now() - t0 });
      status = 'failed';
      failedStep = step.id;
      break;
    }
  }
  const last = results[failedStep] || results[spec.steps[spec.steps.length - 1].id];
  return {
    ok: status === 'ok',
    status,
    name: spec.name || '',
    steps: results,
    outputs: Object.fromEntries(Object.keys(results).map(k => [k, results[k].output || ''])),
    failedStep: failedStep || null,
    error: status === 'ok' ? '' : (status === 'aborted' ? '工作流已中止' : `步骤 ${failedStep} 失败${last && last.error ? '：' + last.error : ''}`),
    durationMs: Date.now() - started
  };
}

/** 把运行结果格式化为给模型 / 终端看的文本 */
function formatWorkflowResult(res, opts = {}) {
  const lines = [];
  lines.push(`${res.ok ? '✅' : '❌'} 工作流 ${res.name || ''} ${res.ok ? '完成' : '失败'}（状态：${res.status}，耗时 ${(res.durationMs / 1000).toFixed(1)}s）`);
  for (const id of Object.keys(res.steps || {})) {
    const s = res.steps[id];
    const icon = s.status === 'ok' ? '✓' : '✗';
    const extra = s.type === 'fanout' || s.type === 'foreach'
      ? `（${(s.outputs || []).length} 项${(s.failures || []).length ? '，失败 ' + s.failures.length : ''}）`
      : s.type === 'aggregate' ? `（去重后 ${(s.items || []).length}/${s.total || 0} 项）`
        : (s.exitCode !== undefined ? `（exit ${s.exitCode}）` : '');
    lines.push(`  ${icon} [${id}] ${s.type}${extra} · ${((s.durationMs || 0) / 1000).toFixed(1)}s${s.error ? ' · ' + s.error : ''}`);
  }
  if (res.error) lines.push(`错误：${res.error}`);
  const maxOut = Number(opts.maxOutputChars) > 0 ? Number(opts.maxOutputChars) : 12000;
  const lastId = res.failedStep || Object.keys(res.steps || {}).pop();
  if (lastId && res.steps[lastId]) {
    const s = res.steps[lastId];
    const body = s.output || s.stderr || '';
    if (body) lines.push(`\n【${lastId} 输出】\n${body.length > maxOut ? body.slice(0, maxOut) + `\n... [输出过长已截断，原长 ${body.length} 字符]` : body}`);
  }
  if (res.ok && opts.includeAll) {
    for (const id of Object.keys(res.steps || {})) {
      const s = res.steps[id];
      if (id === lastId || !s.output) continue;
      lines.push(`\n【${id} 输出】\n${s.output.length > maxOut ? s.output.slice(0, maxOut) + '\n... [已截断]' : s.output}`);
    }
  }
  return lines.join('\n');
}

module.exports = {
  STEP_TYPES, resolveTemplate, lookup, listWorkflows, loadWorkflow, readWorkflowFile,
  validateWorkflow, runWorkflow, formatWorkflowResult, splitItems, defaultRunCommand, workflowDirs
};

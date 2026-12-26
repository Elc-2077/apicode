/**
 * 非交互模式（-p / --print）：不打开界面，运行一次任务后退出，适合脚本 / CI / 管道。
 *
 * 用法：
 *   apicode -p "解释这个仓库的结构"
 *   git diff | apicode -p "审查这些改动" --output-format json
 *   apicode -p "修复测试" --auto --max-steps 30
 *
 * 退出码：0 成功；1 运行出错；2 用法 / 配置错误；130 被中断。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { loadConfig, listApis } = require('./config');
const { discoverSkills } = require('./skills');
const { normalizeMode, isValidMode } = require('./modes');
const { normalizeReasoningEffort } = require('./reasoning');
const { normalizeOutputOverride } = require('./model-limits');
const { isValidStyle, DEFAULT_STYLE } = require('./styles');
const sessions = require('./sessions');
const { extractJson, validate: validateSchema } = require('./json-schema');

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;
const EXIT_ABORTED = 130;

const PRINT_HELP = `apicode 非交互模式（-p / --print）

用法:
  apicode -p "<提示词>" [选项]            运行一次任务并输出结果
  <命令> | apicode -p "<提示词>" [选项]   把标准输入作为上下文附加到提示词

选项:
  -p, --print                非交互模式（提示词为位置参数；未给提示词时读取标准输入）
  --output-format <fmt>      输出格式：text（默认）/ json / stream-json
  --api <名称>               使用指定的已保存 API 配置（默认取上次使用 / 第一个配置）
  --model <模型>             指定模型（默认取上次使用 / 配置中的模型）
  --auto, --yolo             自动批准所有工具调用（等价于 --mode auto）
  --mode <default|auto|plan> 运行模式
  --style <id>               表达风格（code / ...）
  --think <级别>             思考强度（off/low/medium/high/xhigh/ultra/persistent）
  --max-steps <n>            单轮工具循环步数上限（默认 100）
  --max-tokens <n|max>       单次输出 max_tokens 上限（max = 不限，用尽上下文窗口余量）
  --allow-outside            允许访问项目根目录以外的路径
  --no-hooks                 禁用 hooks
  --no-memory                不加载长期记忆
  --no-mcp                   不启动 MCP 服务
  --cwd <目录>               工作目录（默认当前目录）
  --timeout <秒>             超时后自动中断
  --resume [id]              续跑指定会话（缺省或 last = 最近一次）
  --continue, -c             续跑当前目录最近一次会话
  --save-session             运行后保存会话（供 --resume / --continue 续跑）
  --json-schema <文件|JSON>  校验最终输出为符合该 JSON Schema 的 JSON
  --max-cost <USD>           费用预算上限（美元），超过后停止
  --permission-mode <mode>   default / acceptEdits / plan / bypassPermissions
  --sandbox <mode>           命令沙箱：auto（默认）/ on / off / soft
  --protocol <chat|responses> 模型协议：chat（默认）或 OpenAI Responses API
  --help, -h                 显示本帮助
  --version, -v              显示版本号

退出码: 0 成功 · 1 运行错误 · 2 用法/配置错误 · 130 中断
`;

/** 解析 -p 模式的命令行参数（argv 不含 node 与脚本路径） */
function parsePrintArgs(argv) {
  const out = {
    print: false, promptParts: [], outputFormat: 'text', api: '', model: '', mode: '', auto: false,
    style: '', think: '', maxSteps: 0, maxTokens: 0, allowOutside: false, noHooks: false, noMemory: false,
    noMcp: false, cwd: '', timeout: 0, help: false, version: false, error: '',
    resume: '', continue: false, saveSession: false, sessionId: '', jsonSchema: '', maxCost: 0,
    permissionMode: '', sandbox: '', protocol: ''
  };
  const list = Array.isArray(argv) ? argv : [];
  const need = (i, name) => {
    if (i + 1 >= list.length) { out.error = `选项 ${name} 缺少参数`; return null; }
    return list[i + 1];
  };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--') { out.promptParts.push(...list.slice(i + 1)); break; }
    if (a === '-p' || a === '--print') { out.print = true; continue; }
    if (a === '-h' || a === '--help') { out.help = true; continue; }
    if (a === '-v' || a === '--version') { out.version = true; continue; }
    if (a === '--auto' || a === '--yolo' || a === '--dangerously-skip-permissions') { out.auto = true; continue; }
    if (a === '--allow-outside') { out.allowOutside = true; continue; }
    if (a === '--no-hooks') { out.noHooks = true; continue; }
    if (a === '--no-memory') { out.noMemory = true; continue; }
    if (a === '--no-mcp') { out.noMcp = true; continue; }
    if (a === '--output-format' || a === '--format') { const v = need(i, a); if (v == null) return out; i++; out.outputFormat = v; continue; }
    if (a.startsWith('--output-format=')) { out.outputFormat = a.slice(16); continue; }
    if (a === '--api') { const v = need(i, a); if (v == null) return out; i++; out.api = v; continue; }
    if (a === '--model' || a === '-m') { const v = need(i, a); if (v == null) return out; i++; out.model = v; continue; }
    if (a === '--mode' || a === '--mod') { const v = need(i, a); if (v == null) return out; i++; out.mode = v; continue; }
    if (a === '--style') { const v = need(i, a); if (v == null) return out; i++; out.style = v; continue; }
    if (a === '--think') { const v = need(i, a); if (v == null) return out; i++; out.think = v; continue; }
    if (a === '--max-steps') { const v = need(i, a); if (v == null) return out; i++; out.maxSteps = parseInt(v, 10) || 0; continue; }
    if (a === '--max-tokens') { const v = need(i, a); if (v == null) return out; i++; out.maxTokens = normalizeOutputOverride(v); continue; }
    if (a === '--cwd') { const v = need(i, a); if (v == null) return out; i++; out.cwd = v; continue; }
    if (a === '--timeout') { const v = need(i, a); if (v == null) return out; i++; out.timeout = Number(v) || 0; continue; }
    if (a === '--resume') {
      const next = list[i + 1];
      if (next !== undefined && !next.startsWith('-')) { out.resume = next; i++; } else out.resume = 'last';
      continue;
    }
    if (a.startsWith('--resume=')) { out.resume = a.slice(9) || 'last'; continue; }
    if (a === '--continue' || a === '-c') { out.continue = true; continue; }
    if (a === '--save-session') { out.saveSession = true; continue; }
    if (a === '--session-id') { const v = need(i, a); if (v == null) return out; i++; out.sessionId = v; continue; }
    if (a === '--json-schema') { const v = need(i, a); if (v == null) return out; i++; out.jsonSchema = v; continue; }
    if (a === '--max-cost') { const v = need(i, a); if (v == null) return out; i++; out.maxCost = Number(v) || 0; continue; }
    if (a === '--permission-mode') { const v = need(i, a); if (v == null) return out; i++; out.permissionMode = v; continue; }
    if (a === '--sandbox') { const v = need(i, a); if (v == null) return out; i++; out.sandbox = v; continue; }
    if (a === '--protocol') { const v = need(i, a); if (v == null) return out; i++; out.protocol = v; continue; }
    if (a.startsWith('-') && a !== '-') { out.error = `未知选项: ${a}`; return out; }
    out.promptParts.push(a);
  }
  if (!['text', 'json', 'stream-json'].includes(out.outputFormat)) out.error = `不支持的输出格式: ${out.outputFormat}（可选 text / json / stream-json）`;
  if (out.mode && !isValidMode(out.mode)) out.error = `不支持的运行模式: ${out.mode}`;
  if (out.permissionMode && !['default', 'acceptedits', 'accept-edits', 'plan', 'bypasspermissions', 'bypass-permissions', 'acceptEdits', 'bypassPermissions'].map(x => x.toLowerCase()).includes(out.permissionMode.toLowerCase())) out.error = `不支持的权限模式: ${out.permissionMode}（可选 default / acceptEdits / plan / bypassPermissions）`;
  if (out.sandbox && !['auto', 'on', 'off', 'soft'].includes(out.sandbox.toLowerCase())) out.error = `不支持的沙箱模式: ${out.sandbox}（可选 auto / on / off / soft）`;
  if (out.protocol && !['chat', 'responses'].includes(out.protocol.toLowerCase())) out.error = `不支持的协议: ${out.protocol}（可选 chat / responses）`;
  return out;
}

/** 读取标准输入（stdin 为 TTY 时返回空串） */
function readStdin(opts = {}) {
  return new Promise((resolve) => {
    const stdin = opts.stdin || process.stdin;
    if (!stdin || stdin.isTTY) { resolve(''); return; }
    const chunks = [];
    let size = 0;
    const max = opts.maxChars > 0 ? opts.maxChars : 400000;
    let done = false;
    const finish = () => { if (done) return; done = true; resolve(Buffer.concat(chunks).toString('utf8')); };
    stdin.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
      size += buf.length;
      if (size <= max) chunks.push(buf);
      else if (size <= max + buf.length) { chunks.push(buf.slice(0, Math.max(0, max - (size - buf.length)))); }
    });
    stdin.on('end', finish);
    stdin.on('error', finish);
    try { if (typeof stdin.resume === 'function') stdin.resume(); } catch (e) { /* ignore */ }
  });
}

/** 非交互地解析 API 配置与模型（不弹任何选择界面） */
async function resolvePrintConfig(opts = {}) {
  const saved = opts.savedConfig || loadConfig() || {};
  const apis = opts.apis || (Array.isArray(saved.apis) ? saved.apis : []);
  if (!apis.length) {
    const err = new Error(`未找到已保存的 API 配置。请先在交互模式下运行 apicode 添加一个配置，或检查 ${require('./paths').displayDir()}/config.json`);
    err.exitCode = EXIT_USAGE;
    throw err;
  }
  const wantName = opts.api || process.env.APICODE_API || saved.lastApi || '';
  let api = wantName ? apis.find(a => a.name === wantName) : null;
  if (!api && wantName) {
    const err = new Error(`未找到名为 "${wantName}" 的 API 配置（可用：${apis.map(a => a.name).join(', ')}）`);
    err.exitCode = EXIT_USAGE;
    throw err;
  }
  if (!api) api = apis.find(a => a.name === saved.lastApi) || apis[0];
  let model = opts.model || process.env.APICODE_MODEL || saved.lastModel || api.selectedModel || api.model || '';
  if (!model && typeof opts.fetchModels === 'function') {
    try {
      const r = await opts.fetchModels(api.baseUrl, api.apiKey);
      const models = (r && r.models) || [];
      if (models.length) model = models[0];
    } catch (e) { /* ignore */ }
  }
  if (!model) {
    const err = new Error('无法确定要使用的模型：请用 --model 指定，或先在交互模式中选择一次模型');
    err.exitCode = EXIT_USAGE;
    throw err;
  }
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const style = String(opts.style || saved.style || '').toLowerCase();
  const config = {
    ...api,
    apiKey: api.apiKey,
    baseUrl: api.baseUrl,
    type: api.type || 'openai',
    model,
    rootDir: cwd,
    skills: opts.skills || discoverSkills({ rootDir: cwd }),
    style: isValidStyle(style) ? style : DEFAULT_STYLE,
    reasoningEffort: normalizeReasoningEffort(opts.think || saved.reasoningEffort),
    mode: normalizeMode(opts.auto ? 'auto' : (opts.mode || saved.mode)),
    compactThreshold: saved.compactThreshold,
    permissions: saved.permissions,
    hooks: saved.hooks,
    configFile: require('./paths').configFile(),
    allowOutsideProject: opts.allowOutside === true || saved.allowOutsideProject === true,
    requireReadBeforeWrite: saved.requireReadBeforeWrite !== false,
    hooksEnabled: opts.noHooks ? false : undefined,
    memoryEnabled: opts.noMemory ? false : undefined,
    maxSteps: opts.maxSteps > 0 ? opts.maxSteps : undefined,
    maxOutputTokens: opts.maxTokens > 0 ? opts.maxTokens : (api.maxOutputTokens ?? saved.maxOutputTokens),
    maxAutoContinue: api.maxAutoContinue ?? saved.maxAutoContinue,
    // v1.13：沙箱 / 权限模式 / 协议 / 预算 / 重试 / LSP / 定价
    permissionMode: opts.permissionMode || undefined,
    subagentWorktree: saved.subagentWorktree, acceptanceGate: saved.acceptanceGate, acceptanceGateMaxNudges: saved.acceptanceGateMaxNudges,
    toolTimeoutMs: opts.toolTimeoutMs ?? saved.toolTimeoutMs,
    browserFlowStepMs: opts.browserFlowStepMs ?? saved.browserFlowStepMs,
    autoPlan: opts.autoPlan ?? saved.autoPlan, responsiveCheck: opts.responsiveCheck ?? saved.responsiveCheck, affectedTests: saved.affectedTests, frontendCheck: opts.frontendCheck ?? saved.frontendCheck, frontendUrl: opts.frontendUrl ?? saved.frontendUrl,
    familyCorrection: saved.familyCorrection, familyTuning: saved.familyTuning,
    autoMemory: saved.autoMemory,
    inlineImages: false,
    audio: saved.audio,
    promptCaching: saved.promptCaching,
    forcePromptCacheKey: saved.forcePromptCacheKey === true,
    sandbox: opts.sandbox ? String(opts.sandbox).toLowerCase() : (saved.sandbox !== undefined ? saved.sandbox : undefined),
    protocol: opts.protocol ? String(opts.protocol).toLowerCase() : (api.protocol || saved.protocol),
    budgetUSD: opts.maxCost > 0 ? opts.maxCost : (saved.budgetUSD || saved.maxCostUSD || undefined),
    pricing: saved.pricing,
    retry: saved.retry,
    lsp: saved.lsp,
    customTools: saved.customTools,
    // 托管通道字段
    deployment: api.deployment || saved.deployment,
    apiVersion: api.apiVersion || saved.apiVersion,
    region: api.region || saved.region,
    projectId: api.projectId || saved.projectId
  };
  return { config, api, model, cwd };
}

/**
 * 运行一次非交互任务。
 * @param {object} opts parsePrintArgs 的结果 + { stdin, stdout, stderr, engine, fetchModels, savedConfig, apis, AgentClass }
 * @returns {Promise<{code:number, result?:object, error?:string}>}
 */
async function runPrint(opts = {}) {
  const stdout = opts.stdout || process.stdout;
  const stderr = opts.stderr || process.stderr;
  const writeOut = (s) => { try { stdout.write(s); } catch (e) { /* ignore */ } };
  const writeErr = (s) => { try { stderr.write(s); } catch (e) { /* ignore */ } };

  if (opts.help) { writeOut(PRINT_HELP); return { code: EXIT_OK }; }
  if (opts.version) { writeOut(require('../package.json').version + '\n'); return { code: EXIT_OK }; }
  if (opts.error) { writeErr(`apicode: ${opts.error}\n运行 apicode -p --help 查看用法\n`); return { code: EXIT_USAGE, error: opts.error }; }

  const fmt = opts.outputFormat || 'text';
  let prompt = (opts.promptParts || []).join(' ').trim();
  const stdinText = opts.stdinText !== undefined ? String(opts.stdinText || '') : await readStdin({ stdin: opts.stdin });
  if (!prompt && stdinText.trim()) {
    prompt = stdinText.trim();
  } else if (prompt && stdinText.trim()) {
    prompt = `${prompt}\n\n--- 标准输入 ---\n${stdinText.trim()}\n--- 标准输入结束 ---`;
  }
  if (!prompt) {
    const msg = '缺少提示词：请使用 apicode -p "提示词"，或通过管道把内容传给标准输入';
    writeErr(`apicode: ${msg}\n`);
    return { code: EXIT_USAGE, error: msg };
  }

  let resolved;
  try {
    resolved = opts.resolved || await resolvePrintConfig(opts);
  } catch (e) {
    writeErr(`apicode: ${e.message}\n`);
    return { code: e.exitCode || EXIT_USAGE, error: e.message };
  }
  const { config } = resolved;

  // 预先准备引擎（便于测试注入 AgentClass）
  let engine = opts.engine || null;
  const prevCwd = process.cwd();
  try {
    if (opts.cwd || resolved.cwd) { try { process.chdir(resolved.cwd || opts.cwd); } catch (e) { /* ignore */ } }
    if (!engine) {
      const REPLAgentEngine = opts.EngineClass || require('./repl-agent-engine');
      engine = new REPLAgentEngine(config);
    }
    if (!opts.noMcp && typeof engine.startMcp === 'function' && opts.engine == null) {
      try { await engine.startMcp(); } catch (e) { /* MCP 失败不影响非交互任务 */ }
    }

    // 会话续跑：--resume <id|last> / --continue 把历史消息装回 Agent
    let resumedSession = null;
    if (opts.resume || opts.continue) {
      const sess = opts.resume && opts.resume !== 'last'
        ? sessions.findSession(opts.resume)
        : sessions.latestSession(resolved.cwd || opts.cwd);
      if (!sess) {
        const msg = opts.resume && opts.resume !== 'last' ? `未找到会话：${opts.resume}` : '没有可续跑的会话';
        writeErr(`apicode: ${msg}\n`);
        return { code: EXIT_USAGE, error: msg };
      }
      resumedSession = sess;
      const ag = engine && engine.agent;
      if (ag && Array.isArray(ag.messages)) {
        const hist = (sess.messages || []).filter(m => m && m.role !== 'system');
        if (ag.type === 'anthropic') ag.messages = hist;
        else ag.messages = [ag.messages[0], ...hist];
      }
    }

    // JSON Schema 校验器（--json-schema <文件|内联 JSON>）
    let outputSchema = null;
    if (opts.jsonSchema) {
      try {
        const raw = String(opts.jsonSchema).trim();
        const looksFile = !raw.startsWith('{') && !raw.startsWith('[') && fs.existsSync(raw);
        outputSchema = JSON.parse(looksFile ? fs.readFileSync(raw, 'utf-8') : raw);
      } catch (e) {
        const msg = `--json-schema 解析失败：${e.message}`;
        writeErr(`apicode: ${msg}\n`);
        return { code: EXIT_USAGE, error: msg };
      }
    }

    const abort = new AbortController();
    let timedOut = false;
    let timer = null;
    if (opts.timeout > 0) {
      timer = setTimeout(() => { timedOut = true; try { abort.abort(); } catch (e) { /* ignore */ } }, opts.timeout * 1000);
      if (timer.unref) timer.unref();
    }
    const onSigint = () => { try { abort.abort(); } catch (e) { /* ignore */ } };
    const sig = opts.signal;
    if (sig && typeof sig.addEventListener === 'function') {
      if (sig.aborted) abort.abort(); else sig.addEventListener('abort', onSigint, { once: true });
    } else if (!opts.noSignals && typeof process.on === 'function') {
      try { process.once('SIGINT', onSigint); } catch (e) { /* ignore */ }
    }

    let streamed = false;
    const emit = (ev) => { if (fmt === 'stream-json') writeOut(JSON.stringify(ev) + '\n'); };
    // 非交互模式无法询问用户：默认拒绝危险操作（除非 --auto / mode=auto）
    const confirm = typeof opts.confirm === 'function' ? opts.confirm : async ({ name }) => {
      emit({ type: 'notice', text: `已拒绝危险操作 ${name}（非交互模式默认拒绝；如需自动批准请加 --auto）` });
      return false;
    };
    const startedAt = Date.now();
    let res;
    try {
      res = await engine.sendMessage(prompt, {
        signal: abort.signal,
        onText: (text) => {
          if (fmt === 'text') { writeOut(text); streamed = true; }
          else if (fmt === 'stream-json') emit({ type: 'text', text });
        },
        onReasoning: (text) => { if (fmt === 'stream-json') emit({ type: 'reasoning', text }); },
        onNotice: (text, meta) => {
          if (meta?.verification && !streamed) return; // 非流式结果中已包含该提示
          if (fmt === 'stream-json') emit({ type: 'notice', text });
          else writeErr(text.endsWith('\n') ? text : text + '\n');
        },
        onToolStart: ({ id, name, args }) => { emit({ type: 'tool_start', id, name, args }); },
        onToolResult: ({ id, name, result }) => { emit({ type: 'tool_result', id, name, result: String(result == null ? '' : result).slice(0, 4000) }); },
        confirm
      });
    } catch (e) {
      const aborted = timedOut || abort.signal.aborted || (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'));
      const message = timedOut ? `超时（${opts.timeout} 秒）已中断` : (aborted ? '已中断' : String((e && e.message) || e));
      if (fmt === 'json') writeOut(JSON.stringify({ ok: false, error: message, aborted }) + '\n');
      else if (fmt === 'stream-json') emit({ type: 'error', error: message, aborted });
      else writeErr(`\napicode: ${message}\n`);
      return { code: aborted ? EXIT_ABORTED : EXIT_ERROR, error: message };
    } finally {
      if (timer) clearTimeout(timer);
      if (sig && typeof sig.removeEventListener === 'function') sig.removeEventListener('abort', onSigint);
      else if (!opts.noSignals && typeof process.removeListener === 'function') { try { process.removeListener('SIGINT', onSigint); } catch (e) { /* ignore */ } }
    }

    const content = typeof res.content === 'string' ? res.content : String(res.content == null ? '' : res.content);
    const durationMs = Date.now() - startedAt;

    // 结构化输出校验
    let structured = null;
    if (outputSchema) {
      const ext = extractJson(content);
      if (!ext.ok) {
        const msg = '输出校验失败：' + ext.error;
        if (fmt === 'json') writeOut(JSON.stringify({ ok: false, error: msg, validationErrors: [ext.error] }) + '\n');
        else if (fmt === 'stream-json') emit({ type: 'error', error: msg });
        else writeErr(`\napicode: ${msg}\n`);
        return { code: EXIT_ERROR, error: msg };
      }
      const errs = validateSchema(ext.value, outputSchema);
      if (errs.length) {
        const msg = '输出不符合 --json-schema：' + errs.slice(0, 10).join('; ');
        if (fmt === 'json') writeOut(JSON.stringify({ ok: false, error: msg, validationErrors: errs, result: content }) + '\n');
        else if (fmt === 'stream-json') emit({ type: 'error', error: msg, validationErrors: errs });
        else writeErr(`\napicode: ${msg}\n`);
        return { code: EXIT_ERROR, error: msg, validationErrors: errs };
      }
      structured = ext.value;
    }

    // 保存会话（--resume / --continue / --save-session 时）
    let sessionId = resumedSession ? resumedSession.id : (opts.sessionId || '');
    if (opts.saveSession || opts.resume || opts.continue || opts.sessionId) {
      try {
        const ag = engine && engine.agent;
        const prevDisplay = resumedSession && Array.isArray(resumedSession.display) ? resumedSession.display.slice() : [];
        const display = prevDisplay.concat([{ role: 'user', text: prompt }, { role: 'assistant', text: content }]).slice(-400);
        if (!sessionId) sessionId = sessions.newSessionId();
        sessions.saveSession({
          id: sessionId,
          title: (resumedSession && resumedSession.title) || sessions.makeTitle(prompt),
          model: config.model,
          cwd: resolved.cwd || opts.cwd || process.cwd(),
          createdAt: (resumedSession && resumedSession.createdAt) || Date.now(),
          updatedAt: Date.now(),
          messages: ag && Array.isArray(ag.messages) ? ag.messages : [],
          display
        });
      } catch (e) { /* 保存会话失败不影响结果 */ }
    }
    const todos = typeof engine.getTodos === 'function' ? engine.getTodos() : [];
    const verified = res.verification?.ok !== false;
    const summary = {
      ok: verified,
      verification: res.verification,
      result: content,
      model: config.model,
      api: resolved.api ? resolved.api.name : undefined,
      usage: res.usage || null,
      sessionStats: res.sessionStats || null,
      todos,
      durationMs,
      exitCode: verified ? EXIT_OK : EXIT_ERROR,
      sessionId: sessionId || undefined,
      structured: structured || undefined
    };
    if (fmt === 'json') writeOut(JSON.stringify(summary) + '\n');
    else if (fmt === 'stream-json') emit({ type: 'result', ...summary });
    else {
      if (!streamed && content) writeOut(content);
      if (content && !content.endsWith('\n')) writeOut('\n');
    }
    return { code: summary.exitCode, result: summary };
  } finally {
    if (opts.cwd || resolved.cwd) { try { process.chdir(prevCwd); } catch (e) { /* ignore */ } }
    try {
      const hc = engine && engine.hooksConfig;
      if (hc) await require('./hooks').fireHooks(hc, 'SessionEnd', { cwd: process.cwd() }, { cwd: process.cwd() });
    } catch (e) { /* ignore */ }
    try { if (engine && typeof engine.stopMcp === 'function') engine.stopMcp(); } catch (e) { /* ignore */ }
  }
}

/** 判断 argv 是否属于非交互模式（-p / --print / --help / --version） */
function isPrintInvocation(argv) {
  const list = Array.isArray(argv) ? argv : [];
  if (!list.length) return false;
  return list.some(a => a === '-p' || a === '--print' || a === '--help' || a === '-h' || a === '--version' || a === '-v' || a.startsWith('--output-format'));
}

/** CLI 入口：解析参数并运行，设置 process.exitCode */
async function main(argv, opts = {}) {
  const parsed = parsePrintArgs(argv);
  const res = await runPrint(Object.assign({}, parsed, opts));
  if (res && typeof res.code === 'number') process.exitCode = res.code;
  return res;
}

module.exports = {
  EXIT_OK, EXIT_ERROR, EXIT_USAGE, EXIT_ABORTED, PRINT_HELP,
  parsePrintArgs, readStdin, resolvePrintConfig, runPrint, isPrintInvocation, main
};

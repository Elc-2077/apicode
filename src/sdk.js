/**
 * apicode 可编程 SDK：在 Node.js 程序 / IDE 插件里直接调用 Agent 能力。
 *
 * 用法：
 *   const { createClient, query, run } = require('api-code-cli/src/sdk');
 *   const client = await createClient({ model: 'gpt-4o-mini' });
 *   const res = await client.run('解释 src/index.js');
 *
 *   for await (const ev of query('列出所有 TODO 并修复', { auto: true })) {
 *     if (ev.type === 'text') process.stdout.write(ev.text);
 *     if (ev.type === 'result') console.log(ev.usage);
 *   }
 */

const path = require('path');
const { resolvePrintConfig } = require('./print-mode');

function buildEngineOptions(options = {}) {
  return Object.assign({}, options, {
    // SDK 默认：用户没传 confirm 时，危险操作一律拒绝（除非 mode=auto）
    confirm: typeof options.confirm === 'function' ? options.confirm : async () => false
  });
}

/**
 * 创建一个可复用的会话客户端。
 * @param {object} options 同 resolvePrintConfig 的选项，另支持：
 *   - engine: 直接注入已有 REPLAgentEngine
 *   - EngineClass: 自定义引擎类（测试用）
 *   - mcp: false 时不启动 MCP 服务
 *   - savedConfig / apis: 覆盖本地配置读取
 * @returns {Promise<{engine:object, config:object, model:string, run:Function, stream:Function, fork:Function, getMessages:Function, close:Function}>}
 */
async function createClient(options = {}) {
  const opts = buildEngineOptions(options);
  let engine = opts.engine || null;
  let config = opts.config || null;
  let api = opts.apiInfo || null;
  let model = opts.model || null;
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  if (!engine) {
    const resolved = await resolvePrintConfig(Object.assign({}, opts, { cwd }));
    config = resolved.config;
    api = resolved.api;
    model = resolved.model;
    const EngineClass = opts.EngineClass || require('./repl-agent-engine');
    const prev = process.cwd();
    try {
      if (cwd && cwd !== prev) { try { process.chdir(cwd); } catch (e) { /* ignore */ } }
      engine = new EngineClass(config);
    } finally {
      if (cwd && cwd !== prev) { try { process.chdir(prev); } catch (e) { /* ignore */ } }
    }
  } else {
    config = (engine.agent && engine.agent.config) || {};
    model = engine.agent ? engine.agent.model : (opts.model || '');
  }
  if (opts.mcp !== false && opts.engine == null && typeof engine.startMcp === 'function') {
    try { await engine.startMcp(); } catch (e) { /* MCP 失败不影响 SDK 使用 */ }
  }

  const baseHooks = (hooks = {}) => {
    const confirm = typeof hooks.confirm === 'function' ? hooks.confirm : opts.confirm;
    return Object.assign({}, hooks, { confirm, askUser: hooks.askUser || opts.askUser });
  };

  async function run(prompt, hooks = {}) {
    const res = await engine.sendMessage(String(prompt == null ? '' : prompt), baseHooks(hooks));
    return res;
  }

  /** 异步迭代事件流：text / reasoning / notice / tool_start / tool_result / result / error */
  async function* stream(prompt, hooks = {}) {
    const queue = [];
    let wake = null;
    let finished = false;
    let finalResult = null;
    let failure = null;
    const push = (ev) => { queue.push(ev); if (wake) { const w = wake; wake = null; w(); } };
    const h = baseHooks(hooks);
    const orig = {
      onText: h.onText, onReasoning: h.onReasoning, onNotice: h.onNotice,
      onToolStart: h.onToolStart, onToolResult: h.onToolResult, onComplete: h.onComplete
    };
    h.onText = (text) => { push({ type: 'text', text }); if (orig.onText) orig.onText(text); };
    h.onReasoning = (text) => { push({ type: 'reasoning', text }); if (orig.onReasoning) orig.onReasoning(text); };
    h.onNotice = (text) => { push({ type: 'notice', text }); if (orig.onNotice) orig.onNotice(text); };
    h.onToolStart = (e) => { push({ type: 'tool_start', ...e }); if (orig.onToolStart) orig.onToolStart(e); };
    h.onToolResult = (e) => { push({ type: 'tool_result', ...e, result: String(e && e.result == null ? '' : e.result).slice(0, 4000) }); if (orig.onToolResult) orig.onToolResult(e); };
    const p = engine.sendMessage(String(prompt == null ? '' : prompt), h).then((r) => { finalResult = r; finished = true; if (wake) { const w = wake; wake = null; w(); } })
      .catch((e) => { failure = e; finished = true; if (wake) { const w = wake; wake = null; w(); } });
    while (true) {
      while (queue.length) yield queue.shift();
      if (finished) break;
      await new Promise((resolve) => { wake = resolve; });
    }
    await p;
    if (failure) { yield { type: 'error', error: String((failure && failure.message) || failure) }; return; }
    yield {
      type: 'result',
      verification: finalResult?.verification,
      content: finalResult ? finalResult.content : '',
      usage: finalResult ? finalResult.usage : null,
      sessionStats: finalResult ? finalResult.sessionStats : null
    };
  }

  return {
    engine,
    config,
    api,
    model,
    run,
    stream,
    query: stream,
    /** 会话分叉：返回一个新的独立客户端（上下文复制，后续互不影响） */
    async fork() {
      if (typeof engine.fork !== 'function') throw new Error('当前引擎不支持会话分叉');
      const child = engine.fork();
      return createClient(Object.assign({}, opts, { engine: { sendMessage: child.run.bind(child), getMessages: () => child.messages, agent: child }, config, apiInfo: api, model: child.model }));
    },
    getMessages: () => (typeof engine.getMessages === 'function' ? engine.getMessages() : []),
    getTodos: () => (typeof engine.getTodos === 'function' ? engine.getTodos() : []),
    close() {
      try { if (typeof engine.stopMcp === 'function') engine.stopMcp(); } catch (e) { /* ignore */ }
    }
  };
}

/**
 * 一次性查询：返回异步生成器，逐个产出事件。
 */
async function* query(prompt, options = {}) {
  const client = await createClient(options);
  try {
    yield* client.stream(prompt, options);
  } finally {
    client.close();
  }
}

/** 一次性运行并返回最终结果 { content, usage, sessionStats } */
async function run(prompt, options = {}) {
  const client = await createClient(options);
  try {
    return await client.run(prompt, options);
  } finally {
    client.close();
  }
}

module.exports = { createClient, query, run };

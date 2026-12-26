const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { PassThrough } = require('stream');
const pm = require('../src/print-mode');
const sdk = require('../src/sdk');
const lsp = require('../src/lsp-server');

function sink() {
  let buf = '';
  return { write(s) { buf += s; }, get text() { return buf; } };
}

test('print-mode: parsePrintArgs 解析全部选项与错误', () => {
  const a = pm.parsePrintArgs(['-p', '修复', '测试', '--output-format', 'json', '--auto', '--model', 'gpt-4o', '--max-steps', '30', '--max-tokens', '8000', '--thinking', '--think', 'high', '--cwd', '/tmp', '--timeout', '12', '--allow-outside', '--no-hooks', '--no-memory', '--no-mcp']);
  assert.strictEqual(a.error, '未知选项: --thinking');
  const b = pm.parsePrintArgs(['-p', '修复', '测试', '--output-format=json', '--auto', '--model', 'gpt-4o', '--max-steps', '30', '--max-tokens', '8000', '--think', 'high', '--cwd', '/tmp', '--timeout', '12', '--allow-outside', '--no-hooks', '--no-memory', '--no-mcp', '--api', 'main']);
  assert.strictEqual(b.error, '');
  assert.strictEqual(b.print, true);
  assert.deepStrictEqual(b.promptParts, ['修复', '测试']);
  assert.strictEqual(b.outputFormat, 'json');
  assert.strictEqual(b.auto, true);
  assert.strictEqual(b.model, 'gpt-4o');
  assert.strictEqual(b.maxSteps, 30);
  assert.strictEqual(b.maxTokens, 8000);
  assert.strictEqual(b.think, 'high');
  assert.strictEqual(b.cwd, '/tmp');
  assert.strictEqual(b.timeout, 12);
  assert.strictEqual(b.allowOutside, true);
  assert.strictEqual(b.noHooks, true);
  assert.strictEqual(b.noMemory, true);
  assert.strictEqual(b.noMcp, true);
  assert.strictEqual(b.api, 'main');
  assert.strictEqual(pm.parsePrintArgs(['--', '--不是选项']).promptParts[0], '--不是选项');
  assert.strictEqual(pm.parsePrintArgs(['--output-format', 'xml']).error.includes('不支持的输出格式'), true);
  assert.strictEqual(pm.parsePrintArgs(['--mode', 'bogus']).error.includes('不支持的运行模式'), true);
  assert.strictEqual(pm.parsePrintArgs(['--model']).error.includes('缺少参数'), true);
  assert.strictEqual(pm.parsePrintArgs(['-p', 'x']).print, true);
});

test('print-mode: isPrintInvocation', () => {
  assert.strictEqual(pm.isPrintInvocation([]), false);
  assert.strictEqual(pm.isPrintInvocation(['-p', 'hi']), true);
  assert.strictEqual(pm.isPrintInvocation(['--print', 'hi']), true);
  assert.strictEqual(pm.isPrintInvocation(['--output-format=json', '-p', 'x']), true);
  assert.strictEqual(pm.isPrintInvocation(['--help']), true);
  assert.strictEqual(pm.isPrintInvocation(['-v']), true);
  assert.strictEqual(pm.isPrintInvocation(['chat']), false);
});

test('print-mode: readStdin 管道输入与上限', async () => {
  const s1 = new PassThrough();
  s1.isTTY = true;
  assert.strictEqual(await pm.readStdin({ stdin: s1 }), '');
  const s2 = new PassThrough();
  s2.isTTY = false;
  const p = pm.readStdin({ stdin: s2, maxChars: 5 });
  s2.write('abcdefgh');
  s2.end();
  assert.strictEqual(await p, 'abcde');
  const s3 = new PassThrough();
  s3.isTTY = false;
  const p3 = pm.readStdin({ stdin: s3 });
  s3.end('git diff 内容');
  assert.strictEqual(await p3, 'git diff 内容');
});

test('print-mode: resolvePrintConfig 选择 api / model / 错误', async () => {
  const saved = {
    lastApi: 'b',
    lastModel: 'm-last',
    apis: [{ name: 'a', baseUrl: 'https://a', apiKey: 'ka', model: 'm-a' }, { name: 'b', baseUrl: 'https://b', apiKey: 'kb' }]
  };
  const r = await pm.resolvePrintConfig({ savedConfig: saved });
  assert.strictEqual(r.api.name, 'b');
  assert.strictEqual(r.model, 'm-last');
  assert.strictEqual(r.config.type, 'openai');
  const r2 = await pm.resolvePrintConfig({ savedConfig: saved, api: 'a', model: 'override' });
  assert.strictEqual(r2.model, 'override');
  assert.strictEqual(r2.config.apiKey, 'ka');
  await assert.rejects(() => pm.resolvePrintConfig({ savedConfig: saved, api: 'nope' }), (e) => e.exitCode === pm.EXIT_USAGE && /未找到名为/.test(e.message));
  await assert.rejects(() => pm.resolvePrintConfig({ savedConfig: { apis: [] } }), (e) => e.exitCode === pm.EXIT_USAGE && /未找到已保存/.test(e.message));
  await assert.rejects(() => pm.resolvePrintConfig({ savedConfig: { apis: [{ name: 'a' }] } }), (e) => e.exitCode === pm.EXIT_USAGE && /无法确定.*模型/.test(e.message));
  const r3 = await pm.resolvePrintConfig({ savedConfig: { apis: [{ name: 'a' }] }, fetchModels: async () => ({ models: ['fetched-model'] }) });
  assert.strictEqual(r3.model, 'fetched-model');
  // 环境变量
  process.env.APICODE_MODEL = 'env-model';
  try {
    const r4 = await pm.resolvePrintConfig({ savedConfig: saved, api: 'a' });
    assert.strictEqual(r4.model, 'env-model');
  } finally { delete process.env.APICODE_MODEL; }
});

function fakeEngine(behavior) {
  const calls = [];
  return {
    calls,
    async sendMessage(prompt, hooks) {
      calls.push({ prompt, hooks });
      return behavior(prompt, hooks, calls.length);
    },
    getTodos: () => [{ content: 't1', status: 'pending' }],
    stopMcp() { calls.push({ stop: true }); }
  };
}

test('print-mode: runPrint 文本 / JSON / stream-json / 错误 / 退出码', async () => {
  const resolved = { config: { model: 'm' }, api: { name: 'main' }, cwd: process.cwd() };

  // text：流式写出
  let out = sink(), err = sink();
  const eng = fakeEngine(async (prompt, hooks) => { hooks.onText('你好'); hooks.onText('世界'); return { content: '你好世界', usage: { totalTokens: 3 } }; });
  let r = await pm.runPrint({ stdinText: '', promptParts: ['hi'], outputFormat: 'text', engine: eng, resolved, stdout: out, stderr: err, noSignals: true });
  assert.strictEqual(r.code, pm.EXIT_OK);
  assert.strictEqual(out.text, '你好世界\n');
  assert.strictEqual(eng.calls[0].prompt, 'hi');
  assert.deepStrictEqual(r.result.todos, [{ content: 't1', status: 'pending' }]);
  assert.strictEqual(r.result.ok, true);

  // json
  out = sink();
  r = await pm.runPrint({ stdinText: '', promptParts: ['hi'], outputFormat: 'json', engine: fakeEngine(async () => ({ content: 'res', usage: { totalTokens: 5 } })), resolved, stdout: out, stderr: sink(), noSignals: true });
  const j = JSON.parse(out.text.trim());
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.result, 'res');
  assert.strictEqual(j.model, 'm');
  assert.strictEqual(j.api, 'main');
  assert.strictEqual(j.exitCode, 0);
  assert.deepStrictEqual(j.usage, { totalTokens: 5 });

  // stream-json + 工具事件
  out = sink();
  const engS = fakeEngine(async (prompt, hooks) => { hooks.onText('a'); hooks.onToolStart({ id: '1', name: 'read_file', args: {} }); hooks.onToolResult({ id: '1', name: 'read_file', result: 'x'.repeat(5000) }); return { content: 'a' }; });
  r = await pm.runPrint({ stdinText: '', promptParts: ['hi'], outputFormat: 'stream-json', engine: engS, resolved, stdout: out, stderr: sink(), noSignals: true });
  const evs = out.text.trim().split('\n').map(l => JSON.parse(l));
  assert.ok(evs.some(e => e.type === 'text' && e.text === 'a'));
  const ts = evs.find(e => e.type === 'tool_start');
  assert.strictEqual(ts.name, 'read_file');
  const tr = evs.find(e => e.type === 'tool_result');
  assert.ok(tr.result.length <= 4000);
  assert.strictEqual(evs[evs.length - 1].type, 'result');

  // 管道输入附加
  out = sink();
  const engP = fakeEngine(async () => ({ content: 'ok' }));
  await pm.runPrint({ stdinText: '', promptParts: ['审查'], stdinText: 'diff --git', engine: engP, resolved, stdout: out, stderr: sink(), noSignals: true });
  assert.ok(engP.calls[0].prompt.includes('审查') && engP.calls[0].prompt.includes('--- 标准输入 ---') && engP.calls[0].prompt.includes('diff --git'));

  // 只有管道输入
  out = sink();
  const engP2 = fakeEngine(async () => ({ content: 'ok' }));
  await pm.runPrint({ stdinText: '', promptParts: [], stdinText: 'git diff 数据', engine: engP2, resolved, stdout: out, stderr: sink(), noSignals: true });
  assert.strictEqual(engP2.calls[0].prompt, 'git diff 数据');

  // 没有提示词 → 用法错误 2
  err = sink();
  r = await pm.runPrint({ stdinText: '', promptParts: [], stdinText: '', stdout: sink(), stderr: err, noSignals: true });
  assert.strictEqual(r.code, pm.EXIT_USAGE);
  assert.ok(err.text.includes('缺少提示词'));

  // 参数错误 → 2
  r = await pm.runPrint({ stdinText: '', error: '未知选项: --x', stdout: sink(), stderr: sink() });
  assert.strictEqual(r.code, pm.EXIT_USAGE);

  // 运行异常 → 1
  out = sink(); err = sink();
  r = await pm.runPrint({ stdinText: '', promptParts: ['x'], engine: fakeEngine(async () => { throw new Error('炸了'); }), resolved, stdout: out, stderr: err, noSignals: true });
  assert.strictEqual(r.code, pm.EXIT_ERROR);
  assert.ok(err.text.includes('炸了'));
  assert.strictEqual(r.error, '炸了');

  // 中断 → 130
  out = sink();
  r = await pm.runPrint({ stdinText: '', promptParts: ['x'], outputFormat: 'json', engine: fakeEngine(async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }), resolved, stdout: out, stderr: sink(), noSignals: true });
  assert.strictEqual(r.code, pm.EXIT_ABORTED);
  assert.strictEqual(JSON.parse(out.text.trim()).aborted, true);

  // 帮助与版本
  out = sink();
  r = await pm.runPrint({ stdinText: '', help: true, stdout: out, stderr: sink() });
  assert.strictEqual(r.code, 0);
  assert.ok(out.text.includes('非交互模式'));
  out = sink();
  r = await pm.runPrint({ stdinText: '', version: true, stdout: out, stderr: sink() });
  assert.strictEqual(r.code, 0);
  assert.ok(/^\d+\.\d+\.\d+/.test(out.text.trim()));
});

test('print-mode: 非交互模式默认拒绝危险操作（除非注入 confirm）', async () => {
  let confirm = null;
  const eng = fakeEngine(async (prompt, hooks) => { confirm = hooks.confirm; return { content: 'ok' }; });
  await pm.runPrint({ stdinText: '', promptParts: ['x'], engine: eng, resolved: { config: { model: 'm' }, api: null, cwd: process.cwd() }, stdout: sink(), stderr: sink(), noSignals: true });
  assert.strictEqual(await confirm({ name: 'run_shell' }), false);
});

test('sdk: createClient / run / stream / fork 与注入引擎', async () => {
  const calls = [];
  const fakeEngine = {
    agent: { model: 'fake-model', config: { model: 'fake-model' } },
    async sendMessage(prompt, hooks) {
      calls.push({ prompt, hooks });
      if (hooks.onText) hooks.onText('流');
      if (hooks.onText) hooks.onText('式');
      if (hooks.onToolStart) hooks.onToolStart({ id: '1', name: 'read_file', args: { path: 'a' } });
      if (hooks.onToolResult) hooks.onToolResult({ id: '1', name: 'read_file', result: 'data' });
      return { content: '流式', usage: { totalTokens: 2 }, sessionStats: { turns: 1 } };
    },
    getTodos: () => [],
    getMessages: () => [{ role: 'user', content: 'x' }],
    stopMcp() { calls.push({ stop: true }); }
  };
  const client = await sdk.createClient({ engine: fakeEngine, model: 'fake-model' });
  assert.strictEqual(client.model, 'fake-model');
  const res = await client.run('你好');
  assert.strictEqual(res.content, '流式');
  assert.strictEqual(calls[0].prompt, '你好');
  // 默认 confirm 一律拒绝
  assert.strictEqual(await calls[0].hooks.confirm({ name: 'run_shell' }), false);

  const events = [];
  for await (const ev of client.stream('第二个')) events.push(ev.type + (ev.text ? ':' + ev.text : ''));
  assert.deepStrictEqual(events, ['text:流', 'text:式', 'tool_start', 'tool_result', 'result']);

  // fork：引擎支持 fork 时返回新客户端
  let forked = false;
  const childAgent = {
    model: 'child-model',
    messages: [{ role: 'user', content: 'x' }],
    async run(prompt, hooks) { return { content: 'child:' + prompt, usage: null }; }
  };
  fakeEngine.fork = () => { forked = true; return childAgent; };
  const c2 = await client.fork();
  assert.ok(forked);
  assert.strictEqual(c2.model, 'child-model');
  assert.deepStrictEqual(client.getMessages(), [{ role: 'user', content: 'x' }]);
  client.close();
  assert.ok(calls.some(c => c.stop));

  // query() 一次性事件流
  const q = [];
  for await (const ev of sdk.query('一次', { engine: fakeEngine })) q.push(ev.type);
  assert.strictEqual(q[q.length - 1], 'result');
  assert.ok(q.includes('text'));
  const one = await sdk.run('一次', { engine: fakeEngine });
  assert.strictEqual(one.content, '流式');
});

test('lsp: encodeMessage / createFramer 分帧', () => {
  const msgs = [];
  const f = lsp.createFramer((m) => msgs.push(m));
  const a = lsp.encodeMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const b = lsp.encodeMessage({ jsonrpc: '2.0', id: 2, method: 'shutdown' });
  const all = Buffer.concat([a, b]);
  // 故意切碎喂入
  for (let i = 0; i < all.length; i += 7) f.feed(all.slice(i, i + 7));
  assert.strictEqual(msgs.length, 2);
  assert.strictEqual(msgs[0].method, 'initialize');
  assert.strictEqual(msgs[1].id, 2);
  const { pathToFileURL } = require('url');
  const abs = path.resolve('a b.js');
  assert.strictEqual(lsp.uriToPath(pathToFileURL(abs).toString()), abs);
  assert.strictEqual(lsp.uriToPath('untitled:1'), 'untitled:1');
});

test('lsp: initialize / didOpen / executeCommand / apicode/run / shutdown', async () => {
  const input = new PassThrough();
  const output = sink();
  let exitCode = null;
  const prompts = [];
  const fakeEngine = {
    async sendMessage(prompt, hooks) { prompts.push(prompt); hooks.onText('回答:' + prompt); return { content: '回答:' + prompt, usage: { totalTokens: 1 } }; }
  };
  const server = lsp.createLspServer({ input, output, getEngine: async () => fakeEngine, exitOnExit: false, onExit: () => { exitCode = 1; } });
  const out = [];
  input.on('data', () => {});
  // 通过 _handle 直接驱动并捕获输出
  const origWrite = output.write.bind(output);
  output.write = (chunk) => { out.push(chunk); return true; };
  await server._handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { rootUri: 'file:///tmp/proj' } });
  await server._handle({ jsonrpc: '2.0', method: 'initialized', params: {} });
  await server._handle({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: 'file:///tmp/proj/a.js', languageId: 'javascript', version: 1, text: 'const a = 1;' } } });
  await server._handle({ jsonrpc: '2.0', id: 2, method: 'workspace/executeCommand', params: { command: 'apicode.explain', arguments: [] } });
  await server._handle({ jsonrpc: '2.0', id: 3, method: 'apicode/run', params: { prompt: '解释一下' } });
  await server._handle({ jsonrpc: '2.0', id: 4, method: 'workspace/executeCommand', params: { command: 'apicode.bogus', arguments: [] } });

  const responses = [];
  let buf = Buffer.alloc(0);
  const framer = lsp.createFramer((m) => responses.push(m));
  for (const chunk of out) framer.feed(chunk);
  const byId = (id) => responses.find(r => r.id === id);
  assert.strictEqual(byId(1).result.serverInfo.name, lsp.SERVER_NAME);
  assert.deepStrictEqual(byId(1).result.capabilities.executeCommandProvider.commands, ['apicode.ask', 'apicode.explain', 'apicode.fix']);
  assert.ok(String(byId(2).result).includes('解释'));
  assert.ok(String(byId(2).result).includes('a.js'));
  assert.ok(byId(3).result.content.includes('解释一下'));
  assert.strictEqual(byId(4).error.code, -32602);

  await server._handle({ jsonrpc: '2.0', id: 5, method: 'shutdown' });
  await server._handle({ jsonrpc: '2.0', method: 'exit' });
  assert.strictEqual(exitCode, 1);
  server.dispose();
});

test('SDK 和非交互入口将工具超时与浏览器等待上限传递到 Agent',async t=>{
  const fs=require('node:fs'), os=require('node:os');
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'apicode-time-limits-'));
  t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}));
  const savedConfig={apis:[{name:'mock',type:'openai',apiKey:'local',model:'mock'}],
    toolTimeoutMs:4321,browserFlowStepMs:3000,customTools:[]};
  const {resolvePrintConfig}=require('../src/print-mode');
  const resolved=await resolvePrintConfig({savedConfig,cwd:rootDir,skills:[]});
  assert.equal(resolved.config.toolTimeoutMs,4321);
  const client=await require('../src/sdk').createClient({savedConfig,cwd:rootDir,mcp:false,
    skills:[],toolTimeoutMs:5432,browserFlowStepMs:2000,noMemory:true,noHooks:true});
  try {
    assert.equal(client.engine.agent.config.toolTimeoutMs,5432);
    assert.equal(client.engine.agent._ctx({}).config.browserFlowStepMs,2000);
  } finally { await client.close(); }
});

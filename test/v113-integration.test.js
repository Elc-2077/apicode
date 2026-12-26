const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 隔离 HOME，避免污染真实配置 / 会话 / 备份
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-home-'));
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;
// 这里测试无覆盖项时的默认路径，不能沿用外部测试进程的 APICODE_HOME。
delete process.env.APICODE_HOME;

const { executeTool, previewFor, runShellAsync } = require('../src/agent-tools');
const { createSandbox } = require('../src/sandbox');
const { createCheckpointStore } = require('../src/checkpoints');
const config = require('../src/config');
const sessions = require('../src/sessions');
const { parsePrintArgs, runPrint } = require('../src/print-mode');
const { Logger } = require('../src/logger');
const updater = require('../src/updater');
const Agent = require('../src/agent');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-it-'));
}

test('config: apiKey 写入时加密，读取时透明解密', () => {
  const cfg = { apis: [{ id: '1', name: 'demo', baseUrl: 'https://x', apiKey: 'sk-super-secret-key', type: 'openai' }], lastApi: 'demo' };
  config.saveConfig(cfg);
  // 新用户默认数据目录为 ~/.apicode（旧目录 ~/.api-usage-tracker 仅在已存在时兼容复用）
  assert.ok(config.configPath().startsWith(path.join(FAKE_HOME, '.apicode')));
  const raw = JSON.parse(fs.readFileSync(config.configPath(), 'utf-8'));
  assert.ok(raw.apis[0].apiKey.startsWith('enc:v1:'));
  assert.ok(!JSON.stringify(raw).includes('sk-super-secret-key'));
  const loaded = config.loadConfig();
  assert.equal(loaded.apis[0].apiKey, 'sk-super-secret-key');
  assert.equal(loaded.lastApi, 'demo');
  // 明文旧配置照常读取
  fs.writeFileSync(config.configPath(), JSON.stringify({ apis: [{ name: 'old', apiKey: 'plain-key' }] }));
  assert.equal(config.loadConfig().apis[0].apiKey, 'plain-key');
});

test('logger: 日志与 trace 脱敏', () => {
  const dir = tmpDir('apicode-log-');
  const file = path.join(dir, 'app.log');
  const lg = new Logger({ level: 'debug', file, stderr: false });
  lg.info('call with key sk-1234567890abcdefgh and Bearer abcdefghijklmnopqrstuvwxyz', { apiKey: 'sk-abcdefghijklmnop', nested: { token: 'tok-1234567890' } });
  const line = JSON.parse(fs.readFileSync(file, 'utf-8').trim());
  assert.ok(!line.msg.includes('sk-1234567890abcdefgh'));
  assert.ok(!line.msg.includes('abcdefghijklmnopqrstuvwxyz'));
  assert.equal(line.apiKey, '***');
  assert.equal(line.nested.token, '***');

  const traceFile = path.join(dir, 'trace.jsonl');
  process.env.APICODE_TRACE_FILE = traceFile;
  const tid = lg.startTrace('t');
  const end = lg.startSpan(tid, 'tool.run_shell', { tool: 'run_shell', cmd: 'echo sk-1234567890abcdefgh' });
  end({ status: 'ok', error: 'Bearer abcdefghijklmnopqrstuvwxyz' });
  const sp = JSON.parse(fs.readFileSync(traceFile, 'utf-8').trim());
  assert.ok(!JSON.stringify(sp).includes('sk-1234567890abcdefgh'));
  assert.ok(!JSON.stringify(sp).includes('abcdefghijklmnopqrstuvwxyz'));
  delete process.env.APICODE_TRACE_FILE;
});

test('sessions: find / latest / export / import', () => {
  const cwd = tmpDir('apicode-cwd-');
  const id = sessions.newSessionId();
  sessions.saveSession({ id, title: '测试会话', model: 'm1', cwd, createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', content: 'hi' }], display: [{ role: 'user', text: 'hi' }] });
  assert.equal(sessions.findSession(id).title, '测试会话');
  assert.equal(sessions.findSession(id.slice(0, 6)).id, id);
  assert.equal(sessions.findSession('last').id, id);
  assert.equal(sessions.latestSession(cwd).id, id);
  const json = sessions.exportSession(id);
  assert.ok(json.includes('apicode-session'));
  const imported = sessions.importSession(json);
  assert.ok(imported && imported.id !== id); // 冲突时生成新 id
  assert.equal(imported.title, '测试会话');
  assert.equal(sessions.importSession('not json'), null);
});

test('print-mode: 新参数解析', () => {
  const p = parsePrintArgs(['-p', 'hi', '--resume', 'abc', '--json-schema', 's.json', '--max-cost', '0.5', '--permission-mode', 'acceptEdits', '--sandbox', 'soft', '--protocol', 'responses', '--save-session']);
  assert.equal(p.resume, 'abc');
  assert.equal(p.jsonSchema, 's.json');
  assert.equal(p.maxCost, 0.5);
  assert.equal(p.permissionMode, 'acceptEdits');
  assert.equal(p.sandbox, 'soft');
  assert.equal(p.protocol, 'responses');
  assert.equal(p.saveSession, true);
  assert.equal(parsePrintArgs(['-p', 'x', '--continue']).continue, true);
  assert.equal(parsePrintArgs(['-p', 'x', '--resume']).resume, 'last');
  assert.ok(parsePrintArgs(['-p', 'x', '--sandbox', 'weird']).error);
  assert.ok(parsePrintArgs(['-p', 'x', '--permission-mode', 'weird']).error);
  assert.ok(parsePrintArgs(['-p', 'x', '--protocol', 'weird']).error);
});

function makeFakeEngine(initialMessages) {
  const agent = { type: 'openai', messages: initialMessages || [{ role: 'system', content: 'sys' }], model: 'm' };
  return {
    agent,
    sent: [],
    async sendMessage(prompt, hooks) { this.sent.push(prompt); agent.messages.push({ role: 'user', content: prompt }); agent.messages.push({ role: 'assistant', content: '{"ok":true,"n":2}' }); return { content: '{"ok":true,"n":2}', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; },
    getTodos() { return []; }
  };
}

test('print-mode: --resume / --continue / --save-session / --json-schema', async () => {
  const cwd = tmpDir('apicode-print-');
  const resolved = { config: { model: 'm', apiKey: 'k', baseUrl: 'http://x', type: 'openai', rootDir: cwd }, api: { name: 'demo' }, model: 'm', cwd };
  const out = { write() {} }, err = { write() {} };
  const engine = makeFakeEngine();
  const r1 = await runPrint({ print: true, promptParts: ['第一次'], outputFormat: 'json', resolved, engine, stdinText: '', stdout: out, stderr: err, saveSession: true, noSignals: true });
  assert.equal(r1.code, 0);
  assert.ok(r1.result.sessionId);
  const sid = r1.result.sessionId;
  const saved = sessions.loadSession(sid);
  assert.equal(saved.title, '第一次');
  assert.ok(saved.messages.some(m => m.role === 'assistant'));

  // --resume 恢复历史
  const engine2 = makeFakeEngine();
  const r2 = await runPrint({ print: true, promptParts: ['第二次'], outputFormat: 'json', resolved, engine: engine2, stdinText: '', stdout: out, stderr: err, resume: sid, noSignals: true });
  assert.equal(r2.code, 0);
  assert.ok(engine2.agent.messages.some(m => m.content === '第一次'));
  assert.equal(engine2.agent.messages[0].role, 'system');
  assert.ok(r2.result.sessionId === sid);

  // --continue 取最近一次（当前目录）
  const engine3 = makeFakeEngine();
  const r3 = await runPrint({ print: true, promptParts: ['第三次'], outputFormat: 'json', resolved, engine: engine3, stdinText: '', stdout: out, stderr: err, continue: true, noSignals: true });
  assert.equal(r3.code, 0);
  assert.ok(engine3.agent.messages.some(m => m.content === '第二次'));

  // --resume 不存在 → 用法错误
  const r4 = await runPrint({ print: true, promptParts: ['x'], outputFormat: 'json', resolved, engine: makeFakeEngine(), stdinText: '', stdout: out, stderr: err, resume: 'no-such-id', noSignals: true });
  assert.equal(r4.code, 2);

  // --json-schema 通过
  const schema = { type: 'object', required: ['ok', 'n'], properties: { ok: { type: 'boolean' }, n: { type: 'integer', minimum: 1 } } };
  const r5 = await runPrint({ print: true, promptParts: ['x'], outputFormat: 'json', resolved, engine: makeFakeEngine(), stdinText: '', stdout: out, stderr: err, jsonSchema: JSON.stringify(schema), noSignals: true });
  assert.equal(r5.code, 0);
  assert.deepEqual(r5.result.structured, { ok: true, n: 2 });

  // --json-schema 不通过
  const badSchema = { type: 'object', required: ['ok', 'missing'] };
  const r6 = await runPrint({ print: true, promptParts: ['x'], outputFormat: 'json', resolved, engine: makeFakeEngine(), stdinText: '', stdout: out, stderr: err, jsonSchema: JSON.stringify(badSchema), noSignals: true });
  assert.equal(r6.code, 1);
  assert.ok(r6.error.includes('json-schema'));
});

test('agent-tools: 沙箱拦截危险命令 + 自定义工具 + allowedTools + acceptEdits + checkpoint + 诊断回调', async () => {
  const root = tmpDir('apicode-tool-');
  const sb = createSandbox({ mode: 'soft', rootDir: root });
  const r = await executeTool('run_shell', { command: 'rm -rf /' }, { rootDir: root, mode: 'auto', sandbox: sb });
  assert.ok(r.includes('沙箱拦截'));
  const rOk = await executeTool('run_shell', { command: 'echo hello-sandbox' }, { rootDir: root, mode: 'auto', sandbox: sb });
  assert.ok(rOk.includes('hello-sandbox'));

  const customTools = [{ name: 'custom_ping', description: 'p', parameters: { type: 'object', properties: {} }, run: async (a, ctx) => 'pong:' + ctx.rootDir.length }];
  const rCustom = await executeTool('custom_ping', {}, { rootDir: root, mode: 'auto', customTools });
  assert.ok(rCustom.startsWith('pong:'));

  const rBlocked = await executeTool('read_file', { path: 'a.txt' }, { rootDir: root, mode: 'auto', allowedTools: ['write_file'] });
  assert.ok(rBlocked.includes('工具集限制'));

  // acceptEdits：编辑类自动放行，不需要 confirm；shell 仍需确认
  const f = path.join(root, 'e.txt');
  fs.writeFileSync(f, 'old');
  let asked = 0;
  const confirm = async () => { asked++; return false; };
  const ctxEdit = { rootDir: root, mode: 'default', permissionMode: 'acceptEdits', confirm, readFiles: new Set() };
  await executeTool('read_file', { path: 'e.txt' }, ctxEdit);
  const rEdit = await executeTool('edit_file', { path: 'e.txt', old_string: 'old', new_string: 'new' }, ctxEdit);
  assert.ok(rEdit.includes('已编辑'));
  assert.equal(asked, 0);
  const rShell = await executeTool('run_shell', { command: 'echo hi' }, ctxEdit);
  assert.ok(rShell.includes('拒绝'));
  assert.equal(asked, 1);

  // checkpoint 快照
  const cp = createCheckpointStore({ rootDir: root, dir: path.join(root, '.cp') });
  cp.beginStep('edit');
  fs.writeFileSync(f, 'old2');
  const ctxCp = { rootDir: root, mode: 'auto', checkpoints: cp, readFiles: new Set() };
  await executeTool('read_file', { path: 'e.txt' }, ctxCp);
  await executeTool('edit_file', { path: 'e.txt', old_string: 'old2', new_string: 'new2' }, ctxCp);
  assert.equal(fs.readFileSync(f, 'utf-8'), 'new2');
  const rb = cp.rollbackTo('step-1');
  assert.equal(rb.ok, true);
  assert.equal(fs.readFileSync(f, 'utf-8'), 'old2');

  // 编辑后诊断回灌
  const diagCalls = [];
  const rDiag = await executeTool('write_file', { path: 'd.js', content: 'x' }, {
    rootDir: root, mode: 'auto', readFiles: new Set(),
    diagnostics: async (info) => { diagCalls.push(info.name); return '诊断：1 条错误'; }
  });
  assert.ok(rDiag.includes('诊断：1 条错误'));
  assert.deepEqual(diagCalls, ['write_file']);
});

test('tools-extra: apply_patch / notebook_edit / parallel_tasks / task_status', async () => {
  const root = tmpDir('apicode-extra-');
  const f = path.join(root, 'a.txt');
  fs.writeFileSync(f, 'one\ntwo\nthree\n');
  const patch = '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n';
  const rp = await executeTool('apply_patch', { path: 'a.txt', patch }, { rootDir: root, mode: 'auto', readFiles: new Set([path.resolve(f).toLowerCase()]) });
  assert.ok(rp.includes('已应用补丁'));
  assert.equal(fs.readFileSync(f, 'utf-8'), 'one\nTWO\nthree\n');
  const rpBad = await executeTool('apply_patch', { path: 'a.txt', patch: '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n nope\n-x\n+y\n nope2\n' }, { rootDir: root, mode: 'auto', readFiles: new Set() });
  assert.ok(rpBad.includes('补丁应用失败'));

  const nbFile = path.join(root, 'nb.ipynb');
  fs.writeFileSync(nbFile, JSON.stringify({ cells: [{ cell_type: 'code', metadata: {}, source: ['print(1)'], outputs: [], execution_count: null }], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
  const rnb = await executeTool('notebook_edit', { path: 'nb.ipynb', cell: 0, mode: 'replace', source: 'print(2)\nprint(3)' }, { rootDir: root, mode: 'auto', readFiles: new Set() });
  assert.ok(rnb.includes('已替换'));
  const rnb2 = await executeTool('notebook_edit', { path: 'nb.ipynb', mode: 'append', source: '# md', cell_type: 'markdown' }, { rootDir: root, mode: 'auto', readFiles: new Set() });
  assert.ok(rnb2.includes('已追加'));
  const nb = JSON.parse(fs.readFileSync(nbFile, 'utf-8'));
  assert.equal(nb.cells.length, 2);
  assert.deepEqual(nb.cells[0].source, ['print(2)\n', 'print(3)']);
  assert.equal(nb.cells[1].cell_type, 'markdown');
  const rnb3 = await executeTool('notebook_edit', { path: 'nb.ipynb', cell: 5, mode: 'delete' }, { rootDir: root, mode: 'auto', readFiles: new Set() });
  assert.ok(rnb3.includes('越界'));

  // parallel_tasks
  const seen = [];
  const rpar = await executeTool('parallel_tasks', { tasks: [{ description: 'A', prompt: 'pa' }, { description: 'B', prompt: 'pb', subagent_type: 'x' }] }, {
    rootDir: root, mode: 'auto',
    runSubagent: async (t) => { seen.push(t); return '结果:' + t.description; }
  });
  assert.equal(seen.length, 2);
  assert.equal(seen[1].subagent_type, 'x');
  assert.ok(rpar.includes('结果:A') && rpar.includes('结果:B'));

  // 后台任务状态 / 取消
  const jobs = new Map();
  const cancelCalls = [];
  const rt = await executeTool('task', { description: 'bg', prompt: 'p', background: true }, { rootDir: root, mode: 'auto', runSubagent: async (t) => { assert.equal(t.background, true); jobs.set('bg-1', { id: 'bg-1', description: 'bg', status: 'running', startedAt: Date.now(), result: '' }); return 'started bg-1'; } });
  assert.ok(rt.includes('bg-1'));
  const rs = await executeTool('task_status', { id: 'bg-1' }, { rootDir: root, mode: 'auto', subagentJobs: jobs });
  assert.ok(rs.includes('running'));
  const rc = await executeTool('task_cancel', { id: 'bg-1' }, { rootDir: root, mode: 'auto', cancelSubagent: (id) => { cancelCalls.push(id); return 'cancelled ' + id; } });
  assert.ok(rc.includes('cancelled bg-1'));
});

test('previewFor: 编辑确认预览包含 unified diff', () => {
  const root = tmpDir('apicode-prev-');
  fs.writeFileSync(path.join(root, 'p.js'), 'const a = 1;\nconst b = 2;\n');
  const p = previewFor('edit_file', { path: 'p.js', old_string: 'const b = 2;', new_string: 'const b = 3;' }, root);
  assert.ok(p.includes('--- a/p.js'));
  assert.ok(p.includes('-const b = 2;'));
  assert.ok(p.includes('+const b = 3;'));
  const w = previewFor('write_file', { path: 'p.js', content: 'const a = 9;\nconst b = 2;\n' }, root);
  assert.ok(w.includes('-const a = 1;'));
  assert.ok(w.includes('+const a = 9;'));
});

test('updater: verifyProvenance 校验 DSSE 证明摘要', async () => {
  const integrity = 'sha512-' + Buffer.from('hello-tarball').toString('base64');
  const digestHex = Buffer.from('hello-tarball').toString('hex');
  const stmt = { subject: [{ name: 'pkg', digest: { sha512: digestHex } }] };
  const payload = Buffer.from(JSON.stringify(stmt)).toString('base64');
  const fetchOk = async (url) => {
    assert.ok(url.includes('/-/npm/v1/attestations/'));
    return { ok: true, status: 200, json: async () => ({ attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: { dsseEnvelope: { payload } } }] }) };
  };
  const ok = await updater.verifyProvenance('1.0.0', integrity, { registry: 'https://r.example', fetchImpl: fetchOk });
  assert.equal(ok.verified, true);
  const mismatch = await updater.verifyProvenance('1.0.0', 'sha512-' + Buffer.from('other').toString('base64'), { registry: 'https://r.example', fetchImpl: fetchOk });
  assert.equal(mismatch.verified, false);
  assert.equal(mismatch.hasAttestation, true);
  const none = await updater.verifyProvenance('1.0.0', integrity, { registry: 'https://r.example', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ attestations: [] }) }) });
  assert.equal(none.verified, false);
  assert.equal(none.hasAttestation, false);
  const http404 = await updater.verifyProvenance('1.0.0', integrity, { registry: 'https://r.example', fetchImpl: async () => ({ ok: false, status: 404 }) });
  assert.equal(http404.verified, false);
});

test('agent: Responses 协议循环（注入 fake fetch）与预算上限', async () => {
  const root = tmpDir('apicode-resp-');
  const sse = [
    'data: {"type":"response.output_text.delta","delta":"你好"}',
    '',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15}}}',
    ''
  ].join('\n');
  const enc = new TextEncoder();
  const origFetch = global.fetch;
  global.fetch = async (url, init) => {
    assert.ok(String(url).endsWith('/v1/responses'));
    return { ok: true, status: 200, body: { getReader: () => { let done = false; return { read: async () => done ? { done: true } : (done = true, { done: false, value: enc.encode(sse) }) }; } } };
  };
  try {
    const a = new Agent({ apiKey: 'k', baseUrl: 'https://api.example.com', model: 'gpt-4o-mini', type: 'openai', protocol: 'responses', rootDir: root, skills: [], hooksConfig: {}, memory: null });
    const texts = [];
    const res = await a.run('hi', { onText: (t) => texts.push(t) });
    assert.equal(res.content, '你好');
    assert.deepEqual(texts, ['你好']);
    assert.equal(a.usage.inputTokens, 10);
    assert.ok(a.cost.totalUSD > 0);
  } finally {
    global.fetch = origFetch;
  }

  // 预算已超 → 直接停止，不发请求
  const b = new Agent({ apiKey: 'k', baseUrl: 'https://api.example.com', model: 'gpt-4o-mini', type: 'openai', protocol: 'responses', rootDir: root, skills: [], hooksConfig: {}, memory: null, budgetUSD: 0.000001 });
  b.cost.add('gpt-4o-mini', { inputTokens: 100000, outputTokens: 100000 });
  const notices = [];
  const r2 = await b.run('hi', { onNotice: (t) => notices.push(t) });
  assert.equal(r2.budgetExceeded, true);
  assert.ok(notices.join('').includes('预算'));
});

test('agent: 类型化子 Agent 定义、后台任务与取消', async () => {
  const root = tmpDir('apicode-sub-');
  const dir = path.join(root, '.apicode', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'helper.md'), '---\nname: helper\ndescription: 帮手\ntools: read_file\n---\n只读分析。');
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: root, skills: [], hooksConfig: {}, memory: null });
  const missing = await a._runSubagent({ description: 'x', prompt: 'y', subagent_type: 'nope' });
  assert.ok(missing.includes('未找到子 Agent 类型'));
  // 用 fake _execSubagent 验证后台任务流程
  a._execSubagent = async (task, def, desc, hooks) => {
    assert.equal(def.name, 'helper');
    await new Promise((resolve, reject) => { if (hooks.signal.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); hooks.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); setTimeout(resolve, 20); });
    return 'done';
  };
  const started = await a._runSubagent({ description: '后台', prompt: 'p', subagent_type: 'helper', background: true });
  assert.ok(started.includes('bg-'));
  const id = /bg-[a-z0-9-]+/.exec(started)[0];
  assert.equal(a.subagentJobs.get(id).status, 'running');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(a.subagentJobs.get(id).status, 'done');
  assert.equal(a.subagentJobs.get(id).result, 'done');
  // 取消
  a._execSubagent = (task, def, desc, hooks) => new Promise((resolve, reject) => { hooks.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
  const started2 = await a._runSubagent({ description: '长任务', prompt: 'p', subagent_type: 'helper', background: true });
  const id2 = /bg-[a-z0-9-]+/.exec(started2)[0];
  const c = a._cancelSubagent(id2);
  assert.ok(c.includes('已取消'));
  assert.equal(a.subagentJobs.get(id2).status, 'cancelled');
});

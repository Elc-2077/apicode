const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Agent = require('../src/agent');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-agent-'));
}

function makeAgent(overrides = {}) {
  const rootDir = overrides.rootDir || tmpDir();
  return new Agent(Object.assign({
    type: 'openai', apiKey: 'test-key', model: 'gpt-4o', baseUrl: 'https://api.example.com',
    rootDir, reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false
  }, overrides));
}

test('agent: maxSteps 默认 100，可配置 / Infinity / 环境变量', () => {
  const a = makeAgent();
  assert.strictEqual(a.maxSteps, 100);
  assert.strictEqual(makeAgent({ maxSteps: 5 }).maxSteps, 5);
  assert.strictEqual(makeAgent({ maxSteps: Infinity }).maxSteps, Infinity);
  const prev = process.env.APICODE_MAX_STEPS;
  process.env.APICODE_MAX_STEPS = '17';
  try {
    assert.strictEqual(makeAgent().maxSteps, 17);
    assert.strictEqual(makeAgent({ maxSteps: 3 }).maxSteps, 3);
  } finally {
    if (prev === undefined) delete process.env.APICODE_MAX_STEPS; else process.env.APICODE_MAX_STEPS = prev;
  }
});

test('agent: _maxTokensFor 按模型窗口与思考预算自适应', () => {
  const a = makeAgent({ model: 'gpt-4o' });
  const small = a._maxTokensFor(0);
  assert.ok(small > 1024 && small <= 16384, 'small=' + small);
  const b = makeAgent({ model: 'gpt-4o', maxOutputTokens: 8000 });
  assert.strictEqual(b._maxTokensFor(0), 8000);
  const c = makeAgent({ model: 'gpt-4o', maxOutputTokens: 999999 });
  // 显式指定的上限不再被模型表截断，只受上下文窗口余量约束
  assert.ok(c._maxTokensFor(0) > 16384 && c._maxTokensFor(0) <= 128000, 'c=' + c._maxTokensFor(0));
  // 不限（max）同样用尽窗口余量
  const e = makeAgent({ model: 'gpt-4o', maxOutputTokens: 'max' });
  assert.strictEqual(e._maxTokensFor(0), 128000 - e.contextTokens() - 2048);
  // OpenAI 兼容通道不预留 Anthropic 思考预算
  assert.strictEqual(makeAgent({ model: 'claude-sonnet-5-5', reasoningEffort: 'high' })._maxTokensFor(0), 64000);
  const d = makeAgent({ type: 'anthropic', model: 'claude-sonnet-5-5', reasoningEffort: 'high' });
  // 64000 - 10000（high 思考预算）= 54000
  assert.strictEqual(d._maxTokensFor(0), 54000);
  assert.strictEqual(d._maxTokensFor(16000), 48000);
});

test('agent: contextTokens / compactPartial 局部压缩', () => {
  const a = makeAgent();
  const before = a.contextTokens();
  assert.ok(before > 0);
  a.messages.push({ role: 'user', content: '看一下这个文件' });
  a.messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] });
  a.messages.push({ role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(8000) });
  a.messages.push({ role: 'assistant', content: '看完了，结论如下' });
  a.messages.push({ role: 'user', content: '再总结一次' });
  const big = a.contextTokens();
  assert.ok(big > before);
  const r = a.compactPartial({ keepLast: 2 });
  assert.strictEqual(r.changed, 1);
  assert.ok(r.afterTokens < r.beforeTokens, JSON.stringify({ b: r.beforeTokens, a: r.afterTokens }));
  assert.strictEqual(a.messages.length, 6);
  // 主线保留：最后一条用户消息仍在
  assert.strictEqual(a.lastUserText(), '再总结一次');
  assert.strictEqual(a.partialCompactions, 1);
});

test('agent: editLastUser / lastUserIndex / lastUserText', () => {
  const a = makeAgent();
  assert.strictEqual(a.lastUserIndex(), -1);
  assert.strictEqual(a.editLastUser('x'), -1);
  a.messages.push({ role: 'user', content: '第一问' });
  a.messages.push({ role: 'assistant', content: '答' });
  a.messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }] });
  assert.strictEqual(a.lastUserText(), '第一问');
  const idx = a.editLastUser('改过的问题');
  assert.strictEqual(idx, 1); // 下标 0 是 system 消息
  assert.strictEqual(a.messages.length, 2);
  assert.strictEqual(a.messages[1].content, '改过的问题');
  // Anthropic 多模态文本块
  a.messages.push({ role: 'user', content: [{ type: 'text', text: '带图' }, { type: 'image', source: {} }] });
  assert.strictEqual(a.lastUserText(), '带图');
});

test('agent: fork 会话分叉（上下文复制、互不影响）', () => {
  const rootDir = tmpDir();
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'a', 'utf8');
  const a = makeAgent({ rootDir, todos: [{ content: 't1', status: 'pending' }] });
  a.messages.push({ role: 'user', content: '原始问题' });
  a.messages.push({ role: 'assistant', content: '原始回答' });
  a.readFiles.add('x');
  const child = a.fork();
  assert.notStrictEqual(child, a);
  assert.deepStrictEqual(child.messages, a.messages);
  child.messages.push({ role: 'user', content: '子会话新消息' });
  assert.strictEqual(a.messages.length, 3);
  assert.notStrictEqual(child.readFiles, a.readFiles);
  assert.ok(child.readFiles.has('x'));
  child.todos.push({ content: 't2', status: 'pending' });
  assert.strictEqual(a.todos.length, 1);
  child.todos[0].content = 'changed';
  assert.strictEqual(a.todos[0].content, 't1');
  // 覆盖参数
  const child2 = a.fork({ model: 'gpt-4.1' });
  assert.strictEqual(child2.model, 'gpt-4.1');
});

test('agent: _ctx 暴露安全与上下文相关字段', () => {
  const rootDir = tmpDir();
  const permissions = { allow: ['read_file'] };
  const a = makeAgent({ rootDir, permissions, allowOutsideProject: true });
  const ctx = a._ctx({ confirm: () => true });
  assert.strictEqual(ctx.rootDir, rootDir);
  assert.strictEqual(ctx.permissions, permissions);
  assert.strictEqual(ctx.readFiles, a.readFiles);
  assert.strictEqual(ctx.todos, a.todos);
  assert.strictEqual(ctx.sessionState, a.sessionState);
  assert.strictEqual(ctx.allowOutside, true);
  assert.strictEqual(ctx.requireReadBeforeWrite, true);
  assert.strictEqual(typeof ctx.onRemember, 'function');
  assert.strictEqual(typeof ctx.runSubagent, 'function');
  assert.ok(ctx.logger);
  assert.strictEqual(ctx.mode, 'default');
  // 关闭 hooks 时 ctx.hooks 为 null
  const b = makeAgent({ hooksEnabled: false });
  assert.strictEqual(b._ctx({}).hooks, null);
});

test('agent: 长期记忆拼进 system prompt，refreshMemory 热更新', () => {
  const rootDir = tmpDir();
  fs.mkdirSync(path.join(rootDir, '.apicode'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, '.apicode', 'memory.md'), '- 项目约定：使用 node:test\n', 'utf8');
  const a = makeAgent({ rootDir, memoryEnabled: undefined, memory: undefined });
  assert.ok(a.systemPrompt.includes('使用 node:test'), a.systemPrompt.slice(-300));
  // 再追加一条并 refreshMemory
  fs.appendFileSync(path.join(rootDir, '.apicode', 'memory.md'), '- 项目约定：提交信息用中文\n', 'utf8');
  assert.ok(!a.systemPrompt.includes('提交信息用中文'));
  a.refreshMemory();
  assert.ok(a.systemPrompt.includes('提交信息用中文'));
  // memoryEnabled=false 时不加载
  const b = makeAgent({ rootDir, memoryEnabled: false, memory: undefined });
  assert.ok(!b.systemPrompt.includes('使用 node:test'));
});

test('agent: _runSubagent 嵌套上限与 token 计入父 Agent', async () => {
  const a = makeAgent();
  const deep = makeAgent({ depth: 2 });
  const r = await deep._runSubagent({ description: 'd', prompt: 'p' });
  assert.ok(r.includes('嵌套层级已达上限'));

  // 父 Agent 替换 _runAnthropic 模拟子 Agent 运行
  const orig = Agent.prototype.run;
  Agent.prototype.run = async function (msg) { return { content: '子结果:' + msg, usage: this.usage }; };
  try {
    const notices = [];
    const out = await a._runSubagent({ description: '调研', prompt: '做事' }, { onNotice: (t) => notices.push(t) });
    assert.strictEqual(out, '子结果:做事');
    assert.ok(notices.some(n => n.includes('子 Agent 启动')) && notices.some(n => n.includes('子 Agent 完成')));
  } finally {
    Agent.prototype.run = orig;
  }
});

test('agent: UserPromptSubmit hook 可拦截提示词', async () => {
  const rootDir = tmpDir();
  const a = makeAgent({
    rootDir,
    hooksConfig: { UserPromptSubmit: [{ matcher: '*', command: 'node -e "console.error(\'blocked-by-hook\'); process.exit(2)"', timeout: 10000 }] }
  });
  const res = await a.run('你好');
  assert.ok(res.content.includes('拦截') && res.content.includes('blocked-by-hook'), res.content);
  // 没有把消息加入历史（被拦截直接返回）
  assert.strictEqual(a.messages.filter(m => m.role === 'user').length, 0);
  // 关闭 hooks 后不拦截
  a.hooksEnabled = false;
  const orig = Agent.prototype._runOpenAI;
  Agent.prototype._runOpenAI = async function () { return { content: '正常回答', usage: this.usage }; };
  try {
    const ok = await a.run('你好');
    assert.strictEqual(ok.content, '正常回答');
  } finally {
    Agent.prototype._runOpenAI = orig;
  }
});

test('agent: setPermissions / setHooks / getTodos 热更新', () => {
  const a = makeAgent();
  a.setPermissions({ deny: ['run_shell(rm*)'] });
  assert.deepStrictEqual(a.permissions, { deny: ['run_shell(rm*)'] });
  a.setHooks({ Stop: [] });
  assert.deepStrictEqual(a.hooksConfig, { Stop: [] });
  a.todos.push({ content: 'x', status: 'pending' });
  assert.strictEqual(a.getTodos().length, 1);
  assert.strictEqual(a.allowOutside, false);
  assert.strictEqual(a.requireReadBeforeWrite, true);
});

test('agent: 托管通道惰性解析（azure 需要 baseUrl）', async () => {
  const a = new Agent({ type: 'azure', apiKey: 'k', model: 'dep', rootDir: tmpDir(), agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false });
  assert.strictEqual(a.client, null);
  await assert.rejects(() => a._ensureClient(), /baseUrl/);
});

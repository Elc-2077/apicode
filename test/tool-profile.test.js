const test = require('node:test');
const assert = require('node:assert');
const {
  CORE_TOOLS, LAZY_TOOLS, SEARCH_TOOLS_TOOL, TOOL_GROUPS, EXTENSION_GROUPS,
  normalizeToolProfile, resolveProfileName, expandEnabledTools, resolveToolProfile
} = require('../src/tool-profile');
const { TOOL_SCHEMAS } = require('../src/agent-tools');
const Agent = require('../src/agent');

test('tool-profile: 核心工具 7~9 个且都在 TOOL_SCHEMAS 中', () => {
  assert.ok(CORE_TOOLS.length >= 7 && CORE_TOOLS.length <= 9, `core=${CORE_TOOLS.length}`);
  const names = new Set(TOOL_SCHEMAS.map(t => t.name));
  for (const n of CORE_TOOLS) assert.ok(names.has(n), `missing core schema: ${n}`);
  // 核心工具覆盖 读/写/改/搜/终端/子任务
  for (const n of ['read_file', 'write_file', 'edit_file', 'glob', 'grep', 'run_shell', 'task']) {
    assert.ok(CORE_TOOLS.includes(n), n);
  }
  // 浏览器 / 语音 / 电脑控制 / Git 等默认不在核心
  for (const n of ['browser_open', 'transcribe_audio', 'computer_screenshot', 'git_status', 'web_search']) {
    assert.ok(!CORE_TOOLS.includes(n), n);
  }
  // lazy 档 = Core-9 + search_tools；search_tools 本身不在 core，也不是可解锁的扩展分组
  assert.deepStrictEqual(LAZY_TOOLS, CORE_TOOLS.concat([SEARCH_TOOLS_TOOL]));
  assert.ok(names.has(SEARCH_TOOLS_TOOL));
  assert.ok(!CORE_TOOLS.includes(SEARCH_TOOLS_TOOL));
  assert.ok(!EXTENSION_GROUPS.includes('core'));
  for (const g of EXTENSION_GROUPS) assert.ok(TOOL_GROUPS[g].length > 0, g);
});

test('tool-profile: normalize / expand / resolve', () => {
  assert.strictEqual(normalizeToolProfile('full'), 'full');
  assert.strictEqual(normalizeToolProfile('ALL'), 'full');
  assert.strictEqual(normalizeToolProfile('core'), 'core');
  assert.strictEqual(normalizeToolProfile(''), 'lazy');
  assert.strictEqual(normalizeToolProfile(undefined), 'lazy');
  assert.strictEqual(normalizeToolProfile('weird'), 'lazy');
  assert.strictEqual(resolveProfileName({}), 'lazy');
  assert.strictEqual(resolveProfileName({ toolProfile: 'core' }), 'core');
  assert.strictEqual(resolveProfileName({ env: { APICODE_TOOL_PROFILE: 'full' } }), 'full');
  assert.strictEqual(resolveProfileName({ toolProfile: 'core', env: { APICODE_TOOL_PROFILE: 'full' } }), 'core');
  const ex = expandEnabledTools(['git', 'web_search', 'browser']);
  assert.ok(ex.includes('git_status') && ex.includes('web_search') && ex.includes('browser_open'));
  assert.ok(expandEnabledTools('git,web').includes('web_fetch'));
  // 默认 lazy：Core-9 + search_tools
  const def = resolveToolProfile({});
  assert.ok(def instanceof Set);
  assert.strictEqual(def.size, LAZY_TOOLS.length);
  assert.ok(def.has(SEARCH_TOOLS_TOOL) && def.has('read_file') && !def.has('git_status'));
  // 显式 core：只有 Core-9
  const strict = resolveToolProfile({ toolProfile: 'core' });
  assert.strictEqual(strict.size, CORE_TOOLS.length);
  assert.ok(!strict.has(SEARCH_TOOLS_TOOL));
  assert.strictEqual(resolveToolProfile({ toolProfile: 'full' }), null);
  assert.strictEqual(resolveToolProfile({ allowedTools: ['read_file'] }), null);
  const withGit = resolveToolProfile({ enabledTools: ['git'] });
  assert.ok(withGit.has('git_status') && withGit.has('read_file') && withGit.has(SEARCH_TOOLS_TOOL));
  assert.ok(!withGit.has('browser_open'));
  // 环境变量
  assert.strictEqual(resolveToolProfile({ env: { APICODE_TOOL_PROFILE: 'full' } }), null);
  assert.ok(resolveToolProfile({ env: { APICODE_ENABLED_TOOLS: 'computer' } }).has('computer_click'));
});

function fakeOpenAI(capture, script) {
  return {
    chat: {
      completions: {
        create: async (opts) => {
          capture.push(opts);
          const next = script ? script(capture.length - 1, opts) : null;
          return (async function* () {
            if (next && next.toolCall) {
              yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: next.toolCall.name, arguments: JSON.stringify(next.toolCall.args || {}) } }] } }] };
              yield { choices: [{ delta: {}, finish_reason: 'tool_use' }] };
              yield { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } };
              return;
            }
            yield { choices: [{ delta: { content: (next && next.text) || 'ok' } }] };
          })();
        }
      }
    }
  };
}

async function toolsSeenByModel(extraConfig, extraSetup) {
  const requests = [];
  const agent = new Agent(Object.assign({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(),
    maxSteps: 1
  }, extraConfig));
  agent.client = fakeOpenAI(requests);
  if (extraSetup) extraSetup(agent);
  await agent.run('hi');
  return requests[0].tools.map(t => t.function.name);
}

test('tool-profile: 默认（lazy）只暴露 Core-9 + search_tools，且 search_tools 在末尾', async () => {
  const names = await toolsSeenByModel({});
  assert.deepStrictEqual(names.slice().sort(), LAZY_TOOLS.slice().sort());
  assert.strictEqual(names.length, CORE_TOOLS.length + 1);
  assert.strictEqual(names[names.length - 1], SEARCH_TOOLS_TOOL);
  // 显式 core：只有 Core-9
  const core = await toolsSeenByModel({ toolProfile: 'core' });
  assert.deepStrictEqual(core.slice().sort(), CORE_TOOLS.slice().sort());
});

test('tool-profile: enabledTools 按组 / 按名启用，toolProfile=full 暴露全部', async () => {
  const withGit = await toolsSeenByModel({ enabledTools: ['git'] });
  assert.ok(withGit.includes('git_status'));
  assert.ok(withGit.includes('read_file'));
  assert.ok(withGit.includes(SEARCH_TOOLS_TOOL));
  assert.ok(!withGit.includes('browser_open'));
  assert.strictEqual(withGit.length, CORE_TOOLS.length + 1 + TOOL_GROUPS.git.length);
  // enabledTools 启用的工具是基础工具，不在末尾的 search_tools 之后
  assert.notStrictEqual(withGit[withGit.length - 1], 'git_status');

  const full = await toolsSeenByModel({ toolProfile: 'full' });
  // full 档一次性暴露全部内置工具；search_tools 只在 lazy 档有意义，full 下不出现
  assert.strictEqual(full.length, TOOL_SCHEMAS.length - 1);
  assert.ok(full.includes('browser_open') && full.includes('computer_screenshot'));
  assert.ok(!full.includes(SEARCH_TOOLS_TOOL));
});

test('tool-profile: MCP / 自定义插件工具始终暴露，不受 lazy / core 档限制', async () => {
  const names = await toolsSeenByModel({}, (agent) => {
    agent.mcp = { toolSchemas: () => [{ name: 'mcp_weather', description: 'w', parameters: { type: 'object', properties: {} } }] };
  });
  assert.ok(names.includes('mcp_weather'));
  assert.ok(!names.includes('browser_open'));
  assert.strictEqual(names.length, CORE_TOOLS.length + 1 + 1);
  // 顺序：基础工具（Core-9 + search_tools）→ MCP / 自定义 → 动态解锁
  assert.strictEqual(names[CORE_TOOLS.length], SEARCH_TOOLS_TOOL);
  assert.strictEqual(names[names.length - 1], 'mcp_weather');
});

test('tool-profile: 系统提示只提及实际启用的工具（lazy 附扩展分组目录，core 无）', () => {
  const base = { type: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', rootDir: process.cwd(), agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false };
  const lazy = new Agent(Object.assign({}, base));
  assert.ok(lazy.systemPrompt.includes('edit_file') && lazy.systemPrompt.includes('write_file') && lazy.systemPrompt.includes('todo_write'));
  assert.ok(lazy.systemPrompt.includes(SEARCH_TOOLS_TOOL));
  // 扩展分组目录只在初始化时附一行，不逐个列出扩展工具名
  assert.ok(lazy.systemPrompt.includes('git / web'));
  for (const t of ['batch_edit', 'run_build', 'run_tests', 'code_review', 'ast_edit', 'web_search', 'remember', 'git_status', 'git_diff']) {
    assert.ok(!lazy.systemPrompt.includes(t), 'lazy 提示词不应提及 ' + t);
  }
  const core = new Agent(Object.assign({}, base, { toolProfile: 'core' }));
  assert.ok(core.systemPrompt.includes('edit_file') && core.systemPrompt.includes('write_file'));
  assert.ok(!core.systemPrompt.includes(SEARCH_TOOLS_TOOL));
  const withGit = new Agent(Object.assign({}, base, { enabledTools: ['git'] }));
  assert.ok(withGit.systemPrompt.includes('git_status'));
  assert.ok(!withGit.systemPrompt.includes('web_search'));
  const full = new Agent(Object.assign({}, base, { toolProfile: 'full' }));
  for (const t of ['batch_edit', 'run_build', 'run_tests', 'code_review', 'ast_edit', 'web_search', 'remember', 'git_status']) {
    assert.ok(full.systemPrompt.includes(t), 'full 提示词应提及 ' + t);
  }
});

test('tool-profile: lazy 档 search_tools 解锁后追加在工具列表末尾，前缀逐字节稳定、systemPrompt 不变', async () => {
  const requests = [];
  const agent = new Agent({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(), maxSteps: 4
  });
  let release = false;
  agent.client = fakeOpenAI(requests, (i) => {
    if (i === 0) return { toolCall: { name: SEARCH_TOOLS_TOOL, args: { groups: ['git'] } } };
    return { text: 'ok' };
  });
  const sysBefore = agent.systemPrompt;
  const sysMsgBefore = agent.messages[0].content;
  await agent.run('列出 git 状态');

  assert.ok(requests.length >= 2, '应至少有两次请求（解锁前后）');
  const t0 = requests[0].tools.map(t => t.function.name);
  const t1 = requests[1].tools.map(t => t.function.name);
  assert.deepStrictEqual(t0, LAZY_TOOLS.slice());
  assert.deepStrictEqual(t1.slice(0, t0.length), t0, '解锁前的前缀必须逐字节不变');
  const appended = t1.slice(t0.length);
  assert.deepStrictEqual(appended, TOOL_GROUPS.git.filter(n => !t0.includes(n)));
  // 前缀整体（tools 数组）逐字节一致
  assert.strictEqual(JSON.stringify(requests[1].tools.slice(0, t0.length)), JSON.stringify(requests[0].tools));
  // 系统提示不被改写
  assert.strictEqual(agent.systemPrompt, sysBefore);
  assert.strictEqual(agent.messages[0].content, sysMsgBefore);
  assert.strictEqual(requests[1].messages[0].content, sysMsgBefore);
  // 会话级动态集合
  assert.deepStrictEqual(agent.sessionState.unlockedTools, appended);
  // 解锁的工具在执行层同样通过 _toolAllowed
  for (const n of appended) assert.ok(agent._toolAllowed(n), n);
  // 第二步不再解锁其他工具，列表保持稳定
  assert.deepStrictEqual(requests[1].tools.map(t => t.function.name), t1);
  void release;
});

test('tool-profile: search_tools 按关键词 / names 解锁；list 返回目录；重复调用不重复追加', async () => {
  const agent = new Agent({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(), maxSteps: 1
  });
  const catalog = agent._searchTools({ list: true });
  assert.ok(catalog.includes('工具分组目录'));
  for (const g of EXTENSION_GROUPS) assert.ok(catalog.includes(g), g);
  const empty = agent._searchTools({});
  assert.ok(empty.includes('工具分组目录'));
  // 显式工具名
  const r1 = agent._searchTools({ names: ['git_status', 'no_such_tool'] });
  assert.ok(r1.includes('已解锁') && r1.includes('git_status'));
  assert.ok(r1.includes('未知内置工具 no_such_tool'));
  assert.deepStrictEqual(agent.sessionState.unlockedTools, ['git_status']);
  // 重复调用：不重复追加
  const r2 = agent._searchTools({ names: ['git_status'] });
  assert.ok(r2.includes('已在之前的步骤解锁'));
  assert.deepStrictEqual(agent.sessionState.unlockedTools, ['git_status']);
  // 关键词
  const r3 = agent._searchTools({ query: 'web_search' });
  assert.ok(r3.includes('web_search'));
  assert.ok(agent.sessionState.unlockedTools.includes('web_search'));
  // 解锁后的工具出现在基础工具 + search_tools 之后的末尾
  const names = agent._activeToolSchemas().map(t => t.name);
  assert.deepStrictEqual(names.slice(0, LAZY_TOOLS.length), LAZY_TOOLS.slice());
  assert.deepStrictEqual(names.slice(LAZY_TOOLS.length), ['git_status', 'web_search']);
  // core 档不支持 search_tools
  const core = new Agent({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(), toolProfile: 'core', maxSteps: 1
  });
  assert.ok(core._searchTools({ groups: ['git'] }).includes('不是 lazy'));
  assert.ok(!core._activeToolSchemas().some(t => t.name === SEARCH_TOOLS_TOOL));
});

test('tool-profile: 子 Agent 白名单（allowedTools）与 permissions.deny 阻止解锁', async () => {
  const a = new Agent({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(),
    allowedTools: ['read_file', 'grep', SEARCH_TOOLS_TOOL], maxSteps: 1
  });
  assert.strictEqual(a._profileAllowed, null, '白名单是权威白名单，不叠加档位限制');
  assert.ok(a._lazyEnabled(), '白名单显式包含 search_tools 时启用按需解锁');
  const r = a._searchTools({ names: ['git_status', 'browser_open'], groups: ['web'] });
  assert.ok(r.includes('不在当前子 Agent / 白名单允许的工具集内'));
  assert.deepStrictEqual(a.sessionState.unlockedTools, []);
  const names = a._activeToolSchemas().map(t => t.name);
  assert.ok(!names.includes('git_status') && !names.includes('web_search'));
  assert.deepStrictEqual(names.slice().sort(), ['grep', 'read_file', SEARCH_TOOLS_TOOL].sort());

  // 白名单不含 search_tools：保持「白名单即全部」，不出现 search_tools、不可解锁
  const c = new Agent({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(),
    allowedTools: ['read_file', 'git_status'], maxSteps: 1
  });
  assert.ok(!c._lazyEnabled());
  assert.deepStrictEqual(c._activeToolSchemas().map(t => t.name).sort(), ['git_status', 'read_file']);
  assert.ok(c._searchTools({ groups: ['web'] }).includes('不是 lazy'));
  assert.ok(!c.sessionState.unlockedTools.includes('web_search'));

  const b = new Agent({
    type: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-4o', rootDir: process.cwd(),
    permissions: { deny: ['git_commit', 'browser_open'] }, maxSteps: 1
  });
  const rb = b._searchTools({ names: ['git_commit', 'git_status', 'browser_open'], groups: ['git', 'browser'] });
  assert.ok(rb.includes('git_commit 无法解锁（被 permissions.deny 规则禁止）'));
  assert.ok(rb.includes('browser_open 无法解锁（被 permissions.deny 规则禁止）'));
  assert.ok(b.sessionState.unlockedTools.includes('git_status'));
  assert.ok(b.sessionState.unlockedTools.includes('git_diff'));
  const nb = b._activeToolSchemas().map(t => t.name);
  assert.ok(!nb.includes('git_commit') && !nb.includes('browser_open') && !nb.includes('web_search'));
  assert.ok(nb.includes('git_status'));
  // 即使会话状态里被手动塞进被 deny 的工具，也不会暴露
  b.sessionState.unlockedTools.push('git_commit');
  assert.ok(!b._activeToolSchemas().some(t => t.name === 'git_commit'));
});

const test = require('node:test');
const assert = require('node:assert');
const { CORE_TOOLS, TOOL_GROUPS, normalizeToolProfile, expandEnabledTools, resolveToolProfile } = require('../src/tool-profile');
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
});

test('tool-profile: normalize / expand / resolve', () => {
  assert.strictEqual(normalizeToolProfile('full'), 'full');
  assert.strictEqual(normalizeToolProfile('ALL'), 'full');
  assert.strictEqual(normalizeToolProfile(''), 'core');
  assert.strictEqual(normalizeToolProfile('weird'), 'core');
  const ex = expandEnabledTools(['git', 'web_search', 'browser']);
  assert.ok(ex.includes('git_status') && ex.includes('web_search') && ex.includes('browser_open'));
  assert.ok(expandEnabledTools('git,web').includes('web_fetch'));
  const def = resolveToolProfile({});
  assert.ok(def instanceof Set);
  assert.strictEqual(def.size, CORE_TOOLS.length);
  assert.strictEqual(resolveToolProfile({ toolProfile: 'full' }), null);
  assert.strictEqual(resolveToolProfile({ allowedTools: ['read_file'] }), null);
  const withGit = resolveToolProfile({ enabledTools: ['git'] });
  assert.ok(withGit.has('git_status') && withGit.has('read_file'));
  assert.ok(!withGit.has('browser_open'));
  // 环境变量
  assert.strictEqual(resolveToolProfile({ env: { APICODE_TOOL_PROFILE: 'full' } }), null);
  assert.ok(resolveToolProfile({ env: { APICODE_ENABLED_TOOLS: 'computer' } }).has('computer_click'));
});

function fakeOpenAI(capture) {
  return {
    chat: {
      completions: {
        create: async (opts) => {
          capture.push(opts);
          return (async function* () {
            yield { choices: [{ delta: { content: 'ok' } }] };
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

test('tool-profile: 默认只向模型暴露核心工具', async () => {
  const names = await toolsSeenByModel({});
  assert.deepStrictEqual(names.sort(), CORE_TOOLS.slice().sort());
  assert.strictEqual(names.length, CORE_TOOLS.length);
});

test('tool-profile: enabledTools 按组 / 按名启用，toolProfile=full 暴露全部', async () => {
  const withGit = await toolsSeenByModel({ enabledTools: ['git'] });
  assert.ok(withGit.includes('git_status'));
  assert.ok(withGit.includes('read_file'));
  assert.ok(!withGit.includes('browser_open'));
  assert.strictEqual(withGit.length, CORE_TOOLS.length + TOOL_GROUPS.git.length);

  const full = await toolsSeenByModel({ toolProfile: 'full' });
  assert.strictEqual(full.length, TOOL_SCHEMAS.length);
  assert.ok(full.includes('browser_open') && full.includes('computer_screenshot'));
});

test('tool-profile: MCP / 自定义插件工具始终暴露，不受 core 档限制', async () => {
  const names = await toolsSeenByModel({}, (agent) => {
    agent.mcp = { toolSchemas: () => [{ name: 'mcp_weather', description: 'w', parameters: { type: 'object', properties: {} } }] };
  });
  assert.ok(names.includes('mcp_weather'));
  assert.ok(!names.includes('browser_open'));
  assert.strictEqual(names.length, CORE_TOOLS.length + 1);
});

test('tool-profile: 系统提示只提及实际启用的工具', () => {
  const base = { type: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://api.openai.com/v1', rootDir: process.cwd(), agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false };
  const core = new Agent(Object.assign({}, base));
  assert.ok(core.systemPrompt.includes('edit_file') && core.systemPrompt.includes('write_file') && core.systemPrompt.includes('todo_write'));
  for (const t of ['batch_edit', 'run_build', 'run_tests', 'code_review', 'ast_edit', 'web_search', 'remember', 'git_status', 'git_diff']) {
    assert.ok(!core.systemPrompt.includes(t), 'core 提示词不应提及 ' + t);
  }
  const withGit = new Agent(Object.assign({}, base, { enabledTools: ['git'] }));
  assert.ok(withGit.systemPrompt.includes('git_status'));
  assert.ok(!withGit.systemPrompt.includes('web_search'));
  const full = new Agent(Object.assign({}, base, { toolProfile: 'full' }));
  for (const t of ['batch_edit', 'run_build', 'run_tests', 'code_review', 'ast_edit', 'web_search', 'remember', 'git_status']) {
    assert.ok(full.systemPrompt.includes(t), 'full 提示词应提及 ' + t);
  }
});

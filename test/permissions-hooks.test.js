const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const perm = require('../src/permissions');
const hooks = require('../src/hooks');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-test-'));
}

test('permissions: 规则解析', () => {
  assert.deepStrictEqual(perm.parseRule('run_shell(git status*)'), { action: 'allow', tool: 'run_shell', pattern: 'git status*' });
  assert.deepStrictEqual(perm.parseRule('deny:write_file(../*)'), { action: 'deny', tool: 'write_file', pattern: '../*' });
  assert.deepStrictEqual(perm.parseRule('ask: run_shell'), { action: 'ask', tool: 'run_shell', pattern: null });
  assert.deepStrictEqual(perm.parseRule('read_file'), { action: 'allow', tool: 'read_file', pattern: null });
  assert.deepStrictEqual(perm.parseRule({ action: 'deny', tool: 'run_shell', pattern: 'rm*' }), { action: 'deny', tool: 'run_shell', pattern: 'rm*' });
  assert.strictEqual(perm.parseRule(''), null);
  assert.strictEqual(perm.parseRule('   '), null);
  assert.strictEqual(perm.parseRule(null), null);
});

test('permissions: 通配符', () => {
  assert.ok(perm.globToRegExp('git status*').test('git status --short'));
  assert.ok(!perm.globToRegExp('git status*').test('git push'));
  assert.ok(perm.globToRegExp('**/*.js').test('a/b/c.js'));
  assert.ok(perm.globToRegExp('npm test?').test('npm tests'));
  assert.ok(!perm.globToRegExp('npm test?').test('npm test'));
});

test('permissions: evaluatePermission 优先级 deny > allow > ask', () => {
  const cfg = { permissions: { allow: ['run_shell(git *)', 'read_file'], deny: ['run_shell(git push*)'], ask: ['run_shell'] } };
  assert.strictEqual(perm.evaluatePermission(cfg, 'run_shell', { command: 'git status' }, {}).action, 'allow');
  assert.strictEqual(perm.evaluatePermission(cfg, 'run_shell', { command: 'git push origin main' }, {}).action, 'deny');
  assert.strictEqual(perm.evaluatePermission(cfg, 'run_shell', { command: 'npm test' }, {}).action, 'ask');
  assert.strictEqual(perm.evaluatePermission(cfg, 'read_file', { path: 'a.js' }, {}).action, 'allow');
  assert.strictEqual(perm.evaluatePermission(cfg, 'write_file', { path: 'a.js' }, {}).action, null);
  // 规则数组形式
  const rules = perm.loadRules(cfg);
  assert.strictEqual(perm.evaluatePermission(rules, 'run_shell', { command: 'git push' }, {}).action, 'deny');
});

test('permissions: 路径规则（解析后的绝对路径与原始路径任一命中）', () => {
  const rootDir = tmpDir();
  const cfg = { permissions: { deny: ['write_file(secret/*)'], allow: ['write_file(src/*)'] } };
  assert.strictEqual(perm.evaluatePermission(cfg, 'write_file', { path: 'secret/key.txt' }, { rootDir }).action, 'deny');
  assert.strictEqual(perm.evaluatePermission(cfg, 'write_file', { path: path.join(rootDir, 'secret', 'a.txt') }, { rootDir }).action, 'deny');
  assert.strictEqual(perm.evaluatePermission(cfg, 'write_file', { path: 'src/index.js' }, { rootDir }).action, 'allow');
  // batch_edit 任一目标命中即可
  assert.strictEqual(perm.evaluatePermission(cfg, 'batch_edit', { edits: [{ path: 'src/a.js' }, { path: 'secret/b.txt' }] }, { rootDir }).action, 'deny');
  // MCP 工具前缀通配
  const cfg2 = { permissions: { deny: ['mcp__danger__*'] } };
  assert.strictEqual(perm.evaluatePermission(cfg2, 'mcp__danger__exec', {}, {}).action, 'deny');
  assert.strictEqual(perm.evaluatePermission(cfg2, 'mcp__safe__exec', {}, {}).action, null);
});

test('permissions: rememberRule 与 persistRule', () => {
  const rootDir = tmpDir();
  assert.strictEqual(perm.rememberRule('run_shell', { command: 'git status --short' }, { rootDir }), 'run_shell(git status*)');
  assert.strictEqual(perm.rememberRule('write_file', { path: 'src/a.js' }, { rootDir }), `write_file(${path.join(rootDir, 'src').replace(/\\/g, '/')}/*)`);
  assert.strictEqual(perm.rememberRule('web_search', {}, { rootDir }), 'web_search');
  const cfgFile = path.join(tmpDir(), 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ style: 'code' }), 'utf8');
  perm.persistRule('run_shell(git status*)', cfgFile);
  perm.persistRule('run_shell(git status*)', cfgFile); // 去重
  const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.strictEqual(saved.style, 'code');
  assert.deepStrictEqual(saved.permissions.allow, ['run_shell(git status*)']);
  // 写回后规则立即生效
  assert.strictEqual(perm.evaluatePermission(saved, 'run_shell', { command: 'git status' }, { rootDir }).action, 'allow');
});

test('hooks: matcher 匹配', () => {
  assert.strictEqual(hooks.matcherMatches('*', 'write_file'), true);
  assert.strictEqual(hooks.matcherMatches('', 'write_file'), true);
  assert.strictEqual(hooks.matcherMatches('write_*', 'write_file'), true);
  assert.strictEqual(hooks.matcherMatches('write_*', 'read_file'), false);
  assert.strictEqual(hooks.matcherMatches('run_shell|edit_file', 'edit_file'), true);
});

test('hooks: PreToolUse 拦截（exit 2）与 JSON 决策', async () => {
  const node = JSON.stringify(process.execPath);
  const cfg = { PreToolUse: [{ matcher: 'run_shell', command: `${node} -e "process.exit(2)"`, timeout: 10000 }] };
  const r = await hooks.runHooks(cfg, 'PreToolUse', { tool_name: 'run_shell', tool_input: { command: 'rm -rf /' } });
  assert.strictEqual(r.blocked, true);
  assert.ok(r.reason.length > 0);
  // 不匹配的工具不触发
  const r2 = await hooks.runHooks(cfg, 'PreToolUse', { tool_name: 'read_file', tool_input: {} });
  assert.strictEqual(r2.blocked, false);
  // JSON 输出 additionalContext + 放行
  const script = "console.log(JSON.stringify({additionalContext:'额外上下文'}))";
  const cfg2 = { UserPromptSubmit: [{ matcher: '*', command: `${node} -e "${script}"`, timeout: 10000 }] };
  const r3 = await hooks.runHooks(cfg2, 'UserPromptSubmit', { prompt: 'hi' });
  assert.strictEqual(r3.blocked, false);
  assert.deepStrictEqual(r3.contexts, ['额外上下文']);
  // JSON 决策 block
  const script2 = "console.log(JSON.stringify({decision:'block',reason:'禁止'}))";
  const cfg3 = { PreToolUse: [{ matcher: '*', command: `${node} -e "${script2}"`, timeout: 10000 }] };
  const r4 = await hooks.runHooks(cfg3, 'PreToolUse', { tool_name: 'write_file', tool_input: {} });
  assert.strictEqual(r4.blocked, true);
  assert.strictEqual(r4.reason, '禁止');
});

test('hooks: 空配置与未知事件', async () => {
  const r = await hooks.runHooks({}, 'PreToolUse', {});
  assert.deepStrictEqual(r, { blocked: false, reason: '', contexts: [], results: [] });
  const r2 = await hooks.runHooks(null, 'Stop', {});
  assert.strictEqual(r2.blocked, false);
});

test('hooks: loadHookConfig 合并 config.hooks 与项目 .apicode/hooks.json', () => {
  const rootDir = tmpDir();
  fs.mkdirSync(path.join(rootDir, '.apicode'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, '.apicode', 'hooks.json'), JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'edit_file', command: 'echo proj' }] } }), 'utf8');
  const merged = hooks.loadHookConfig({ hooks: { PreToolUse: [{ matcher: 'run_shell', cmd: 'echo cfg' }] } }, rootDir);
  assert.strictEqual(merged.PreToolUse.length >= 1, true);
  assert.strictEqual(merged.PreToolUse[0].command, 'echo cfg');
  assert.strictEqual(merged.PostToolUse.length, 1);
  assert.strictEqual(merged.PostToolUse[0].command, 'echo proj');
  assert.strictEqual(merged.PostToolUse[0].matcher, 'edit_file');
  assert.ok(merged.PostToolUse[0].timeout > 0);
});

test('permissions: 命令规则中的 * 可跨 /（deny 不能被路径绕过）', () => {
  const cfg = { permissions: { deny: ['run_shell(rm -rf*)'], allow: ['run_shell(git status*)'] } };
  assert.strictEqual(perm.evaluatePermission(cfg, 'run_shell', { command: 'rm -rf /tmp/x' }, {}).action, 'deny');
  assert.strictEqual(perm.evaluatePermission(cfg, 'run_shell', { command: 'git status src/a.js' }, {}).action, 'allow');
  // 路径规则仍按路径语义：* 不跨 /
  assert.ok(perm.globToRegExp('src/*').test('src/a.js'));
  assert.ok(!perm.globToRegExp('src/*').test('src/a/b.js'));
  assert.ok(perm.globToRegExp('src/*', { starMatchesAny: true }).test('src/a/b.js'));
});

test('permissions: batch_edit 的 allow 规则必须覆盖批次里的每个文件', () => {
  const rootDir = tmpDir();
  const cfg = { permissions: { allow: ['write_file(src/*)'] } };
  assert.strictEqual(perm.evaluatePermission(cfg, 'batch_edit', { edits: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }, { rootDir }).action, 'allow');
  assert.strictEqual(perm.evaluatePermission(cfg, 'batch_edit', { edits: [{ path: 'src/a.js' }, { path: 'other/b.js' }] }, { rootDir }).action, null);
  assert.strictEqual(perm.evaluatePermission(cfg, 'batch_edit', { edits: [{ path: 'src/a.js' }], writes: [{ path: 'other/b.js' }] }, { rootDir }).action, null);
  // deny 仍是任一目标命中即拒绝
  const cfg2 = { permissions: { deny: ['write_file(secret/*)'], allow: ['write_file(src/*)'] } };
  assert.strictEqual(perm.evaluatePermission(cfg2, 'batch_edit', { edits: [{ path: 'src/a.js' }, { path: 'secret/b.txt' }] }, { rootDir }).action, 'deny');
});

test('permissions: persistRule 读取或解析配置失败时不覆盖原配置', () => {
  const dir = tmpDir();
  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, '{ not json', 'utf8');
  assert.throws(() => perm.persistRule('run_shell(git status*)', badFile));
  assert.strictEqual(fs.readFileSync(badFile, 'utf8'), '{ not json');
  // 正常配置：保留 API Key 等其它字段
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ apiKey: 'sk-secret', style: 'code' }), 'utf8');
  perm.persistRule('run_shell(git status*)', cfgFile);
  const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.strictEqual(saved.apiKey, 'sk-secret');
  assert.strictEqual(saved.style, 'code');
  assert.deepStrictEqual(saved.permissions.allow, ['run_shell(git status*)']);
  // 文件不存在时正常创建
  const newFile = path.join(dir, 'new.json');
  perm.persistRule('read_file', newFile);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(newFile, 'utf8')).permissions.allow, ['read_file']);
});

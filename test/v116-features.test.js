const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-v116-home-'));
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;

const router = require('../src/model-router');
const memory = require('../src/memory');
const mv = require('../src/memory-vector');
const jobs = require('../src/subagent-jobs');
const hooks = require('../src/hooks');

function tmpDir(p) { return fs.mkdtempSync(path.join(os.tmpdir(), p || 'apicode-v116-')); }

test('model-router: 规则 / 复杂 / 简单 / 默认 四档', () => {
  const cfg = { routing: { enabled: true, simple: 'small', default: 'mid', complex: 'big', rules: [{ pattern: '^紧急[:：]', model: 'urgent' }] } };
  assert.equal(router.routeModel({ prompt: '紧急：线上挂了', config: cfg, currentModel: 'mid' }).model, 'urgent');
  assert.equal(router.routeModel({ prompt: '请帮我重构这个模块并做性能优化', config: cfg, currentModel: 'mid' }).tier, 'complex');
  assert.equal(router.routeModel({ prompt: '你好', config: cfg, currentModel: 'mid' }).model, 'small');
  assert.equal(router.routeModel({ prompt: '给这个函数加一行日志', config: cfg, currentModel: 'mid' }).model, 'mid');
  // 未启用时原样返回
  assert.equal(router.routeModel({ prompt: '重构', config: {}, currentModel: 'x' }).tier, 'none');
  assert.equal(router.routeModel({ prompt: '重构', config: { routing: { enabled: false, complex: 'big' } }, currentModel: 'x' }).model, 'x');
  // 长输入按复杂处理
  const long = 'a'.repeat(1300);
  assert.equal(router.routeModel({ prompt: long, config: cfg, currentModel: 'mid' }).model, 'big');
});

test('model-router: 提示缓存 key 稳定且区分系统提示/工具', () => {
  const a = router.promptCacheKey({ systemPrompt: 'sys', tools: [{ name: 't1' }], rootDir: '/p' });
  const b = router.promptCacheKey({ systemPrompt: 'sys', tools: [{ name: 't1' }], rootDir: '/p' });
  const c = router.promptCacheKey({ systemPrompt: 'sys2', tools: [{ name: 't1' }], rootDir: '/p' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(router.isOfficialOpenAI('https://api.openai.com/v1'));
  assert.ok(!router.isOfficialOpenAI('https://api.deepseek.com/v1'));
  const req1 = router.applyOpenAIPromptCache({ messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: 's' }] }, { baseUrl: 'https://api.openai.com/v1', systemPrompt: 's' });
  assert.ok(req1.prompt_cache_key.startsWith('apicode-'));
  assert.equal(req1.messages[0].role, 'system');
  const req2 = router.applyOpenAIPromptCache({ messages: [{ role: 'system', content: 's' }] }, { baseUrl: 'https://api.deepseek.com/v1', systemPrompt: 's' });
  assert.equal(req2.prompt_cache_key, undefined);
  const req3 = router.applyOpenAIPromptCache({ messages: [] }, { baseUrl: 'https://api.openai.com/v1', promptCaching: false });
  assert.equal(req3.prompt_cache_key, undefined);
});

test('memory-vector: 中文二元组 + 英文词 余弦相似度', () => {
  const texts = ['用户偏好使用 pnpm 而不是 npm', '部署到生产环境前必须跑测试', '项目使用 TypeScript 和 Node 24'];
  const r1 = mv.rankBySimilarity(texts, '包管理器用哪个');
  assert.equal(r1[0].index, 0);
  const r2 = mv.rankBySimilarity(texts, 'pnpm');
  assert.equal(r2[0].index, 0);
  assert.ok(r2[0].keyword);
  assert.ok(mv.cosine(mv.vectorize('abc', null), mv.vectorize('xyz', null)) === 0);
});

test('memory: 语义检索 + autoRemember 去重', () => {
  const root = tmpDir();
  memory.appendMemory('用户偏好使用 pnpm 而不是 npm', { scope: 'project', rootDir: root });
  memory.appendMemory('部署前必须跑完整测试', { scope: 'project', rootDir: root });
  const r = memory.searchMemories(root, '包管理工具偏好');
  assert.ok(r.length >= 1);
  assert.match(r[0].text, /pnpm/);
  const added = memory.autoRemember(root, '记住：以后都用 tabs 缩进\n随便聊聊', { scope: 'project' });
  assert.equal(added.length, 1);
  assert.equal(memory.autoRemember(root, '记住：以后都用 tabs 缩进', { scope: 'project' }).length, 0);
  assert.ok(memory.listMemories(root).some(x => x.text.includes('tabs')));
});

test('subagent-jobs: 持久化、重启标记 interrupted', () => {
  const dir = tmpDir();
  const root = tmpDir();
  const store = jobs.createJobStore(root, { dir });
  store.save({ id: 'bg-1', description: '调研', status: 'running', startedAt: 1 });
  store.save({ id: 'bg-2', description: '修复', status: 'done', startedAt: 2, finishedAt: 3, result: 'ok' });
  const s2 = jobs.createJobStore(root, { dir });
  const all = s2.loadAll();
  assert.equal(all.length, 2);
  assert.equal(s2.get('bg-2').result, 'ok');
  // 不同根目录互不影响
  const other = jobs.createJobStore(tmpDir(), { dir });
  assert.equal(other.loadAll().length, 0);
  // 上限裁剪
  for (let i = 0; i < 60; i++) store.save({ id: 'x' + i, status: 'done' });
  assert.equal(store.loadAll().length, jobs.MAX_JOBS);
});

test('hooks: 新事件 fireHooks 不抛异常', async () => {
  const root = tmpDir();
  const cfg = {
    SessionStart: [{ command: `node -e "console.log(JSON.stringify({additionalContext:'ctx-from-hook'}))"`, matcher: '*' }],
    SessionEnd: [{ command: `node -e "process.exit(0)"` }]
  };
  const r = await hooks.fireHooks(cfg, 'SessionStart', { cwd: root }, { cwd: root });
  assert.ok(r.contexts.includes('ctx-from-hook'));
  const bad = await hooks.fireHooks({ SessionEnd: [{ command: 'exit 1', timeout: 2000 }] }, 'SessionEnd', {}, { cwd: root });
  assert.equal(typeof bad.blocked, 'boolean');
});

test('sandbox: Windows Job Object 参数与探测', () => {
  const sb = require('../src/sandbox');
  const args = sb.winJobArgs('echo hi', { cwd: 'C:/w', memoryMB: 512, processLimit: 8, timeoutSec: 30 });
  assert.ok(args.includes('-CommandText') && args.includes('echo hi'));
  assert.ok(args.includes('-MemoryMB') && args.includes('512') && args.includes('-ProcessLimit'));
  const det = sb.detectSandboxTools({ platform: 'win32', which: (b) => b === 'powershell' ? 'C:/ps.exe' : null });
  assert.equal(det.kind, 'win-appcontainer'); // v1.17 起 Windows 默认优先 AppContainer（文件系统级隔离）
  assert.equal(sb.detectSandboxTools({ platform: 'win32', which: (b) => b === 'powershell' ? 'C:/ps.exe' : null, winFsIsolation: false }).kind, 'win-job');
  const s = sb.createSandbox({ mode: 'on', platform: 'win32', hasWinJob: true, rootDir: process.cwd() });
  assert.equal(s.kind, 'win-job');
  const w = s.wrap('echo 1', process.cwd());
  assert.equal(w.shell, false);
  assert.equal(w.sandboxed, true);
});

test('sandbox: Windows Job Object 真实执行（当前平台为 win32 时）', { skip: process.platform !== 'win32' }, async () => {
  const { runShellAsync } = require('../src/agent-tools');
  const sb = require('../src/sandbox');
  const s = sb.createSandbox({ mode: 'auto', rootDir: process.cwd(), memoryMB: 512, processLimit: 10 });
  const r = await runShellAsync('echo job-ok && exit /b 5', process.cwd(), { sandbox: s, timeoutMs: 30000 });
  assert.equal(r.code, 5);
  assert.match(r.stdout, /job-ok/);
});

test('lsp: 自动探测项目语言与默认服务器', () => {
  const lsp = require('../src/lsp-client');
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'a.ts'), 'const x: number = 1;\n');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'x.py'), 'def f(): pass\n');
  const counts = lsp.detectProjectLanguages(root);
  assert.equal(counts['.ts'], 1);
  assert.equal(counts['.py'], undefined);
  const defs = lsp.defaultServersFor(root, { counts });
  assert.ok(defs.some(d => d.command === 'typescript-language-server'));
  // 未安装且未开启 autoInstall 时不返回
  const eff = lsp.effectiveServers({}, root, { counts, which: () => null });
  assert.equal(eff.length, 0);
  // 已安装时自动生效
  const eff2 = lsp.effectiveServers({}, root, { counts, which: (b) => b === 'typescript-language-server' ? '/bin/x' : null });
  assert.ok(eff2.some(s => s.command === 'typescript-language-server'));
  // 显式配置优先，不重复加默认
  const eff3 = lsp.effectiveServers({ servers: [{ extensions: ['.ts'], command: 'my-lsp', args: [] }] }, root, { counts, which: () => '/bin/x' });
  assert.equal(eff3.filter(s => s.extensions.includes('.ts')).length, 1);
  // installServer 调用 npm install -g
  const calls = [];
  const inst = lsp.installServer(defs.find(d => d.name === 'typescript'), { run: (cmd, args) => { calls.push([cmd, args]); return { status: 0 }; } });
  assert.equal(inst.ok, true);
  assert.deepEqual(calls[0][1].slice(0, 2), ['install', '-g']);
});

test('repo-map: 构建、缓存复用、依赖边与 focus 排序', () => {
  const rm = require('../src/repo-map');
  const root = tmpDir();
  const cacheDir = tmpDir();
  fs.writeFileSync(path.join(root, 'util.js'), 'function helper() { return 1; }\nmodule.exports = { helper };\n');
  fs.writeFileSync(path.join(root, 'main.js'), "const { helper } = require('./util');\nfunction main() { return helper(); }\n");
  fs.writeFileSync(path.join(root, 'py.py'), 'from util import helper\nimport os\ndef run():\n    pass\n');
  const m1 = rm.buildRepoMap(root, { cacheDir, force: true });
  assert.equal(m1.scanned, 3);
  assert.ok(m1.edges.some(e => e.from === 'main.js' && e.to === 'util.js'));
  assert.ok(m1.files.find(f => f.rel === 'util.js').incoming >= 1);
  const m2 = rm.buildRepoMap(root, { cacheDir });
  assert.equal(m2.reused, 3);
  const text = rm.renderRepoMap(m1, { maxChars: 500, focus: 'helper' });
  assert.match(text, /util\.js/);
  assert.ok(text.split('\n')[1].startsWith('util.js'));
  const s = rm.searchCode(root, 'helper function', { cacheDir });
  assert.ok(s.ok && s.results.length >= 1);
});

test('term-image: iTerm2 / Kitty 序列格式', () => {
  const ti = require('../src/term-image');
  const dir = tmpDir();
  const png = path.join(dir, 'a.png');
  fs.writeFileSync(png, Buffer.from('fakepngdata'));
  const it = ti.itermImage(png, { width: 40 });
  assert.ok(it.startsWith('\x1b]1337;File=name=') && it.includes('inline=1') && it.includes('width=40') && it.endsWith('\x07'));
  const kt = ti.kittyImage(png);
  assert.ok(kt.startsWith('\x1b_G') && kt.endsWith('\x1b\\'));
  assert.equal(ti.detectImageProtocol({ APICODE_INLINE_IMAGES: '0', TERM_PROGRAM: 'iTerm.app' }), null);
  assert.equal(ti.detectImageProtocol({ TERM_PROGRAM: 'iTerm.app' }), 'iterm');
  assert.equal(ti.detectImageProtocol({ KITTY_WINDOW_ID: '9' }), 'kitty');
  assert.equal(ti.detectImageProtocol({ TERM: 'xterm-sixel' }), 'sixel');
  assert.equal(ti.detectImageProtocol({ APICODE_IMAGE_PROTOCOL: 'kitty', TERM_PROGRAM: 'iTerm.app' }), 'kitty');
  assert.equal(ti.renderImage(path.join(dir, 'missing.png'), { protocol: 'iterm' }), null);
});

test('voice: transcribeFile 构造 multipart 请求并解析响应', async () => {
  const voice = require('../src/voice');
  const dir = tmpDir();
  const f = path.join(dir, 'a.wav');
  fs.writeFileSync(f, Buffer.from('RIFFxxxx'));
  let seen = null;
  const fakeFetch = async (url, init) => {
    seen = { url, headers: init.headers, body: init.body };
    return { ok: true, status: 200, text: async () => JSON.stringify({ text: ' 你好世界 ' }) };
  };
  const r = await voice.transcribeFile(f, { config: { audio: { baseUrl: 'https://api.x/v1', apiKey: 'sk-a', model: 'whisper-1', language: 'zh' } }, fetchImpl: fakeFetch });
  assert.equal(r.ok, true);
  assert.equal(r.text, '你好世界');
  assert.equal(seen.url, 'https://api.x/v1/audio/transcriptions');
  assert.equal(seen.headers.Authorization, 'Bearer sk-a');
  assert.ok(seen.body instanceof FormData);
  const missing = await voice.transcribeFile(path.join(dir, 'nope.wav'), { fetchImpl: fakeFetch });
  assert.equal(missing.ok, false);
  const noKey = await voice.transcribeFile(f, { config: { audio: {} }, fetchImpl: fakeFetch });
  assert.equal(noKey.ok, false);
});

test('notebook: summarizeOutputs 解析 stream / error / execute_result', () => {
  const nb = require('../src/notebook');
  const items = nb.summarizeOutputs({ cells: [
    { cell_type: 'markdown', source: '# title' },
    { cell_type: 'code', source: ['print("hi")\n', 'x'], outputs: [{ output_type: 'stream', name: 'stdout', text: ['hi\n'] }] },
    { cell_type: 'code', source: '1/0', outputs: [{ output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division by zero' }] },
    { cell_type: 'code', source: '2+2', outputs: [{ output_type: 'execute_result', data: { 'text/plain': ['4'] } }] }
  ] });
  assert.equal(items.length, 3);
  assert.equal(items[0].cell, 1);
  assert.equal(items[0].text, 'hi');
  assert.match(items[1].text, /ZeroDivisionError/);
  assert.equal(items[2].text, '4');
  assert.match(nb.formatNotebookOutputs(items), /单元格 #1/);
  const bad = nb.executeNotebook(path.join(tmpDir(), 'missing.ipynb'));
  assert.equal(bad.ok, false);
});

test('marketplace: 从本地目录安装/卸载技能与插件，插件工具进入 customTools', () => {
  const mk = require('../src/marketplace');
  const root = tmpDir();
  const src = tmpDir();
  fs.mkdirSync(path.join(src, 'my-skill'));
  fs.writeFileSync(path.join(src, 'my-skill', 'SKILL.md'), '---\nname: my-skill\ndescription: 测试技能\n---\n按步骤做。\n');
  const r = mk.installSkill(src, { rootDir: root });
  assert.equal(r.ok, true);
  assert.equal(r.installed[0].name, 'my-skill');
  const skills = require('../src/skills').discoverSkills({ rootDir: root });
  assert.ok(skills.some(s => s.name === 'my-skill' && s.source === 'project'));
  const rm = mk.removeSkill('my-skill', { rootDir: root });
  assert.equal(rm.ok, true);
  assert.ok(!require('../src/skills').discoverSkills({ rootDir: root }).some(s => s.name === 'my-skill'));

  // 插件
  const psrc = tmpDir();
  fs.writeFileSync(path.join(psrc, 'apicode-plugin.json'), JSON.stringify({ name: 'demo-plugin', version: '1.0.0', description: '演示', main: 'index.js', hooks: { PreToolUse: [{ command: 'node -e "process.exit(0)"', matcher: 'run_shell' }] } }));
  fs.writeFileSync(path.join(psrc, 'index.js'), 'module.exports = { tools: [{ name: "hello_plugin", description: "d", parameters: { type: "object", properties: {} }, run: async () => "from-plugin" }] };\n');
  const pr = mk.installPlugin(psrc, { rootDir: root });
  assert.equal(pr.ok, true);
  const plugins = mk.loadPlugins(root);
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].tools.length, 1);
  const tools = require('../src/custom-tools').loadCustomTools(root);
  assert.ok(tools.some(t => t.name === 'custom_hello_plugin'));
  const hooksCfg = hooks.loadHookConfig({}, root);
  assert.ok(Array.isArray(hooksCfg.PreToolUse) && hooksCfg.PreToolUse.length === 1);
  const rmP = mk.removePlugin('demo-plugin', { rootDir: root });
  assert.equal(rmP.ok, true);
});

test('bench: 离线自检全部通过', async () => {
  const bench = require('../src/bench');
  const r = await bench.runOfflineBench();
  assert.equal(r.ok, true, JSON.stringify(r.results.filter(x => !x.ok)));
  assert.ok(r.total >= 14);
});

test('cli-extras: 子命令识别', () => {
  const ex = require('../src/cli-extras');
  for (const c of ['skill', 'plugin', 'bench', 'image', 'voice', 'lsp-install']) assert.ok(ex.isExtraCommand(c), c);
  assert.ok(!ex.isExtraCommand('-p'));
});

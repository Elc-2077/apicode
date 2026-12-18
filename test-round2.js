/**
 * 第二轮功能的本地验证脚本（临时，不入库）
 * 运行：node test-round2.js
 * 覆盖：模式注册表、上下文压缩（726K）、AGENTS.md 自动加载、备份/回滚、
 *      batch_edit / run_build / run_tests、计划/自动模式执行策略、paste 折叠、MCP、
 *      dock UI 的 /mod 浮层与状态栏 chip。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = __dirname;
const ANSI = require(path.join(ROOT, 'src', 'tui', 'ansi.js'));
const REPLDockUI = require(path.join(ROOT, 'src', 'repl-dock-ui.js'));
const modes = require(path.join(ROOT, 'src', 'modes.js'));
const cc = require(path.join(ROOT, 'src', 'context-compact.js'));
const pf = require(path.join(ROOT, 'src', 'paste-fold.js'));
const agentsMd = require(path.join(ROOT, 'src', 'agents-md.js'));
const backups = require(path.join(ROOT, 'src', 'backups.js'));
const tools = require(path.join(ROOT, 'src', 'agent-tools.js'));
const mcp = require(path.join(ROOT, 'src', 'mcp.js'));
const Agent = require(path.join(ROOT, 'src', 'agent.js'));
const REPLAgentEngine = require(path.join(ROOT, 'src', 'repl-agent-engine.js'));

let passes = 0, failures = 0;
function check(ok, label, extra) {
  if (ok) passes++; else { failures++; console.log(`✗ ${label}${extra ? ' :: ' + extra : ''}`); }
}
function eq(a, b, label) {
  check(a === b, label, `期望 ${JSON.stringify(b)} 实际 ${JSON.stringify(a)}`);
}
function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-r2-' + tag + '-'));
}

(async () => {
  // ═══════════ 1. modes ═══════════
  eq(modes.MODES.join(','), 'default,auto,plan', '模式列表顺序');
  eq(modes.normalizeMode('AUTO'), 'auto', 'normalizeMode 大小写');
  eq(modes.normalizeMode('plan mode'), 'plan', 'normalizeMode 别名 plan mode');
  eq(modes.normalizeMode('xxx'), 'default', 'normalizeMode 未知回落 default');
  eq(modes.nextMode('default'), 'auto', 'nextMode default→auto');
  eq(modes.nextMode('auto'), 'plan', 'nextMode auto→plan');
  eq(modes.nextMode('plan'), 'default', 'nextMode plan→default');
  check(modes.isValidMode('auto') && !modes.isValidMode('yolo'), 'isValidMode');
  eq(modes.listModes().length, 3, 'listModes 3 项');
  check(modes.listModes().every(m => m.id && m.name && m.desc), 'listModes 每项有 id/name/desc');

  // ═══════════ 2. context-compact ═══════════
  eq(cc.DEFAULT_COMPACT_THRESHOLD, 726000, '默认压缩阈值 726000');
  eq(cc.resolveCompactThreshold(), 726000, 'resolveCompactThreshold 默认 726K');
  eq(cc.resolveCompactThreshold(5000), 5000, '显式阈值生效');
  {
    const old = process.env.APICODE_COMPACT_AT;
    process.env.APICODE_COMPACT_AT = '12345';
    eq(cc.resolveCompactThreshold(), 12345, '环境变量 APICODE_COMPACT_AT 生效');
    if (old === undefined) delete process.env.APICODE_COMPACT_AT; else process.env.APICODE_COMPACT_AT = old;
  }
  eq(cc.estimateTextTokens(''), 0, '空文本 0 token');
  check(cc.estimateTextTokens('中文中文') === 4, 'CJK 1 字符 ≈ 1 token');
  check(cc.estimateTextTokens('abcdefgh') === 1, '真实分词器：abcdefgh = 1 token');
  check(cc.estimateTokens([{ role: 'user', content: 'x'.repeat(400) }], '') === 54, '真实分词器：400 个 x 约 50 token + 4 开销');
  {
    // 726K 阈值边界：纯中文 726000 字 → 达阈值；少 1 字不触发
    const hit = [{ role: 'user', content: '字'.repeat(726000) }];
    const miss = [{ role: 'user', content: '字'.repeat(725995) }];
    check(cc.shouldCompact(hit, '', 726000), '达到 726K 触发压缩');
    check(!cc.shouldCompact(miss, '', 726000), '未达 726K 不触发');
    check(cc.shouldCompact(hit, '', undefined), '不传阈值时用默认 726K');
    check(cc.estimateTokens(hit, '') >= 726000, 'estimateTokens 达到 726K');
  }
  {
    const msgs = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '帮我改 a.js' },
      { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'edit_file', arguments: '{"path":"a.js"}' } }] },
      { role: 'tool', tool_call_id: '1', content: 'ok' },
      { role: 'assistant', content: '已改完' }
    ];
    const tr = cc.buildTranscript(msgs);
    check(tr.includes('帮我改 a.js') && tr.includes('edit_file') && tr.includes('[助手]') && !tr.includes('### [system]'), 'buildTranscript 含用户/助手/工具调用且跳过 system');
    const p = cc.buildSummaryPrompt(msgs);
    check(p.includes(cc.SUMMARY_INSTRUCTIONS) && p.includes('帮我改 a.js'), 'buildSummaryPrompt 含指令与历史');
    const oa = cc.buildCompactedMessages('摘要内容', 'openai', 'SYS');
    eq(oa.length, 3, 'OpenAI 压缩后 3 条（system+user+assistant）');
    eq(oa[0].role, 'system'); eq(oa[0].content, 'SYS');
    eq(oa[1].role, 'user'); check(oa[1].content.includes('摘要内容') && oa[1].content.startsWith(cc.SUMMARY_PREFIX), 'OpenAI 摘要消息');
    eq(oa[2].role, 'assistant');
    const an = cc.buildCompactedMessages('摘要内容', 'anthropic', 'SYS');
    eq(an.length, 2, 'Anthropic 压缩后 2 条（user+assistant，无 system）');
  }
  {
    // system 提示也计入 token
    const big = cc.estimateTokens([{ role: 'user', content: 'hi' }], 'x'.repeat(400));
    check(big >= 50, 'system 提示计入估算（400 个 x ≈ 50 token）');
  }

  // ═══════════ 3. paste-fold ═══════════
  eq(pf.PASTE_FOLD_THRESHOLD, 50, '粘贴折叠阈值 50');
  eq(pf.foldPlaceholder('a\nb\nc'), '[Past text for 3 lines]', '占位符格式 N lines');
  eq(pf.foldPlaceholder('single'), '[Past text for 1 lines]', '单行占位符');
  {
    const store = new pf.PasteStore();
    const short = 'x'.repeat(50);
    eq(store.add(short).folded, false, '50 字不折叠（边界）');
    eq(store.add(short).text, short, '50 字原样返回');
    const longText = 'y'.repeat(51);
    const r = store.add(longText);
    eq(r.folded, true, '51 字折叠');
    eq(r.text, '[Past text for 1 lines]', '折叠成占位符');
    eq(store.expand('前缀 ' + r.text + ' 后缀'), '前缀 ' + longText + ' 后缀', 'expand 还原全文');
    eq(store.expand('没有占位符'), '没有占位符', '无占位符原样');
    const a = store.add('A'.repeat(60));
    const b = store.add('B'.repeat(60));
    eq(store.expand(a.text + ' + ' + b.text), 'A'.repeat(60) + ' + ' + 'B'.repeat(60), '相同占位符按顺序展开');
    eq(store.expand('[Past text for 9 lines]'), '[Past text for 9 lines]', '未知占位符原样保留');
    store.clear();
    eq(store.expand(a.text), a.text, 'clear 后不展开');
  }

  // ═══════════ 4. AGENTS.md 自动加载 ═══════════
  {
    const dir = tmpDir('agents');
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# 根规范\n必须写测试\n', 'utf-8');
    fs.writeFileSync(path.join(sub, 'AGENT.md'), '# 子规范\n使用中文注释\n', 'utf-8');
    const md = agentsMd.loadAgentsMd(sub);
    eq(md.files.length, 2, 'AGENTS.md 向父目录查找到 2 个文件');
    eq(md.files[0].name, 'AGENT.md', '最近的目录优先（AGENT.md 兼容）');
    eq(md.files[1].name, 'AGENTS.md', '父目录 AGENTS.md');
    check(md.text.includes('使用中文注释') && md.text.includes('必须写测试'), '合并两处规范内容');
    // 同目录同时存在时优先 AGENTS.md
    fs.writeFileSync(path.join(sub, 'AGENTS.md'), '# 新规范\n', 'utf-8');
    const md2 = agentsMd.loadAgentsMd(sub);
    eq(md2.files[0].name, 'AGENTS.md', '同目录优先 AGENTS.md');
    check(md2.files[0].content.includes('新规范'), '读到 AGENTS.md 内容');
    const prompt = agentsMd.buildAgentsPrompt(md2);
    check(prompt.includes('项目规范') && prompt.includes('新规范'), 'buildAgentsPrompt 注入段落');
    eq(agentsMd.buildAgentsPrompt({ files: [], text: '', chars: 0 }), '', '无规范返回空串');
    // 空目录：向上找不到（避免受真实用户目录影响，只检查不抛错）
    check(Array.isArray(agentsMd.findAgentsFiles(dir).map(f => f.name)), 'findAgentsFiles 返回数组');
  }

  // ═══════════ 5. backups / rollback ═══════════
  {
    const dir = tmpDir('backups');
    const fileA = path.join(dir, 'a.txt');
    const fileB = path.join(dir, 'new.txt');
    fs.writeFileSync(fileA, 'ORIGINAL-A', 'utf-8');
    const sess = backups.createBackupSession({ root: path.join(dir, 'bk') });
    const r1 = backups.ensureBackup(sess, fileA);
    check(r1.existed === true && r1.backupFile && fs.existsSync(r1.backupFile), '首次修改备份原文件');
    eq(fs.readFileSync(r1.backupFile, 'utf-8'), 'ORIGINAL-A', '备份内容为原始未改动版本');
    fs.writeFileSync(fileA, 'MODIFIED-1', 'utf-8');
    const r2 = backups.ensureBackup(sess, fileA);
    check(r2.already === true, '同一文件再次修改不重复备份');
    fs.writeFileSync(fileA, 'MODIFIED-2', 'utf-8');
    const rB = backups.ensureBackup(sess, fileB);
    eq(rB.existed, false, '新建文件记录 existed=false');
    fs.writeFileSync(fileB, 'NEW-FILE', 'utf-8');
    check(fs.existsSync(sess.manifestPath), 'manifest.json 已写入');
    eq(backups.listBackups(sess).length, 2, 'listBackups 2 条');
    const res = backups.rollbackBackups(sess);
    eq(res.restored.length, 1, '回滚恢复 1 个文件');
    eq(res.removed.length, 1, '回滚删除 1 个新建文件');
    eq(res.failed.length, 0, '回滚无失败');
    eq(fs.readFileSync(fileA, 'utf-8'), 'ORIGINAL-A', '回滚后恢复原始内容');
    check(!fs.existsSync(fileB), '回滚后新建文件被删除');
  }

  // ═══════════ 6. agent-tools：batch_edit / run_build / run_tests / 模式 ═══════════
  {
    const dir = tmpDir('tools');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: {
        build: 'node -e "console.log(\'build ok\')"',
        test: 'node -e "console.log(\'test ok\')"',
        'test:full': 'node -e "console.log(\'full ok\')"'
      }
    }), 'utf-8');
    const det = tools.detectProjectCommands(dir);
    eq(det.hasPackageJson, true, '检测 package.json');
    eq(det.pm, 'npm', '默认 npm');
    eq(det.build, 'npm run build', '识别 build 脚本');
    eq(det.testFull, 'npm run test:full', '识别 test:full 脚本');
    eq(tools.buildTestCommand(det, { full: false, target: 'x.test.js' }), 'npm run test:full -- x.test.js', '按 target 组装测试命令');
    eq(tools.buildTestCommand(det, { full: true }), 'npm run test:full', 'full=true 用全量脚本');
    const empty = tmpDir('nopkg');
    eq(tools.detectProjectCommands(empty).build, null, '无 package.json 时 build 为 null');
    // 工具 schema 包含新工具
    const names = tools.TOOL_SCHEMAS.map(t => t.name);
    ['batch_edit', 'run_build', 'run_tests', 'mcp__placeholder_not_here'].forEach(n => {
      if (n.startsWith('mcp__')) return;
      check(names.includes(n), 'TOOL_SCHEMAS 含 ' + n);
    });
    check(tools.DANGEROUS.has('batch_edit') && tools.DANGEROUS.has('run_build') && tools.DANGEROUS.has('run_tests'), '新工具列入 DANGEROUS');
    check(tools.previewFor('batch_edit', { edits: [{ path: 'a.js', old_string: 'a', new_string: 'b' }] }, dir).includes('1 处替换'), 'batch_edit 预览');
    check(tools.previewFor('run_tests', { full: true }, dir).includes('npm run test:full'), 'run_tests 预览含识别到的命令');

    // batch_edit：原子校验 + 多文件 + 备份
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\nconst b = 2;\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'b.js'), 'hello world\n', 'utf-8');
    const sess = backups.createBackupSession({ root: path.join(dir, 'bk') });
    const ctx = { rootDir: dir, mode: 'auto', backupSession: sess, confirm: async () => { throw new Error('auto 模式不应弹确认'); } };
    const bad = await tools.executeTool('batch_edit', {
      edits: [
        { path: 'a.js', old_string: 'const a = 1;', new_string: 'const a = 10;' },
        { path: 'b.js', old_string: 'NOT_THERE', new_string: 'x' }
      ]
    }, ctx);
    check(bad.startsWith('❌'), 'batch_edit 任一失败返回错误');
    eq(fs.readFileSync(path.join(dir, 'a.js'), 'utf-8'), 'const a = 1;\nconst b = 2;\n', 'batch_edit 失败时整体不落盘（原子）');
    eq(fs.readFileSync(path.join(dir, 'b.js'), 'utf-8'), 'hello world\n', 'batch_edit 失败时其他文件也不改');
    const good = await tools.executeTool('batch_edit', {
      edits: [
        { path: 'a.js', old_string: 'const a = 1;', new_string: 'const a = 10;' },
        { path: 'a.js', old_string: 'const b = 2;', new_string: 'const b = 20;' },
        { path: 'b.js', old_string: 'world', new_string: 'apicode' }
      ],
      writes: [{ path: 'c.js', content: '// new file' }]
    }, ctx);
    check(good.startsWith('✅'), 'batch_edit 成功', good);
    eq(fs.readFileSync(path.join(dir, 'a.js'), 'utf-8'), 'const a = 10;\nconst b = 20;\n', '同一文件两次编辑按顺序生效');
    eq(fs.readFileSync(path.join(dir, 'b.js'), 'utf-8'), 'hello apicode\n', '跨文件编辑生效');
    eq(fs.readFileSync(path.join(dir, 'c.js'), 'utf-8'), '// new file', 'writes 新建文件生效');
    eq(backups.listBackups(sess).length, 3, 'batch_edit 为 3 个文件登记备份');
    check(good.includes('/rollback'), 'batch_edit 结果提示 /rollback');
    // 回滚
    const rb = backups.rollbackBackups(sess);
    eq(rb.restored.length, 2, '回滚恢复 2 个已有文件');
    eq(rb.removed.length, 1, '回滚删除 1 个新建文件');
    eq(fs.readFileSync(path.join(dir, 'a.js'), 'utf-8'), 'const a = 1;\nconst b = 2;\n', 'batch_edit 回滚后 a.js 恢复原状');
    check(!fs.existsSync(path.join(dir, 'c.js')), 'batch_edit 回滚后 c.js 删除');

    // run_build / run_tests（用 package.json 自动识别的脚本）
    const rb2 = await tools.executeTool('run_build', {}, ctx);
    check(rb2.includes('✅ 编译/构建通过') && rb2.includes('build ok'), 'run_build 自动识别脚本并通过', rb2);
    const rtFull = await tools.executeTool('run_tests', { full: true }, ctx);
    check(rtFull.includes('✅ 全量测试通过') && rtFull.includes('full ok') && rtFull.includes('npm run test:full'), 'run_tests full=true 跑全量脚本', rtFull);
    const rtFail = await tools.executeTool('run_tests', { command: 'node -e "process.exit(3)"' }, ctx);
    check(rtFail.includes('❌ 测试失败') && rtFail.includes('退出码 3'), 'run_tests 失败退出码正确上报', rtFail);
    const rbFail = await tools.executeTool('run_build', { command: 'node -e "console.error(\'boom\'); process.exit(1)"' }, ctx);
    check(rbFail.includes('❌ 编译/构建失败') && rbFail.includes('boom'), 'run_build 失败输出上报', rbFail);

    // 模式策略
    const writeArgs = { path: 'plan.txt', content: 'nope' };
    const planRes = await tools.executeTool('write_file', writeArgs, { rootDir: dir, mode: 'plan', confirm: async () => { throw new Error('plan 不应弹确认'); } });
    check(planRes.startsWith('⛔') && planRes.includes('计划模式'), '计划模式拒绝 write_file');
    check(!fs.existsSync(path.join(dir, 'plan.txt')), '计划模式未写文件');
    const planBatch = await tools.executeTool('batch_edit', { writes: [{ path: 'plan.txt', content: 'x' }] }, { rootDir: dir, mode: 'plan' });
    check(planBatch.startsWith('⛔'), '计划模式拒绝 batch_edit');
    const planShell = await tools.executeTool('run_shell', { command: 'echo hi' }, { rootDir: dir, mode: 'plan' });
    check(planShell.startsWith('⛔'), '计划模式拒绝 run_shell');
    const planBuild = await tools.executeTool('run_build', {}, { rootDir: dir, mode: 'plan' });
    check(planBuild.startsWith('⛔'), '计划模式拒绝 run_build');
    // 只读工具在计划模式下可用
    const planRead = await tools.executeTool('read_file', { path: 'a.js' }, { rootDir: dir, mode: 'plan' });
    check(planRead.includes('const a = 1;'), '计划模式允许 read_file');
    // 默认模式：确认被拒绝则不写
    const denied = await tools.executeTool('write_file', writeArgs, { rootDir: dir, mode: 'default', confirm: async () => false });
    check(denied.includes('拒绝') && !fs.existsSync(path.join(dir, 'plan.txt')), '默认模式拒绝后不写文件');
    // 默认模式：确认通过 → 写并自动备份
    const sess2 = backups.createBackupSession({ root: path.join(dir, 'bk2') });
    let asked = 0;
    const allowed = await tools.executeTool('write_file', { path: 'a.js', content: 'NEW' }, { rootDir: dir, mode: 'default', confirm: async (req) => { asked++; check(req.dangerous === true, '确认请求带 dangerous 标记'); return true; }, backupSession: sess2 });
    eq(asked, 1, '默认模式弹出 1 次确认');
    check(allowed.includes('已备份') && allowed.includes('/rollback'), 'write_file 结果提示已备份');
    eq(backups.listBackups(sess2)[0].path, path.join(dir, 'a.js'), 'write_file 自动登记备份');
  }

  // ═══════════ 7. MCP（假 stdio 服务） ═══════════
  {
    const dir = tmpDir('mcp');
    const serverJs = path.join(dir, 'fake-mcp.js');
    fs.writeFileSync(serverJs, `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
function send(o){ process.stdout.write(JSON.stringify(o) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  let m; try { m = JSON.parse(line); } catch (e) { return; }
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0.1' } } });
  } else if (m.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: m.id, result: { tools: [
      { name: 'echo', description: '回显文本', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
      { name: 'draw.line', description: '画线', inputSchema: { type: 'object', properties: { x: { type: 'number' } } } }
    ] } });
  } else if (m.method === 'tools/call') {
    if (m.params.name === 'echo') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'ECHO:' + (m.params.arguments.text || '') }] } });
    else send({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'not supported' }] } });
  } else if (m.id != null) {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
  }
});
`, 'utf-8');
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({
      mcpServers: { demo: { command: process.execPath, args: [serverJs] } }
    }), 'utf-8');
    eq(mcp.makeToolName('my server', 'draw.line'), 'mcp__my_server__draw_line', 'makeToolName 清理非法字符');
    const mgr = new mcp.McpManager({ rootDir: dir });
    const startRes = await mgr.startAll();
    eq(startRes.connected, 1, 'MCP 假服务连接成功');
    eq(startRes.tools, 2, 'MCP 工具数 2');
    const schemas = mgr.toolSchemas();
    check(schemas.some(s => s.name === 'mcp__demo__echo' && s.parameters.required.includes('text')), 'MCP 工具 schema 转换');
    check(schemas.some(s => s.name === 'mcp__demo__draw_line'), 'MCP 工具名清理');
    eq(await mgr.call('mcp__demo__echo', { text: '你好' }), 'ECHO:你好', 'MCP tools/call 返回文本');
    check((await mgr.call('mcp__demo__draw_line', { x: 1 })).includes('❌ MCP 工具返回错误'), 'isError 标记为错误');
    eq(mgr.status()[0].status, 'ready', 'MCP 状态 ready');
    // 经 executeTool：默认模式需确认、计划模式禁止、自动模式直接执行
    let asked = 0;
    const rDef = await tools.executeTool('mcp__demo__echo', { text: 'a' }, { rootDir: dir, mode: 'default', mcp: mgr, confirm: async () => { asked++; return true; } });
    eq(asked, 1, 'MCP 工具默认模式弹确认');
    eq(rDef, 'ECHO:a', 'MCP 工具默认模式执行结果');
    const rDeny = await tools.executeTool('mcp__demo__echo', { text: 'b' }, { rootDir: dir, mode: 'default', mcp: mgr, confirm: async () => false });
    check(rDeny.includes('拒绝'), 'MCP 工具被拒绝');
    const rPlan = await tools.executeTool('mcp__demo__echo', { text: 'c' }, { rootDir: dir, mode: 'plan', mcp: mgr });
    check(rPlan.startsWith('⛔') && rPlan.includes('计划模式'), '计划模式禁止 MCP 工具');
    const rAuto = await tools.executeTool('mcp__demo__echo', { text: 'd' }, { rootDir: dir, mode: 'auto', mcp: mgr, confirm: async () => { throw new Error('auto 不应确认'); } });
    eq(rAuto, 'ECHO:d', '自动模式直接执行 MCP 工具');
    // 未配置时返回空
    const mgrEmpty = new mcp.McpManager({ rootDir: tmpDir('mcp-empty') });
    eq(mgrEmpty.listTools().length, 0, '未配置 MCP 时工具为空');
    mgr.stopAll();
    eq(mgr.status()[0].status, 'stopped', 'stopAll 停止服务');
  }

  // ═══════════ 8. Agent：系统提示（AGENTS.md / 模式 / 规范）与压缩 ═══════════
  {
    const dir = tmpDir('agent');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# 项目约定\n所有新函数必须写注释\n', 'utf-8');
    const base = { baseUrl: 'http://127.0.0.1:1', apiKey: 'x', model: 'm', type: 'openai', rootDir: dir };
    const a = new Agent(base);
    check(a.systemPrompt.includes('所有新函数必须写注释'), 'Agent 自动加载 AGENTS.md 进 system prompt');
    check(a.systemPrompt.includes('batch_edit') && a.systemPrompt.includes('run_build') && a.systemPrompt.includes('run_tests'), 'system prompt 含批量编辑/编译/测试规范');
    check(a.systemPrompt.includes('自动备份') && a.systemPrompt.includes('/rollback'), 'system prompt 含备份与回滚要求');
    check(a.systemPrompt.includes('默认') || !a.systemPrompt.includes('运行模式：'), 'default 模式不追加模式段落');
    a.setMode('plan');
    check(a.systemPrompt.includes('运行模式：plan') && a.systemPrompt.includes('只读'), 'plan 模式系统提示');
    eq(a.mode, 'plan', 'setMode 更新 mode');
    a.setMode('auto');
    check(a.systemPrompt.includes('运行模式：auto'), 'auto 模式系统提示');
    // mode 变化会同步改写 OpenAI messages[0].content
    eq(a.messages[0].content, a.systemPrompt, 'OpenAI system 消息随模式同步');
    // _ctx 传递 mode / backupSession / mcp
    const ctx = a._ctx({});
    eq(ctx.mode, 'auto', '_ctx 带 mode');
    check(ctx.backupSession === a.backupSession, '_ctx 带 backupSession');
    check(a.systemPrompt.includes('模型是 m'), 'system prompt 含模型名');
    // 压缩（mock client）
    const a2 = new Agent(base);
    a2.messages.push({ role: 'user', content: '第一轮需求' + '背景'.repeat(800) }, { role: 'assistant', content: '第一轮回答' });
    let seenPrompt = '';
    a2.client = { chat: { completions: { create: async (body) => {
      seenPrompt = body.messages[1].content;
      return { choices: [{ message: { content: '## 摘要\n已处理第一轮' } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
    } } } };
    const before = a2.contextTokens();
    const cr = await a2.compact();
    check(seenPrompt.includes('第一轮需求') && seenPrompt.includes('第一轮回答'), '压缩请求包含历史记录');
    eq(cr.summary, '## 摘要\n已处理第一轮', '压缩返回摘要');
    eq(a2.messages.length, 3, 'OpenAI 压缩后 system+user+assistant');
    check(a2.messages[1].content.includes('已处理第一轮'), '压缩后摘要消息替换历史');
    check(!JSON.stringify(a2.messages).includes('第一轮回答'), '旧历史已被移除');
    check(cr.afterTokens < cr.beforeTokens && cr.afterTokens < 2000, '压缩后 token 显著下降');
    eq(cr.usage.totalTokens, 120, '压缩 usage 返回');
    eq(a2.compactionCount, 1, 'compactionCount 递增');
    // Anthropic 路径
    const a3 = new Agent({ ...base, type: 'anthropic' });
    a3.messages.push({ role: 'user', content: 'A需求' }, { role: 'assistant', content: 'A回答' });
    a3.client = { messages: { create: async () => ({ content: [{ type: 'text', text: 'A摘要' }], usage: { input_tokens: 50, output_tokens: 10 } }) } };
    const cr3 = await a3.compact();
    eq(a3.messages.length, 2, 'Anthropic 压缩后 2 条');
    check(a3.messages[0].content.includes('A摘要'), 'Anthropic 摘要消息');
    eq(cr3.usage.inputTokens, 50, 'Anthropic 压缩 usage');
    // 空摘要报错
    a2.client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: '   ' } }] }) } } };
    let threw = false;
    try { await a2.compact(); } catch (e) { threw = /没有返回摘要/.test(e.message); }
    check(threw, '空摘要抛错');
  }

  // ═══════════ 9. Engine：/compact 自动触发与手动压缩、模式/备份/MCP 代理 ═══════════
  {
    const dir = tmpDir('engine');
    const oldCwd = process.cwd();
    process.chdir(dir);
    try {
      const engine = new REPLAgentEngine({ baseUrl: 'http://127.0.0.1:1', apiKey: 'x', model: 'm', type: 'openai', skills: [], style: 'code', mode: 'default' });
      eq(engine.getMode(), 'default', 'engine 默认模式 default');
      eq(engine.getCompactThreshold(), 726000, 'engine 默认压缩阈值 726K');
      engine.setMode('plan');
      eq(engine.getMode(), 'plan', 'engine.setMode');
      eq(engine.agent.mode, 'plan', 'engine.setMode 透传 Agent');
      check(engine.agent.systemPrompt.includes('运行模式：plan'), 'engine 模式进入 system prompt');
      // 手动 compact
      let summarized = false;
      engine.agent.messages.push({ role: 'user', content: '历史需求' }, { role: 'assistant', content: '历史回答' });
      engine.agent.client = { chat: { completions: { create: async () => { summarized = true; return { choices: [{ message: { content: 'engine 摘要' } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }; } } } };
      const r = await engine.compact();
      check(summarized && r.summary === 'engine 摘要', 'engine.compact 调用模型生成摘要');
      eq(engine.getSessionStats().totalTokens >= 15, true, '压缩用量计入会话统计');
      // 无内容时 compact 抛错
      engine.clearSession();
      let err = '';
      try { await engine.compact(); } catch (e) { err = e.message; }
      check(/没有可压缩/.test(err), '空会话 compact 抛错');
      // 自动压缩：把阈值调到 100，sendMessage 前自动压缩
      engine.config.compactThreshold = 100;
      engine.agent.messages.push({ role: 'user', content: '字'.repeat(200) }, { role: 'assistant', content: '答' });
      let autoSummarized = false;
      let runCalled = false;
      engine.agent.compact = async () => {
        autoSummarized = true;
        engine.agent.messages = [{ role: 'system', content: 'S' }, { role: 'user', content: '压缩后的摘要' }, { role: 'assistant', content: 'ok' }];
        return { summary: 's', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, beforeTokens: 500, afterTokens: 50, beforeMessages: 3, afterMessages: 3 };
      };
      engine.agent.run = async (msg) => { runCalled = true; return { content: 'done:' + msg, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; };
      const notices = [];
      const res = await engine.sendMessage('新问题', { onNotice: (t) => notices.push(t) });
      check(autoSummarized && runCalled, '超过阈值时 sendMessage 先自动压缩再运行');
      check(notices.some(t => t.includes('自动压缩') && t.includes('正在压缩')), '自动压缩输出提示');
      check(notices.some(t => t.includes('已自动压缩上下文')), '自动压缩完成提示');
      eq(res.content, 'done:新问题', '压缩后正常发送用户消息');
      // 未超阈值不压缩
      engine.config.compactThreshold = 726000;
      autoSummarized = false;
      await engine.sendMessage('小问题', {});
      check(!autoSummarized, '未超过阈值不触发自动压缩');
      // 引擎备份回滚代理
      const f = path.join(dir, 'e.txt');
      fs.writeFileSync(f, 'E-ORIG', 'utf-8');
      backups.ensureBackup(engine.backupSession, f);
      fs.writeFileSync(f, 'E-NEW', 'utf-8');
      eq(engine.listBackups().length, 1, 'engine.listBackups');
      const rr = engine.rollback();
      eq(rr.restored[0], f, 'engine.rollback 恢复文件');
      eq(fs.readFileSync(f, 'utf-8'), 'E-ORIG', 'engine.rollback 内容恢复');
      eq(engine.listBackups().length, 0, '回滚后清空备份记录');
      // MCP 代理
      check(typeof engine.startMcp === 'function' && typeof engine.reloadMcp === 'function', 'engine 提供 startMcp/reloadMcp');
    } finally {
      process.chdir(oldCwd);
    }
  }

  // ═══════════ 10. Dock UI：/mod 浮层、mode chip、粘贴折叠 ═══════════
  {
    const term = new EventEmitter();
    term.width = 80; term.height = 28;
    term.grabInput = () => {}; term.clear = () => {}; term.cyan = () => {};
    const out = { write: () => {} };
    const submits = [];
    const config = { model: 'gpt-4o', style: 'code', mode: 'default' };
    const ui = new REPLDockUI(config, {
      term, out, exit: () => {}, animate: false,
      commands: [
        { cmd: '/help', desc: '帮助' }, { cmd: '/mod', desc: '模式' },
        { cmd: '/think', desc: '思考' }, { cmd: '/compact', desc: '压缩' }
      ],
      skills: () => [], pendingNames: () => [], loadedNames: () => [],
      onSubmit: (t) => { submits.push(t); }
    });
    const key = (name, data) => term.emit('key', name, [name], data || {});
    const type = (s) => { for (const ch of s) key(ch, { isCharacter: true, codepoint: ch.codePointAt(0) }); ui._renderNow(); };
    ui.init();
    ui._renderNow();
    // 默认模式：状态栏不显示 mode chip
    check(!ui._lastHits.some(h => h.kind === 'chip' && h.payload === 'mode'), '默认模式无 mode chip');
    ui.setMode('auto');
    ui._renderNow();
    const plain = () => ui._lastRows.map(r => ANSI.stripAnsi(r)).join('\n');
    check(plain().includes('mode: auto'), '非默认模式显示 mode chip');
    // 打开 /mod 浮层（与 /think 相同 pickEffort + 动画结构）
    const p = ui.pickEffort(modes.listModes(), 'auto', { kind: 'mode', title: '运行模式', subtitle: 'Agent Mode', icon: '◈' });
    ui._renderNow();
    let frameTxt = plain();
    check(frameTxt.includes('◈ 运行模式') && frameTxt.includes('Agent Mode'), '/mod 浮层标题与 /think 同款');
    check(frameTxt.includes('default') && frameTxt.includes('auto') && frameTxt.includes('plan'), '/mod 浮层显示三个模式档位');
    check(frameTxt.includes('自动模式'), '/mod 浮层显示当前档位说明');
    check(ui._lastHits.some(h => h.kind === 'effort-item' && h.payload === 0), '/mod 浮层可点击档位');
    key('LEFT'); ui._renderNow();
    check(plain().includes('标准模式'), '← 切到 default 显示其说明');
    key('RIGHT'); key('RIGHT'); ui._renderNow();
    check(plain().includes('计划模式'), '→ 切到 plan 显示其说明');
    key('ENTER');
    const chosen = await p;
    eq(chosen && chosen.id, 'plan', '/mod 浮层 Enter 返回 plan');
    check(!ui.effortState, '确认后浮层关闭');
    // 1-9 直选
    const p2 = ui.pickEffort(modes.listModes(), 'plan', { kind: 'mode', title: '运行模式', subtitle: 'Agent Mode', icon: '◈' });
    ui._renderNow();
    type('2');
    eq((await p2).id, 'auto', '/mod 浮层数字 2 直选 auto');
    // Esc 取消
    const p3 = ui.pickEffort(modes.listModes(), 'auto', { kind: 'mode', title: '运行模式', subtitle: 'Agent Mode', icon: '◈' });
    ui._renderNow();
    key('ESCAPE');
    eq(await p3, null, '/mod 浮层 Esc 取消返回 null');
    // 输入 /mod auto 回车：作为完整命令提交（不被面板条目截走）
    ui.inputBuffer = '';
    type('/mod auto');
    key('ENTER');
    eq(submits[submits.length - 1], '/mod auto', '带参数的 /mod auto 回车直接提交命令');
    // 点击 mode chip → 派发 /mod
    ui.setMode('auto'); ui._renderNow();
    const mc = ui._lastHits.find(h => h.kind === 'chip' && h.payload === 'mode');
    term.emit('mouse', 'MOUSE_LEFT_BUTTON_PRESSED', { x: mc.x1, y: mc.y1 });
    eq(submits[submits.length - 1], '/mod', '点击 mode chip 提交 /mod');
    // 粘贴折叠：超过 50 字 → 占位符显示，提交时展开完整内容
    const long = Array.from({ length: 12 }, (_, i) => '第' + (i + 1) + '行内容 abcdef').join('\n');
    ui._insertPasted(long);
    ui._renderNow();
    eq(ui.input.text, '[Past text for 12 lines]', '粘贴 >50 字折叠为占位符');
    check(plain().includes('[Past text for 12 lines]'), '输入框帧显示占位符');
    key('ENTER');
    eq(submits[submits.length - 1], long, '提交时展开为完整粘贴内容（含换行）');
    eq(ui.input.text, '', '提交后输入框清空');
    // ≤50 字不折叠
    ui._insertPasted('短文本');
    eq(ui.input.text, '短文本', '≤50 字粘贴保持原样');
    ui.input.clear();
    // 两个粘贴占位符按顺序展开
    ui._insertPasted('A'.repeat(60));
    ui.input.insert(' ');
    ui._insertPasted('B'.repeat(60));
    ui._renderNow();
    eq(ui.input.text, '[Past text for 1 lines] [Past text for 1 lines]', '两次粘贴各显示一个占位符');
    key('ENTER');
    eq(submits[submits.length - 1], 'A'.repeat(60) + ' ' + 'B'.repeat(60), '多次粘贴按顺序展开');
    ui.cleanup();
  }

  // 汇总
  console.log(`\n${failures ? '✗' : '✓'} 通过 ${passes} 项，失败 ${failures} 项`);
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本异常:', e);
  process.exit(2);
});

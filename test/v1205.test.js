/**
 * v1.20.5：代码完成能力与工程质量保障（自动 lint/format 检查、失败摘要、code_review 只读评审）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const qg = require('../src/quality-gate');
const Agent = require('../src/agent');
const { formatRunResult } = require('../src/agent-tools');
const { runExtraTool, EXTRA_SCHEMAS } = require('../src/tools-extra');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-1205-'));
}

test('quality v1.20.5: buildQualityCommands 识别 eslint / prettier 配置', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: {} }));
  fs.writeFileSync(path.join(dir, 'eslint.config.js'), 'module.exports = [];');
  fs.writeFileSync(path.join(dir, '.prettierrc'), '{}');
  fs.writeFileSync(path.join(dir, 'a.js'), 'const x = 1;\n');
  const cmds = qg.buildQualityCommands(dir, path.join(dir, 'a.js'));
  const names = cmds.map(c => c.name);
  assert.ok(names.includes('eslint'));
  assert.ok(names.includes('prettier'));
  const prettier = cmds.find(c => c.name === 'prettier');
  assert.equal(prettier.kind, 'format');
  assert.match(prettier.cmd, /--check/);
  assert.match(prettier.writeCmd, /--write/);
});

test('quality v1.20.5: buildQualityCommands 识别 Python ruff / flake8 / black 与 gofmt', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'ruff.toml'), 'line-length = 100');
  fs.writeFileSync(path.join(dir, 'a.py'), 'print(1)\n');
  const py = qg.buildQualityCommands(dir, path.join(dir, 'a.py')).map(c => c.name);
  assert.ok(py.includes('ruff'));
  assert.ok(py.includes('ruff-format'));

  const dir2 = tmpDir();
  fs.writeFileSync(path.join(dir2, '.flake8'), '[flake8]');
  fs.writeFileSync(path.join(dir2, 'pyproject.toml'), '[tool.black]\nline-length = 100\n');
  fs.writeFileSync(path.join(dir2, 'b.py'), 'x = 1\n');
  const py2 = qg.buildQualityCommands(dir2, path.join(dir2, 'b.py')).map(c => c.name);
  assert.ok(py2.includes('flake8'));
  assert.ok(py2.includes('black'));

  const dir3 = tmpDir();
  fs.writeFileSync(path.join(dir3, 'main.go'), 'package main\n');
  const go = qg.buildQualityCommands(dir3, path.join(dir3, 'main.go'));
  assert.equal(go.length, 1);
  assert.equal(go[0].name, 'gofmt');
});

test('quality v1.20.5: 无配置或非代码文件不返回检查命令', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'a.js'), 'x');
  fs.writeFileSync(path.join(dir, 'readme.md'), '# hi');
  assert.deepEqual(qg.buildQualityCommands(dir, path.join(dir, 'a.js')), []);
  assert.deepEqual(qg.buildQualityCommands(dir, path.join(dir, 'readme.md')), []);
});

test('quality v1.20.5: summarizeTestOutput 提取 node:test / jest / pytest / go 失败摘要', () => {
  const nodeOut = [
    '✔ ok test',
    '✖ failing test (3ms)',
    '  AssertionError [ERR_ASSERTION]: expected 1 to equal 2',
    'ℹ tests 2',
    'ℹ pass 1',
    'ℹ fail 1'
  ].join('\n');
  const s1 = qg.summarizeTestOutput(nodeOut);
  assert.match(s1, /【失败摘要】/);
  assert.match(s1, /✖ failing test/);
  assert.match(s1, /AssertionError/);
  assert.match(s1, /fail 1/);

  const jestOut = 'FAIL src/a.test.js\n  ● sum adds\n    Expected: 3\n    Received: 2\nTests: 1 failed, 1 total';
  const s2 = qg.summarizeTestOutput(jestOut);
  assert.match(s2, /FAIL src\/a\.test\.js/);
  assert.match(s2, /Tests: 1 failed/);

  const pyOut = 'FAILED tests/test_a.py::test_x - AssertionError: assert 1 == 2\n=== 1 failed, 2 passed in 0.12s ===';
  const s3 = qg.summarizeTestOutput(pyOut);
  assert.match(s3, /FAILED tests\/test_a\.py::test_x/);

  const goOut = '--- FAIL: TestAdd (0.00s)\n    a_test.go:10: got 2 want 3\nFAIL';
  const s4 = qg.summarizeTestOutput(goOut);
  assert.match(s4, /--- FAIL: TestAdd/);

  // 全部通过时不给失败摘要
  const passOut = '✔ ok\nℹ tests 3\nℹ pass 3\nℹ fail 0';
  assert.equal(qg.summarizeTestOutput(passOut), '');
  assert.equal(qg.summarizeTestOutput(''), '');
});

test('quality v1.20.5: formatRunResult 失败时附带失败摘要，通过时不附带', () => {
  const fail = formatRunResult('测试', 'npm test', { code: 1, stdout: '✖ one\nℹ fail 1', stderr: '' });
  assert.match(fail, /❌ 测试失败/);
  assert.match(fail, /【失败摘要】/);
  assert.match(fail, /【完整输出】/);
  const ok = formatRunResult('测试', 'npm test', { code: 0, stdout: 'ok', stderr: '' });
  assert.match(ok, /✅ 测试通过/);
  assert.ok(!ok.includes('【失败摘要】'));
});

test('quality v1.20.5: scanChangedFiles 发现冲突标记与调试输出', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'a.js'), [
    'const x = 1;',
    '<<<<<<< HEAD',
    'debugger;',
    'console.log(x);',
    '>>>>>>> branch'
  ].join('\n'));
  const f = qg.scanChangedFiles(dir, ['a.js']);
  assert.ok(f.some(x => /残留冲突标记/.test(x)));
  assert.ok(f.some(x => /debugger/.test(x)));
  assert.ok(f.some(x => /console\.log/.test(x)));
});

test('quality v1.20.5: buildReviewPrompt 包含文件、静态发现与 diff', () => {
  const p = qg.buildReviewPrompt({ files: ['a.js'], diff: '+const x = 1;', findings: ['a.js:1: 调试输出 console.log'], focus: '并发安全' });
  assert.match(p, /只读/);
  assert.match(p, /- a\.js/);
  assert.match(p, /并发安全/);
  assert.match(p, /\+const x = 1;/);
  assert.match(p, /console\.log/);
});

test('quality v1.20.5: code_review 工具启动只读子 Agent 并带上 REVIEW_TOOLS', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'a.js'), 'debugger;\n');
  let seen = null;
  const ctx = {
    rootDir: dir,
    runSubagent: async (req) => { seen = req; return '未发现明显问题'; }
  };
  const out = await runExtraTool('code_review', { files: ['a.js'], focus: '正确性' }, ctx);
  assert.ok(seen, '应调用 runSubagent');
  assert.deepEqual(seen.allowedTools, qg.REVIEW_TOOLS);
  assert.ok(seen.allowedTools.includes('read_file'));
  assert.ok(!seen.allowedTools.includes('write_file'));
  assert.ok(!seen.allowedTools.includes('run_shell'));
  assert.match(seen.prompt, /a\.js/);
  assert.match(out, /静态扫描发现 1 处/);
  assert.match(out, /【代码评审结果】/);
  assert.match(out, /未发现明显问题/);
  assert.ok(EXTRA_SCHEMAS.some(s => s.name === 'code_review'));
});

test('quality v1.20.5: code_review 没有改动时给出明确提示', async () => {
  const dir = tmpDir();
  const out = await runExtraTool('code_review', {}, { rootDir: dir, runSubagent: async () => 'x' });
  assert.match(out, /没有检测到改动文件/);
});

test('quality v1.20.5: 系统提示包含最小改动、自检、自动检查与 code_review 要求', () => {
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: tmpDir(), skills: [], hooksConfig: {}, memory: null, toolProfile: 'full' });
  const sp = a.systemPrompt;
  assert.match(sp, /最小改动/);
  assert.match(sp, /完成后自检/);
  assert.match(sp, /自动运行项目已配置的 lint/);
  assert.match(sp, /code_review/);
  // 默认 core 档未启用 code_review 时提示词不应提及它
  const core = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: tmpDir(), skills: [], hooksConfig: {}, memory: null });
  assert.ok(!core.systemPrompt.includes('code_review'));
});

test('quality v1.20.5: _execSubagent 支持 task.allowedTools 覆盖（只读评审）', async () => {
  const dir = tmpDir();
  const a = new Agent({ apiKey: 'k', baseUrl: 'http://x', model: 'gpt-4o-mini', type: 'openai', rootDir: dir, skills: [], hooksConfig: {}, memory: null });
  let captured = null;
  // 拦截子 Agent 构造后的 run，避免真实网络请求
  const OrigAgent = require('../src/agent');
  const origRun = OrigAgent.prototype.run;
  OrigAgent.prototype.run = async function (prompt) { captured = this; return { content: 'ok', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }; };
  try {
    await a._runSubagent({ description: '评审', prompt: 'review', allowedTools: ['read_file', 'grep'] });
    assert.deepEqual(captured.allowedTools, ['read_file', 'grep']);
  } finally {
    OrigAgent.prototype.run = origRun;
  }
});

test('quality v1.20.5: runQualityCheck 对无配置项目静默返回空字符串', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'a.js'), 'const x = 1;\n');
  const r = await qg.runQualityCheck(dir, [path.join(dir, 'a.js')], {});
  assert.equal(r, '');
});

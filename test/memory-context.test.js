const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mem = require('../src/memory');
const logger = require('../src/logger');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-test-'));
}

test('memory: 追加、读取、检索项目记忆', () => {
  const rootDir = tmpDir();
  const paths = mem.memoryPaths(rootDir);
  assert.strictEqual(paths.project, path.join(rootDir, '.apicode', 'memory.md'));
  const empty = mem.loadMemories(rootDir);
  assert.strictEqual(empty.project, '');
  const r1 = mem.appendMemory('用户偏好：回答用中文', { scope: 'project', rootDir, now: Date.UTC(2026, 0, 2, 3, 4) });
  assert.strictEqual(r1.scope, 'project');
  assert.ok(fs.existsSync(r1.file));
  mem.appendMemory('构建命令是 npm run build', { scope: 'project', rootDir, now: Date.UTC(2026, 0, 3, 3, 4) });
  const loaded = mem.loadMemories(rootDir);
  assert.ok(loaded.project.includes('用户偏好：回答用中文'));
  assert.ok(loaded.project.includes('构建命令是 npm run build'));
  assert.ok(loaded.chars > 0);
  const hits = mem.searchMemories(rootDir, '构建', 10);
  assert.strictEqual(hits.length, 1);
  assert.ok(hits[0].text.includes('构建命令'));
  assert.strictEqual(hits[0].scope, 'project');
  const all = mem.searchMemories(rootDir, '', 10);
  assert.ok(all.length >= 2);
  // 项目条目在前（最新优先）
  assert.ok(all[0].text.includes('构建命令'));
  assert.throws(() => mem.appendMemory('   ', { scope: 'project', rootDir }), /不能为空/);
});

test('memory: buildMemoryPrompt', () => {
  assert.strictEqual(mem.buildMemoryPrompt(null), '');
  assert.strictEqual(mem.buildMemoryPrompt({ project: '', global: '', paths: mem.memoryPaths(tmpDir()) }), '');
  const p = mem.buildMemoryPrompt({ project: 'P1', global: 'G1', paths: { project: 'p.md', global: 'g.md' } });
  assert.ok(p.includes('项目记忆') && p.includes('P1') && p.includes('全局记忆') && p.includes('G1'));
  const long = mem.buildMemoryPrompt({ project: 'x'.repeat(mem.MAX_PROMPT_CHARS + 100), global: '', paths: { project: 'p', global: 'g' } });
  assert.ok(long.length <= mem.MAX_PROMPT_CHARS + 300);
});

test('logger: 级别、span 与 trace', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'test.log');
  const lg = new logger.Logger({ level: 'debug', file, stderr: false });
  assert.strictEqual(lg.level, 'debug');
  lg.info('hello', { a: 1 });
  lg.warn('warn-msg');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(lines[0].msg, 'hello');
  assert.strictEqual(lines[0].a, 1);
  assert.strictEqual(lines[1].level, 'warn');
  lg.setLevel('info');
  lg.debug('should-not-log-after-level-change');
  lg.setLevel('error');
  lg.warn('ignored');
  const lines2 = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.strictEqual(lines2.length, 2);

  const id = lg.startTrace('test');
  const end = lg.startSpan(id, 'tool.read_file', { tool: 'read_file' });
  const span = end({ status: 'ok' });
  assert.ok(span.durationMs >= 0);
  const tr = lg.getTrace(id);
  assert.strictEqual(tr.id, id);
  assert.strictEqual(tr.spans.length, 1);
  assert.strictEqual(tr.spans[0].name, 'tool.read_file');
  assert.strictEqual(tr.spans[0].status, 'ok');
  assert.strictEqual(lg.lastTrace().id, id);
  assert.strictEqual(lg.getTrace('nope'), null);
});

test('logger: resolveLevel 与 APICODE_LOG_LEVEL', () => {
  const old = process.env.APICODE_LOG_LEVEL;
  process.env.APICODE_LOG_LEVEL = 'info';
  assert.strictEqual(logger.resolveLevel(), 'info');
  assert.strictEqual(logger.resolveLevel('debug'), 'debug');
  assert.strictEqual(logger.resolveLevel('bogus'), 'warn');
  if (old === undefined) delete process.env.APICODE_LOG_LEVEL; else process.env.APICODE_LOG_LEVEL = old;
});

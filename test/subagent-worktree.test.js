// 写操作子 Agent 的 git worktree 物理隔离测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// 隔离数据目录：待验收 worktree 登记写入状态库，不能污染真实 ~/.apicode
process.env.APICODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-wt-home-'));
const sw = require('../src/subagent-worktree');
const Agent = require('../src/agent');

function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-wt-')); }
function git(cwd, args) { return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }

function initRepo() {
  const repo = tmpDir('apicode-wt-repo-');
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

test('subagent-worktree: 只读 / 写操作判定与 isolation 解析', () => {
  assert.equal(sw.isReadOnlyTools(['read_file', 'grep', 'glob']), true);
  assert.equal(sw.isReadOnlyTools(['read_file', 'edit_file']), false);
  assert.equal(sw.isReadOnlyTools(['run_shell']), false);
  assert.equal(sw.isReadOnlyTools(null), false);
  assert.equal(sw.isReadOnlyTools([]), false);
  assert.equal(sw.resolveIsolation({}, null, {}, ['read_file', 'grep']), false);
  assert.equal(sw.resolveIsolation({}, null, {}, ['read_file', 'edit_file']), true);
  assert.equal(sw.resolveIsolation({ isolation: 'worktree' }, null, {}, ['read_file']), true);
  assert.equal(sw.resolveIsolation({ isolation: 'none' }, null, {}, ['edit_file']), false);
  assert.equal(sw.resolveIsolation({}, null, { subagentWorktree: false }, ['edit_file']), false);
  assert.equal(sw.resolveIsolation({ isolation: 'auto' }, null, { subagentWorktree: 'auto' }, ['edit_file']), true);
});

test('subagent-worktree: 创建 → 编辑提交 → diff → accept 合并进主工作区 → 删除', () => {
  const repo = initRepo();
  const wt = sw.prepareSubagentWorktree(repo);
  try {
    assert.notEqual(path.resolve(wt.path), path.resolve(repo));
    assert.ok(fs.existsSync(path.join(wt.path, 'a.txt')));
    assert.equal(wt.base.length, 40);
    fs.writeFileSync(path.join(wt.path, 'a.txt'), 'hello world\n', 'utf8');
    fs.writeFileSync(path.join(wt.path, 'b.txt'), 'new file\n', 'utf8');
    const cm = sw.commitSubagentWorktree(wt, 'subagent: test');
    assert.equal(cm.committed, true);
    assert.deepEqual(cm.files.sort(), ['a.txt', 'b.txt']);
    // 主工作区不受影响
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'hello\n');
    assert.equal(fs.existsSync(path.join(repo, 'b.txt')), false);
    const diff = sw.worktreeDiff(wt);
    assert.ok(diff.includes('hello world'));
    assert.ok(diff.includes('b.txt'));
    // 登记待验收
    sw.registerPendingWorktree({ id: wt.id, rootDir: repo, path: wt.path, branch: wt.branch, base: wt.base, description: '测试', files: cm.files, commit: cm.commit });
    assert.ok(sw.listPendingWorktrees().some(w => w.id === wt.id));
    // 验收合并
    const r = sw.acceptSubagentWorktree({ path: wt.path, base: wt.base, rootDir: repo });
    assert.equal(r.ok, true, r.error);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'hello world\n');
    assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8').replace(/\r\n/g, '\n'), 'new file\n');
    sw.removeWorktreeFiles({ rootDir: repo, path: wt.path, branch: wt.branch });
    sw.removePendingWorktree(wt.id);
    assert.equal(fs.existsSync(wt.path), false);
    assert.equal(sw.getPendingWorktree(wt.id), null);
  } finally {
    try { sw.removeWorktreeFiles({ rootDir: repo, path: wt.path, branch: wt.branch }); } catch (e) { /* ignore */ }
  }
});

test('subagent-worktree: 无改动的子 Agent 不提交、不留待验收', () => {
  const repo = initRepo();
  const wt = sw.prepareSubagentWorktree(repo);
  try {
    const cm = sw.commitSubagentWorktree(wt, 'noop');
    assert.equal(cm.committed, false);
    assert.deepEqual(cm.files, []);
    assert.equal(sw.worktreeDiff(wt).trim(), '');
  } finally {
    sw.removeWorktreeFiles({ rootDir: repo, path: wt.path, branch: wt.branch });
  }
});

test('subagent-worktree: _execSubagent 对写操作子 Agent 自动隔离，主工作区不变、结果附带待验收信息', async () => {
  const repo = initRepo();
  const parent = new Agent({
    type: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://api.example.com/v1', rootDir: repo,
    reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false,
    sessionState: { todos: [], memoryNotes: [] }
  });
  let subRoot = '';
  parent.subagentFactory = (cfg) => {
    subRoot = cfg.rootDir;
    return {
      type: 'openai', systemPrompt: '', messages: [],
      _syncSystemPrompt() {},
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      subagentInbox: [],
      async run() {
        fs.writeFileSync(path.join(cfg.rootDir, 'c.txt'), 'from subagent\n', 'utf8');
        return { content: '改完了' };
      }
    };
  };
  const out = await parent._execSubagent({ description: '写文件', prompt: 'x' }, null, '写文件', {});
  assert.notEqual(path.resolve(subRoot), path.resolve(repo), '子 Agent 应在独立 worktree 中运行');
  assert.equal(fs.existsSync(path.join(repo, 'c.txt')), false, '主工作区不应被改动');
  assert.ok(out.includes('改完了'));
  assert.ok(out.includes('worktree 待验收'));
  const pending = sw.listPendingWorktrees();
  assert.equal(pending.length, 1, JSON.stringify(pending.map(w => ({ id: w.id, desc: w.description, root: w.rootDir }))));
  assert.ok(pending[0].files.includes('c.txt'));
  // 清理
  sw.removeWorktreeFiles(pending[0]);
  sw.removePendingWorktree(pending[0].id);
});

test('subagent-worktree: 只读子 Agent（allowedTools 无写工具）共享主工作区', async () => {
  const repo = initRepo();
  const parent = new Agent({
    type: 'openai', apiKey: 'k', model: 'gpt-4o', baseUrl: 'https://api.example.com/v1', rootDir: repo,
    reasoningEffort: 'off', agentsMd: { files: [], text: '', chars: 0 }, memoryEnabled: false,
    sessionState: { todos: [], memoryNotes: [] }
  });
  let subRoot = '';
  parent.subagentFactory = (cfg) => {
    subRoot = cfg.rootDir;
    return { type: 'openai', systemPrompt: '', messages: [], _syncSystemPrompt() {}, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, subagentInbox: [], async run() { return { content: '调研结果' }; } };
  };
  const out = await parent._execSubagent({ description: '调研', prompt: 'x', allowedTools: ['read_file', 'grep'] }, null, '调研', {});
  assert.equal(path.resolve(subRoot), path.resolve(repo));
  assert.equal(out, '调研结果');
});

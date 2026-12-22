/**
 * v1.20.3：跨平台沙箱加固 + PR 评审意见处理 + 内联 diff 逐 hunk 接受/拒绝
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ansi = require('../src/tui/ansi');
const sandbox = require('../src/sandbox');
const hunkReview = require('../src/hunk-review');
const prFix = require('../src/pr-fix');
const REPLDockUI = require('../src/repl-dock-ui');

ansi.setColorLevel(3);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-1203-'));
}

// ─────────────────────────── 沙箱 ───────────────────────────

test('sandbox v1.20.3: probeSandboxTool 可注入；失败时 detect 返回 none + 原因', () => {
  assert.equal(sandbox.probeSandboxTool('bwrap', '/usr/bin/bwrap', { probe: () => true }), true);
  assert.equal(sandbox.probeSandboxTool('bwrap', '/usr/bin/bwrap', { probe: () => false }), false);
  assert.equal(sandbox.probeSandboxTool('bwrap', '/usr/bin/bwrap', { probe: () => { throw new Error('x'); } }), false);

  const ok = sandbox.detectSandboxTools({ platform: 'linux', which: () => '/usr/bin/bwrap', probe: () => true });
  assert.equal(ok.kind, 'bwrap');
  const bad = sandbox.detectSandboxTools({ platform: 'linux', which: () => '/usr/bin/bwrap', probe: () => false });
  assert.equal(bad.kind, 'none');
  assert.match(bad.reason, /bwrap 探测失败/);

  const macBad = sandbox.detectSandboxTools({ platform: 'darwin', which: (n) => (n === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null), probe: () => false });
  assert.equal(macBad.kind, 'none');
  assert.match(macBad.reason, /sandbox-exec 探测失败/);
  const macOk = sandbox.detectSandboxTools({ platform: 'darwin', which: (n) => (n === 'sandbox-exec' ? '/usr/bin/sandbox-exec' : null), probe: () => true });
  assert.equal(macOk.kind, 'sandbox-exec');
});

test('sandbox v1.20.3: mode=on 且探测失败时拒绝执行', () => {
  const s = sandbox.createSandbox({ mode: 'on', platform: 'linux', which: () => '/usr/bin/bwrap', probe: () => false, rootDir: tmpDir() });
  assert.equal(s.kind, 'none');
  assert.match(s.reason, /拒绝执行/);
  assert.match(s.reason, /bwrap 探测失败/);
  const w = s.wrap('ls');
  assert.equal(w.refused, true);
  // auto 模式则回退软沙箱
  const a = sandbox.createSandbox({ mode: 'auto', platform: 'linux', which: () => '/usr/bin/bwrap', probe: () => false, rootDir: tmpDir() });
  assert.equal(a.kind, 'soft');
});

test('sandbox v1.20.3: bwrap 参数包含只读根、写白名单目录、默认禁网', () => {
  const root = tmpDir();
  const args = sandbox.bwrapArgs('echo hi', { rootDir: root, cwd: root, allowNetwork: false, tmpDir: '/tmp' });
  const joined = args.join(' ');
  assert.ok(args.includes('--ro-bind'));
  assert.ok(joined.includes(`--bind ${root} ${root}`));
  assert.ok(joined.includes('--bind /tmp /tmp'));
  assert.ok(args.includes('--unshare-net'));
  assert.ok(args.includes('--unshare-pid') && args.includes('--unshare-ipc') && args.includes('--unshare-uts'));
  assert.ok(args.includes('--die-with-parent'));
  assert.deepEqual(args.slice(-3), ['/bin/sh', '-c', 'echo hi']);
  const net = sandbox.bwrapArgs('echo hi', { rootDir: root, allowNetwork: true });
  assert.ok(!net.includes('--unshare-net'));
});

test('sandbox v1.20.3: seatbelt profile 默认禁网，允许写项目根/临时目录', () => {
  const p = sandbox.seatbeltProfile('/work/proj', { tmpDir: '/work/tmp' });
  assert.match(p, /\(deny network\*\)/);
  assert.match(p, /\(allow file-write\* \(subpath "\/work\/proj"\)\)/);
  assert.match(p, /\(allow file-write\* \(subpath "\/work\/tmp"\)\)/);
  assert.match(p, /\(subpath "\/private\/tmp"\)/);
  const open = sandbox.seatbeltProfile('/work/proj', { allowNetwork: true });
  assert.ok(!/\(deny network\*\)/.test(open));
  // createSandbox 默认不外放网络
  const s = sandbox.createSandbox({ mode: 'on', platform: 'darwin', hasSandboxExec: true, rootDir: '/work/proj' });
  const w = s.wrap('ls');
  assert.match(w.args[1], /\(deny network\*\)/);
});

test('sandbox v1.20.3: CLI `apicode sandbox --json` 输出状态', () => {
  const cli = path.join(__dirname, '..', 'bin', 'cli.js');
  const out = execFileSync(process.execPath, [cli, 'sandbox', '--json', '--no-probe', '--mode', 'off'], { encoding: 'utf8' });
  const info = JSON.parse(out);
  assert.equal(info.mode, 'off');
  assert.equal(info.kind, 'none');
  assert.equal(info.systemLevel, false);
  assert.equal(typeof info.reason, 'string');
});

// ─────────────────────────── PR 评审意见 ───────────────────────────

test('pr-fix v1.20.3: normalizeReviewComments 过滤机器人/空内容并规范化三类来源', () => {
  const list = prFix.normalizeReviewComments(
    [{ id: 1, user: { login: 'alice' }, body: '普通评论', html_url: 'u1' }, { id: 2, user: { login: 'dependabot[bot]' }, body: 'bump' }, { id: 3, user: { login: 'bob' }, body: '  ' }],
    [{ id: 10, user: { login: 'carol' }, body: '这里有问题', path: 'src/a.js', line: 12, html_url: 'u2' }],
    [{ id: 20, user: { login: 'dave' }, body: '请补测试', state: 'CHANGES_REQUESTED' }, { id: 21, user: { login: 'github-actions[bot]' }, body: 'ci' }]
  );
  assert.equal(list.length, 3);
  const inline = list.find(c => c.kind === 'review_comment');
  assert.equal(inline.author, 'carol');
  assert.equal(inline.path, 'src/a.js');
  assert.equal(inline.line, 12);
  const rev = list.find(c => c.kind === 'review');
  assert.equal(rev.state, 'CHANGES_REQUESTED');
  const issue = list.find(c => c.kind === 'issue_comment');
  assert.equal(issue.author, 'alice');
  // 去重
  const dup = prFix.normalizeReviewComments([{ id: 1, user: { login: 'alice' }, body: 'x' }], [], []);
  const dup2 = prFix.normalizeReviewComments(dup, [], []);
  assert.equal(dup2.length, 1);
});

test('pr-fix v1.20.3: summarizeReviewComments 与 buildFixPrompt 包含评审意见', () => {
  const cs = [{ kind: 'review_comment', author: 'carol', path: 'a.js', line: 3, body: '改一下命名' }];
  const sum = prFix.summarizeReviewComments(cs, 4000);
  assert.match(sum, /\[carol\]/);
  assert.match(sum, /a\.js:3/);
  assert.match(sum, /改一下命名/);
  const prompt = prFix.buildFixPrompt({ pr: { number: 7, title: 't' }, failures: [], reviewComments: cs, files: [], round: 1, maxRounds: 3, repo: 'o/r' });
  assert.match(prompt, /评审意见/);
  assert.match(prompt, /## PR 评审意见/);
  assert.match(prompt, /改一下命名/);
  assert.ok(!prompt.includes('## 失败的检查'));
  const both = prFix.buildFixPrompt({ pr: { number: 7 }, failures: [{ name: 'test' }], reviewComments: cs, round: 1, maxRounds: 3, repo: 'o/r' });
  assert.match(both, /失败检查与评审意见/);
  assert.match(both, /## 失败的检查/);
  assert.match(both, /## PR 评审意见/);
});

test('pr-fix v1.20.3: 检查全绿但有未处理评审 → 修复并回复评论', async () => {
  const calls = [];
  const gh = async (method, apiPath, body) => {
    calls.push({ method, apiPath, body });
    if (method === 'GET' && /\/pulls\?/.test(apiPath)) return [{ number: 5, title: 'PR', head: { ref: 'feat', sha: 'aaa' } }];
    if (method === 'GET' && /\/pulls\/5$/.test(apiPath)) return { number: 5, title: 'PR', head: { ref: 'feat', sha: 'bbb' } };
    if (method === 'GET' && /\/pulls\/5\/reviews/.test(apiPath)) {
      return calls.some(c => c.method === 'POST' && /replies/.test(c.apiPath)) ? [] : [{ id: 20, user: { login: 'dave' }, body: '请补测试', state: 'CHANGES_REQUESTED' }];
    }
    if (method === 'GET' && /\/pulls\/5\/comments/.test(apiPath)) return calls.some(c => c.method === 'POST' && /replies/.test(c.apiPath)) ? [] : [{ id: 10, user: { login: 'carol' }, body: '改命名', path: 'a.js', line: 3 }];
    if (method === 'GET' && /\/issues\/5\/comments/.test(apiPath)) return [];
    if (method === 'GET' && /check-runs/.test(apiPath)) return { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] };
    if (method === 'GET' && /\/status$/.test(apiPath)) return { state: 'success', statuses: [] };
    if (method === 'GET' && /\/files/.test(apiPath)) return [];
    if (method === 'POST') return {};
    return {};
  };
  const prompts = [];
  const gitCalls = [];
  const gt = (args) => {
    gitCalls.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: ' M a.js\n' };
    return { code: 0, stdout: '', stderr: '' };
  };
  let addressedNow = false;
  const gh2 = async (method, apiPath, body) => {
    if (method === 'GET' && /\/pulls\/5\/reviews/.test(apiPath) && addressedNow) return [];
    if (method === 'GET' && /\/pulls\/5\/comments/.test(apiPath) && addressedNow) return [];
    return gh(method, apiPath, body);
  };
  const origGit = gitCalls;
  const res = await prFix.runPrFixLoop({
    repo: 'o/r', pr: { number: 5, title: 'PR', head: { ref: 'feat', sha: 'aaa' } }, cwd: tmpDir(),
    gh: gh2, maxRounds: 2, waitSeconds: 0, pollMs: 1, sleep: async () => {},
    runAgent: async (p) => { prompts.push(p); addressedNow = true; return { ok: true, output: 'done' }; },
    git: (args) => { origGit.push(args.join(' ')); return args[0] === 'status' ? { code: 0, stdout: ' M a.js\n' } : { code: 0, stdout: '', stderr: '' }; },
    reply: true, replyBody: '已修复，请复查'
  });
  assert.equal(res.status, 'passed', JSON.stringify(res));
  assert.equal(res.ok, true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /PR 评审意见/);
  assert.match(prompts[0], /改命名/);
  // 提交信息为评审修复
  assert.ok(calls.some(c => c.method === 'POST' && /\/pulls\/5\/comments\/10\/replies$/.test(c.apiPath)), JSON.stringify(calls.map(c => c.method + ' ' + c.apiPath)));
  assert.ok(calls.some(c => c.method === 'POST' && /\/issues\/5\/comments$/.test(c.apiPath)));
  assert.equal(res.replied, 2);
  assert.match(prFix.formatPrFixReport(res), /回复评审 2 条/);
});

test('pr-fix v1.20.3: handleReviews=false 时忽略评审意见（只看检查）', async () => {
  const gh = async (method, apiPath) => {
    if (method === 'GET' && /\/pulls\/5\/reviews/.test(apiPath)) return [{ id: 20, user: { login: 'dave' }, body: '请补测试' }];
    if (method === 'GET' && /\/pulls\/5\/comments/.test(apiPath)) return [];
    if (method === 'GET' && /\/issues\/5\/comments/.test(apiPath)) return [];
    if (method === 'GET' && /check-runs/.test(apiPath)) return { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] };
    if (method === 'GET' && /\/status$/.test(apiPath)) return { state: 'success', statuses: [] };
    return {};
  };
  const res = await prFix.runPrFixLoop({ repo: 'o/r', pr: { number: 5, head: { sha: 'aaa' } }, cwd: tmpDir(), gh, handleReviews: false, maxRounds: 1, sleep: async () => {} });
  assert.equal(res.status, 'passed');
  assert.equal(res.rounds, 0);
});

test('pr-fix v1.20.3: dry-run 展示待处理评审意见', async () => {
  const gh = async (method, apiPath) => {
    if (method === 'GET' && /\/pulls\/5\/comments/.test(apiPath)) return [{ id: 10, user: { login: 'carol' }, body: '改命名', path: 'a.js', line: 3 }];
    if (method === 'GET' && /\/pulls\/5\/reviews/.test(apiPath)) return [];
    if (method === 'GET' && /\/issues\/5\/comments/.test(apiPath)) return [];
    if (method === 'GET' && /check-runs/.test(apiPath)) return { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] };
    if (method === 'GET' && /\/status$/.test(apiPath)) return { state: 'success', statuses: [] };
    if (method === 'GET' && /\/files/.test(apiPath)) return [];
    return {};
  };
  const res = await prFix.runPrFixLoop({ repo: 'o/r', pr: { number: 5, head: { sha: 'aaa' } }, cwd: tmpDir(), gh, dryRun: true, maxRounds: 1, sleep: async () => {} });
  assert.equal(res.status, 'dry-run');
  assert.equal(res.reviewComments.length, 1);
  assert.equal(res.failures.length, 0);
  const rep = prFix.formatPrFixReport(res);
  assert.match(rep, /1 条评审意见/);
  assert.match(rep, /改命名/);
});

// ─────────────────────────── hunk 评审 ───────────────────────────

test('hunk-review: 构建多个 hunk，按接受/拒绝重建文件内容', () => {
  const oldText = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const newLines = oldText.split('\n');
  newLines[1] = 'LINE 2';
  newLines[15] = 'LINE 16';
  const newText = newLines.join('\n');
  const change = hunkReview.buildChangeSet({ path: 'a.txt', absPath: '/tmp/a.txt', oldText, newText });
  assert.equal(change.hunks.length, 2);
  assert.deepEqual(change.accepted, [true, true]);
  assert.deepEqual(hunkReview.changeStats(change), { add: 2, del: 2, rejected: 0, total: 2 });

  // 拒绝第 2 块 → 只保留第 1 块的修改
  const r1 = hunkReview.applyHunkDecisions(change, [true, false]);
  assert.equal(r1.ok, true);
  const l1 = r1.content.split('\n');
  assert.equal(l1[1], 'LINE 2');
  assert.equal(l1[15], 'line 16');
  const st1 = hunkReview.changeStats(Object.assign({}, change, { accepted: [true, false] }));
  assert.deepEqual(st1, { add: 1, del: 1, rejected: 1, total: 2 });

  // 拒绝全部 → 旧文本；接受全部 → 新文本
  assert.equal(hunkReview.applyHunkDecisions(change, [false, false]).content, oldText);
  assert.equal(hunkReview.applyHunkDecisions(change).content, newText);
  // 拒绝第 1 块
  const r2 = hunkReview.applyHunkDecisions(change, [false, true]);
  assert.equal(r2.content.split('\n')[1], 'line 2');
  assert.equal(r2.content.split('\n')[15], 'LINE 16');
});

// ─────────────────────────── 会话界面 hunk 按钮 ───────────────────────────

function makeUi() {
  const ui = Object.create(REPLDockUI.prototype);
  ui._blocks = new Map();
  ui._wrapCache = [];
  ui._expanded = new Set();
  ui._textVersion = 0;
  ui._touchText = () => { ui._textVersion++; };
  ui._invalidateBlock = REPLDockUI.prototype._invalidateBlock;
  return ui;
}

test('ui v1.20.3: 工具块渲染每块 [接受][拒绝] 按钮与命中区域', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.txt');
  const oldText = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const lines = oldText.split('\n'); lines[1] = 'LINE 2'; lines[15] = 'LINE 16';
  const newText = lines.join('\n');
  fs.writeFileSync(file, newText, 'utf8');
  const change = hunkReview.buildChangeSet({ path: 'a.txt', absPath: file, oldText, newText });
  const blk = { id: 't1', name: 'edit_file', expanded: false, done: true, argsText: '{}', resultText: 'ok', diffs: [{ path: 'a.txt', diff: change.diff, absPath: file, oldText, newText }], changes: [change], diffStat: { add: 2, del: 2 } };
  const out = REPLDockUI.prototype._toolLines.call(null, blk, 100);
  const plain = out.map(l => ansi.stripAnsi(l));
  const btns = plain.filter(l => l.includes('[接受✓]') && l.includes('[拒绝]'));
  assert.equal(btns.length, 2);
  assert.ok(plain.some(l => l.includes('LINE 2')));
  assert.ok(plain.some(l => l.includes('-line 2')));
  assert.equal(blk._hits.length, 4);
  const acc = blk._hits.filter(h => h.kind === 'hunk-accept');
  const rej = blk._hits.filter(h => h.kind === 'hunk-reject');
  assert.equal(acc.length, 2);
  assert.equal(rej.length, 2);
  // 命中列落在按钮文字上（按显示列，CJK 占 2 列）
  const colsSlice = (str, from, to) => {
    let w = 0, out = '';
    for (const ch of str) {
      const cw = ansi.visWidth(ch);
      for (let k = 0; k < cw; k++) {
        const col = w + k + 1;
        if (col >= from && col <= to) out += k === 0 ? ch : '';
      }
      w += cw;
    }
    return out;
  };
  const h0 = acc[0];
  assert.equal(colsSlice(plain[h0.line], h0.x1, h0.x2), '[接受✓]');
  const r0 = rej[0];
  assert.equal(colsSlice(plain[r0.line], r0.x1, r0.x2), '[拒绝]');
  assert.deepEqual(h0.payload, { blkId: 't1', file: 0, hunk: 0 });
});

test('ui v1.20.3: _hunkDecision 拒绝一块 → 写回文件、状态与统计更新；再接受恢复', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'a.txt');
  const oldText = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const lines = oldText.split('\n'); lines[1] = 'LINE 2'; lines[15] = 'LINE 16';
  const newText = lines.join('\n');
  fs.writeFileSync(file, newText, 'utf8');
  const change = hunkReview.buildChangeSet({ path: 'a.txt', absPath: file, oldText, newText });
  const ui = makeUi();
  const blk = { id: 't1', idx: 0, name: 'edit_file', expanded: false, done: true, argsText: '{}', resultText: 'ok', diffs: [{ path: 'a.txt', diff: change.diff, absPath: file, oldText, newText }], changes: [change], diffStat: { add: 2, del: 2 }, rev: 0 };
  ui._blocks.set('t1', blk);

  const ok = ui._hunkDecision({ blkId: 't1', file: 0, hunk: 1 }, false);
  assert.equal(ok, true);
  const after = fs.readFileSync(file, 'utf8');
  assert.match(after, /LINE 2/);
  assert.match(after, /\nline 16\n/);
  assert.deepEqual(blk.changes[0].accepted, [true, false]);
  assert.deepEqual(blk.diffStat, { add: 1, del: 1 });
  assert.equal(blk.rev, 1);
  // 渲染反映拒绝状态
  const plain = REPLDockUI.prototype._toolLines.call(null, blk, 100).map(l => ansi.stripAnsi(l));
  assert.ok(plain.some(l => l.includes('[拒绝✓]')));
  assert.ok(plain.some(l => l.includes('已拒绝 1/2 块')));

  // 重新接受 → 文件恢复为 AI 改后的新内容
  const ok2 = ui._hunkDecision({ blkId: 't1', file: 0, hunk: 1 }, true);
  assert.equal(ok2, true);
  assert.equal(fs.readFileSync(file, 'utf8'), newText);
  assert.deepEqual(blk.diffStat, { add: 2, del: 2 });
  assert.equal(blk.rev, 2);
  // 未知块返回 false
  assert.equal(ui._hunkDecision({ blkId: 'nope', file: 0, hunk: 0 }, false), false);
});

test('ui v1.20.3: _clickAt 把 hunk 命中路由到 _hunkDecision', () => {
  const ui = makeUi();
  let called = null;
  ui._hitTest = () => ({ kind: 'hunk-reject', payload: { blkId: 't1', file: 0, hunk: 1 } });
  ui._hunkDecision = (p, a) => { called = { p, a }; return true; };
  ui._blocks = new Map();
  ui.now = () => 0;
  ui.busy = false;
  ui._clickAt(5, 5);
  assert.deepEqual(called, { p: { blkId: 't1', file: 0, hunk: 1 }, a: false });
});

test('sandbox v1.20.3: createSandbox 的 bwrap 默认禁网（allowNetwork 未传时不放行网络）', () => {
  const root = tmpDir();
  const s = sandbox.createSandbox({ mode: 'on', platform: 'linux', hasBwrap: true, rootDir: root });
  const w = s.wrap('echo hi', root);
  assert.strictEqual(w.command, 'bwrap');
  assert.ok(w.args.includes('--unshare-net'), '未传 allowNetwork 时 bwrap 必须带 --unshare-net');
  const open = sandbox.createSandbox({ mode: 'on', platform: 'linux', hasBwrap: true, rootDir: root, allowNetwork: true });
  assert.ok(!open.wrap('echo hi', root).args.includes('--unshare-net'));
});

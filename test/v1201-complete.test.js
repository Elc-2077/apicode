/**
 * v1.20.1：复杂任务编排（orchestrate）· 自动 PR 修复闭环（pr-fix）· 视觉回归验证（visual）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const orch = require('../src/orchestrator');
const pf = require('../src/pr-fix');
const vr = require('../src/visual-regression');
const { runExtraTool, EXTRA_SCHEMAS } = require('../src/tools-extra');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'apicode-v1201-'));
}

/* ───────────── orchestrator ───────────── */

test('orchestrate: normalizeSpec 校验缺 prompt / 未知依赖 / 自依赖 / 重复 id / 环', () => {
  assert.equal(orch.normalizeSpec({ steps: [] }).ok, false);
  assert.equal(orch.normalizeSpec({ steps: [{ id: 'a' }] }).ok, false);
  const unknown = orch.normalizeSpec({ steps: [{ id: 'a', prompt: 'x', depends_on: ['zzz'] }] });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /不存在/);
  const self = orch.normalizeSpec({ steps: [{ id: 'a', prompt: 'x', depends_on: ['a'] }] });
  assert.equal(self.ok, false);
  const dup = orch.normalizeSpec({ steps: [{ id: 'a', prompt: 'x' }, { id: 'a', prompt: 'y' }] });
  assert.equal(dup.ok, false);
  const cyc = orch.normalizeSpec({ steps: [{ id: 'a', prompt: 'x', depends_on: ['b'] }, { id: 'b', prompt: 'y', depends_on: ['a'] }] });
  assert.equal(cyc.ok, false);
  assert.match(cyc.error, /循环|环/);
  // 数组形式 + task 字段 + dependsOn 别名
  const ok = orch.normalizeSpec([{ task: 'do a', dependsOn: [] }, { task: 'do b', needs: ['s1'] }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.steps.length, 2);
  assert.equal(ok.steps[0].id, 's1');
  assert.equal(ok.steps[1].prompt, 'do b');
  assert.deepEqual(ok.steps[1].dependsOn, ['s1']);
});

test('orchestrate: 按拓扑层级执行，无依赖步骤并行，上游结果注入下游提示词', async () => {
  const order = [];
  let active = 0, maxActive = 0;
  const deps = {
    concurrency: 2,
    runStep: async (step, ctx) => {
      active++; maxActive = Math.max(maxActive, active);
      order.push('start:' + step.id);
      await new Promise(r => setTimeout(r, step.id === 'a' ? 20 : 10));
      active--;
      order.push('end:' + step.id);
      if (step.id === 'c') {
        assert.match(ctx.prompt, /OUT-A/);
        assert.match(ctx.prompt, /OUT-B/);
        assert.equal(ctx.upstream.length, 2);
      }
      return 'OUT-' + step.id.toUpperCase();
    }
  };
  const r = await orch.runOrchestration({
    goal: 'build feature',
    steps: [
      { id: 'a', prompt: 'A' },
      { id: 'b', prompt: 'B' },
      { id: 'c', prompt: 'C', depends_on: ['a', 'b'] }
    ]
  }, deps);
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(r.attempts, 3);
  assert.equal(maxActive, 2);
  assert.ok(order.indexOf('end:a') < order.indexOf('start:c'));
  assert.ok(order.indexOf('end:b') < order.indexOf('start:c'));
  assert.equal(r.results.c, 'OUT-C');
  assert.match(r.report, /done|✅/);
});

test('orchestrate: 失败自动重试，重试后成功', async () => {
  let calls = 0;
  const r = await orch.runOrchestration({ steps: [{ id: 'flaky', prompt: 'p', retries: 2 }] }, {
    runStep: async () => {
      calls++;
      if (calls < 3) return { ok: false, error: 'boom ' + calls };
      return { ok: true, output: 'finally' };
    }
  });
  assert.equal(r.ok, true);
  assert.equal(calls, 3);
  assert.equal(r.steps[0].attempts, 3);
  assert.equal(r.results.flaky, 'finally');
});

test('orchestrate: 失败默认停止并跳过下游；on_failure=continue 时其他分支继续', async () => {
  const ran = [];
  const r1 = await orch.runOrchestration({
    steps: [
      { id: 'a', prompt: 'a' },
      { id: 'b', prompt: 'b', depends_on: ['a'] },
      { id: 'c', prompt: 'c', depends_on: ['a'] }
    ]
  }, { runStep: async (s) => { ran.push(s.id); return { ok: false, error: 'fail' }; } });
  assert.equal(r1.ok, false);
  assert.equal(r1.steps.find(s => s.id === 'a').status, 'failed');
  assert.equal(r1.steps.find(s => s.id === 'b').status, 'skipped');
  assert.equal(r1.steps.find(s => s.id === 'c').status, 'skipped');

  const ran2 = [];
  const r2 = await orch.runOrchestration({
    steps: [
      { id: 'a', prompt: 'a', on_failure: 'continue' },
      { id: 'b', prompt: 'b', depends_on: ['a'] },
      { id: 'c', prompt: 'c' }
    ]
  }, { runStep: async (s) => { ran2.push(s.id); return s.id === 'a' ? { ok: false, error: 'fail' } : { ok: true, output: 'ok' }; } });
  assert.equal(r2.status, 'partial');
  assert.deepEqual(ran2.sort(), ['a', 'c']);
  assert.equal(r2.steps.find(s => s.id === 'b').status, 'skipped');
  assert.equal(r2.steps.find(s => s.id === 'c').status, 'done');
  assert.equal(r2.ok, false);
});

test('orchestrate: worktree 钩子传入工作目录，状态持久化到 .apicode/orchestrations', async () => {
  const dir = tmpDir();
  const seen = [];
  const r = await orch.runOrchestration({ goal: 'g', steps: [{ id: 'w', prompt: 'edit', worktree: true }] }, {
    persistDir: dir, id: 'test-orch',
    withWorktree: async (step, run) => {
      const out = await run('/tmp/wt-w');
      return { ok: true, output: out.output, workdir: '/tmp/wt-w', branch: 'apicode/w' };
    },
    runStep: async (step, ctx) => { seen.push(ctx.workdir); assert.match(ctx.prompt, /\/tmp\/wt-w/); return 'done'; }
  });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ['/tmp/wt-w']);
  assert.equal(r.steps[0].workdir, '/tmp/wt-w');
  assert.equal(r.steps[0].branch, 'apicode/w');
  const file = orch.stateFile(dir, 'test-orch');
  assert.ok(fs.existsSync(file));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.state.status, 'done');
});

test('orchestrate: 中断信号与无效规格', async () => {
  const inv = await orch.runOrchestration({ steps: [] }, { runStep: async () => 'x' });
  assert.equal(inv.status, 'invalid');
  assert.match(inv.report, /无效/);
  const ac = new AbortController();
  const r = await orch.runOrchestration({ steps: [{ id: 'a', prompt: 'a' }, { id: 'b', prompt: 'b', depends_on: ['a'] }] }, {
    signal: ac.signal,
    runStep: async () => { ac.abort(); return 'ok'; }
  });
  assert.equal(r.status, 'aborted');
});

test('orchestrate 工具：通过 runExtraTool 调用子 Agent，失败文本触发重试', async () => {
  assert.ok(EXTRA_SCHEMAS.some(s => s.name === 'orchestrate'));
  const prompts = [];
  let first = true;
  const out = await runExtraTool('orchestrate', {
    goal: 'ship',
    steps: [
      { id: 'a', prompt: 'step a' },
      { id: 'b', prompt: 'step b', depends_on: ['a'], retries: 1 }
    ]
  }, {
    rootDir: tmpDir(),
    runSubagent: async (task) => {
      prompts.push(task.prompt);
      if (task.description === 'b' && first) { first = false; return '❌ 临时失败'; }
      return '结果-' + task.description;
    }
  });
  assert.match(out, /结果-b/);
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /结果-a/);
});

/* ───────────── pr-fix ───────────── */

test('pr-fix: 解析仓库与规范化 / 分析检查', () => {
  assert.equal(pf.parseRepoFromUrl('https://github.com/acme/widgets.git'), 'acme/widgets');
  assert.equal(pf.parseRepoFromUrl('git@github.com:acme/widgets.git'), 'acme/widgets');
  assert.equal(pf.detectRepo(process.cwd(), 'foo/bar'), 'foo/bar');
  const checks = pf.normalizeChecks({
    check_runs: [
      { name: 'test', status: 'completed', conclusion: 'failure', output: { title: '1 failed', summary: 'AssertionError', text: 'stack' }, details_url: 'http://x' },
      { name: 'lint', status: 'completed', conclusion: 'success' },
      { name: 'build', status: 'in_progress', conclusion: null }
    ]
  }, { statuses: [{ context: 'ci/legacy', state: 'error', description: 'bad' }, { context: 'ci/ok', state: 'success' }] });
  assert.equal(checks.length, 5);
  const a = pf.analyzeChecks(checks);
  assert.equal(a.total, 5);
  assert.equal(a.failed.length, 2);
  assert.equal(a.pending.length, 1);
  assert.equal(a.passed.length, 2);
  assert.equal(a.ok, false);
  const allGreen = pf.analyzeChecks([{ name: 'x', status: 'completed', conclusion: 'success' }]);
  assert.equal(allGreen.allGreen, true);
  assert.equal(pf.analyzeChecks([]).ok, false);
  const prompt = pf.buildFixPrompt({ pr: { number: 7, title: 'Fix it', head: { ref: 'feat/x' } }, failures: a.failed, files: [{ filename: 'src/a.js', status: 'modified', additions: 3, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }], round: 1, maxRounds: 3, repo: 'acme/widgets' });
  assert.match(prompt, /acme\/widgets#7 Fix it/);
  assert.match(prompt, /第 1\/3 轮/);
  assert.match(prompt, /AssertionError/);
  assert.match(prompt, /src\/a\.js/);
  assert.match(prompt, /feat\/x/);
});

function makeLoopHarness(opts = {}) {
  let sha = 'sha1';
  let checksBySha = opts.checksBySha || { sha1: [{ name: 'test', status: 'completed', conclusion: 'success' }] };
  const calls = { gh: [], git: [], agent: 0 };
  const gh = async (method, apiPath) => {
    calls.gh.push(method + ' ' + apiPath);
    if (/\/pulls\/\d+$/.test(apiPath)) return { number: 7, title: 'T', html_url: 'http://pr/7', head: { ref: 'feat/x', sha } };
    if (apiPath.includes('/check-runs')) return { check_runs: checksBySha[sha] || [] };
    if (apiPath.endsWith('/status')) return { statuses: [] };
    if (apiPath.includes('/files')) return [{ filename: 'a.js', patch: '+1' }];
    return {};
  };
  let dirty = !!opts.dirty;
  const git = (args) => {
    calls.git.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: dirty ? ' M a.js\n' : '', stderr: '' };
    if (args[0] === 'commit') { dirty = false; if (opts.onPush) opts.onPush(); return { code: 0, stdout: 'ok', stderr: '' }; }
    if (args[0] === 'push') { sha = 'sha2'; return { code: 0, stdout: '', stderr: '' }; }
    if (args[0] === 'rev-parse') return { code: 0, stdout: 'feat/x\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runAgent = async () => { calls.agent++; if (opts.onAgent) opts.onAgent(); return { ok: true, output: 'fixed' }; };
  return { gh, git, runAgent, calls, sleep: async () => {}, getSha: () => sha };
}

test('pr-fix: 检查已通过直接返回 passed', async () => {
  const h = makeLoopHarness();
  const r = await pf.runPrFixLoop({ pr: 7, repo: 'acme/widgets', gh: h.gh, git: h.git, runAgent: h.runAgent, sleep: h.sleep });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'passed');
  assert.equal(r.rounds, 0);
  assert.equal(h.calls.agent, 0);
  assert.equal(h.calls.git.length, 0);
  assert.match(pf.formatPrFixReport(r), /全部通过/);
});

test('pr-fix: 失败 → Agent 修复 → 提交推送 → 复查通过', async () => {
  const h = makeLoopHarness({
    dirty: true,
    checksBySha: {
      sha1: [{ name: 'test', status: 'completed', conclusion: 'failure', output: { summary: 'boom' } }],
      sha2: [{ name: 'test', status: 'completed', conclusion: 'success' }]
    }
  });
  const r = await pf.runPrFixLoop({ pr: 7, repo: 'acme/widgets', gh: h.gh, git: h.git, runAgent: h.runAgent, sleep: h.sleep });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'passed');
  assert.equal(r.rounds, 1);
  assert.equal(h.calls.agent, 1);
  assert.ok(h.calls.git.includes('add -A'));
  assert.ok(h.calls.git.some(c => c.startsWith('commit -m')));
  assert.ok(h.calls.git.includes('push'));
  assert.equal(r.history.length, 2);
  assert.match(pf.formatPrFixReport(r), /修复 1 轮/);
});

test('pr-fix: dry-run 不调用 Agent 也不提交', async () => {
  const h = makeLoopHarness({ checksBySha: { sha1: [{ name: 'test', status: 'completed', conclusion: 'failure', output: { summary: 'boom' } }] } });
  const r = await pf.runPrFixLoop({ pr: 7, repo: 'acme/widgets', gh: h.gh, git: h.git, runAgent: h.runAgent, sleep: h.sleep, dryRun: true });
  assert.equal(r.status, 'dry-run');
  assert.equal(h.calls.agent, 0);
  assert.equal(h.calls.git.length, 0);
  assert.match(r.prompt, /boom/);
  assert.match(pf.formatPrFixReport(r), /dry-run/);
});

test('pr-fix: 无改动返回 no-changes，达到上限返回 max-rounds，无检查返回 no-checks', async () => {
  const h1 = makeLoopHarness({ dirty: false, checksBySha: { sha1: [{ name: 'test', status: 'completed', conclusion: 'failure' }] } });
  const r1 = await pf.runPrFixLoop({ pr: 7, repo: 'a/b', gh: h1.gh, git: h1.git, runAgent: h1.runAgent, sleep: h1.sleep });
  assert.equal(r1.status, 'no-changes');

  const h2 = makeLoopHarness({ dirty: true, checksBySha: { sha1: [{ name: 'test', status: 'completed', conclusion: 'failure' }], sha2: [{ name: 'test', status: 'completed', conclusion: 'failure' }] } });
  const r2 = await pf.runPrFixLoop({ pr: 7, repo: 'a/b', gh: h2.gh, git: h2.git, runAgent: h2.runAgent, sleep: h2.sleep, maxRounds: 1 });
  assert.equal(r2.status, 'max-rounds');
  assert.equal(h2.calls.agent, 1);

  const h3 = makeLoopHarness({ checksBySha: { sha1: [] } });
  const r3 = await pf.runPrFixLoop({ pr: 7, repo: 'a/b', gh: h3.gh, git: h3.git, runAgent: h3.runAgent, sleep: h3.sleep });
  assert.equal(r3.status, 'no-checks');

  const r4 = await pf.runPrFixLoop({ pr: 7, repo: '', cwd: tmpDir(), gh: h3.gh, git: h3.git, runAgent: h3.runAgent, sleep: h3.sleep });
  assert.equal(r4.ok, false);
});

test('pr-fix: 未指定 PR 编号时按当前分支查找 open PR', async () => {
  const calls = [];
  const gh = async (method, apiPath) => {
    calls.push(apiPath);
    if (apiPath.startsWith('/repos/a/b/pulls?head=')) return [{ number: 9, title: 'By branch', html_url: '', head: { ref: 'feat/x', sha: 's1' } }];
    if (/\/pulls\/9$/.test(apiPath)) return { number: 9, title: 'By branch', html_url: '', head: { ref: 'feat/x', sha: 's1' } };
    if (apiPath.includes('/check-runs')) return { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] };
    if (apiPath.endsWith('/status')) return { statuses: [] };
    return {};
  };
  const git = () => ({ code: 0, stdout: 'feat/x\n', stderr: '' });
  const r = await pf.runPrFixLoop({ repo: 'a/b', gh, git, runAgent: async () => ({ ok: true, output: '' }), sleep: async () => {} });
  assert.equal(r.status, 'passed');
  assert.equal(r.pr.number, 9);
  assert.ok(calls.some(c => c.includes('head=a%3Afeat%2Fx')));
});

/* ───────────── visual-regression ───────────── */

function makePng(w, h, fill, changes) {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = 255; }
  for (const c of changes || []) {
    const o = (c.y * w + c.x) * 4;
    data[o] = c.rgb[0]; data[o + 1] = c.rgb[1]; data[o + 2] = c.rgb[2];
  }
  return vr.encodePNG(w, h, data);
}

test('visual: PNG 编解码往返一致', () => {
  const png = makePng(8, 6, [10, 20, 30], [{ x: 3, y: 2, rgb: [200, 100, 50] }]);
  const d = vr.decodePNG(png);
  assert.equal(d.width, 8);
  assert.equal(d.height, 6);
  const o = (2 * 8 + 3) * 4;
  assert.deepEqual([d.data[o], d.data[o + 1], d.data[o + 2], d.data[o + 3]], [200, 100, 50, 255]);
  const again = vr.encodePNG(d.width, d.height, d.data);
  assert.ok(again.equals(png));
  assert.throws(() => vr.decodePNG(Buffer.from('not a png')), /PNG/);
});

test('visual: 像素对比给出比例、bbox 与 diff 图', () => {
  const base = makePng(10, 10, [0, 0, 0]);
  const same = vr.diffImages(base, makePng(10, 10, [0, 0, 0]));
  assert.equal(same.ok, true);
  assert.equal(same.changed, false);
  assert.equal(same.diffPixels, 0);
  assert.equal(same.bbox, null);
  const cur = makePng(10, 10, [0, 0, 0], [{ x: 2, y: 3, rgb: [255, 255, 255] }, { x: 4, y: 5, rgb: [255, 0, 0] }]);
  const diff = vr.diffImages(base, cur);
  assert.equal(diff.changed, true);
  assert.equal(diff.diffPixels, 2);
  assert.ok(Math.abs(diff.ratio - 0.02) < 1e-9);
  assert.deepEqual(diff.bbox, { x: 2, y: 3, width: 3, height: 3 });
  assert.ok(diff.diffPng.length > 8);
  // 高于阈值时不算变化
  const loose = vr.diffImages(base, cur, { threshold: 0.5 });
  assert.equal(loose.changed, false);
  // 色差低于 pixelThreshold 忽略
  const subtle = vr.diffImages(base, makePng(10, 10, [0, 0, 0], [{ x: 1, y: 1, rgb: [5, 5, 5] }]));
  assert.equal(subtle.diffPixels, 0);
  // 尺寸不同
  const size = vr.diffImages(base, makePng(5, 5, [0, 0, 0]));
  assert.equal(size.ok, false);
  assert.match(size.error, /尺寸/);
});

test('visual: 基线创建 → 一致 → 变化 → update → approve', () => {
  const dir = tmpDir();
  const a = makePng(10, 10, [30, 30, 30]);
  const b = makePng(10, 10, [30, 30, 30], [{ x: 1, y: 1, rgb: [255, 255, 255] }]);
  const r1 = vr.checkVisual({ rootDir: dir, name: 'home', png: a });
  assert.equal(r1.status, 'baseline-created');
  assert.ok(fs.existsSync(r1.baseline));
  const r2 = vr.checkVisual({ rootDir: dir, name: 'home', png: a });
  assert.equal(r2.status, 'unchanged');
  assert.equal(r2.changed, false);
  const r3 = vr.checkVisual({ rootDir: dir, name: 'home', png: b });
  assert.equal(r3.status, 'changed');
  assert.equal(r3.changed, true);
  assert.ok(fs.existsSync(r3.diffPath));
  assert.ok(fs.existsSync(r3.latest));
  assert.match(vr.formatVisualResult(r3), /视觉回归/);
  // approve：用最近截图作为新基线
  const ap = vr.approveVisual(dir, 'home');
  assert.equal(ap.ok, true);
  const r4 = vr.checkVisual({ rootDir: dir, name: 'home', png: b });
  assert.equal(r4.status, 'unchanged');
  // update 直接更新
  const r5 = vr.checkVisual({ rootDir: dir, name: 'home', png: a, update: true });
  assert.equal(r5.status, 'updated');
  const list = vr.listVisuals(dir);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'home');
  assert.equal(list[0].width, 10);
  // 尺寸不一致
  const r6 = vr.checkVisual({ rootDir: dir, name: 'home', png: makePng(4, 4, [0, 0, 0]) });
  assert.equal(r6.ok, false);
  assert.equal(r6.status, 'size-mismatch');
  // 名称清洗
  assert.equal(vr.safeName('../evil name!'), 'evil-name');
  assert.equal(vr.approveVisual(dir, 'missing').ok, false);
});

test('visual 工具：visual_approve 通过 runExtraTool 可用', async () => {
  assert.ok(EXTRA_SCHEMAS.some(s => s.name === 'visual_check'));
  assert.ok(EXTRA_SCHEMAS.some(s => s.name === 'visual_approve'));
  const dir = tmpDir();
  const r = await runExtraTool('visual_approve', { name: 'nope' }, { rootDir: dir });
  assert.match(r, /❌/);
  vr.checkVisual({ rootDir: dir, name: 'demo', png: makePng(4, 4, [1, 2, 3]) });
  vr.checkVisual({ rootDir: dir, name: 'demo', png: makePng(4, 4, [1, 2, 3], [{ x: 0, y: 0, rgb: [255, 0, 0] }]) });
  const ok = await runExtraTool('visual_approve', { name: 'demo' }, { rootDir: dir });
  assert.match(ok, /已批准视觉基线/);
});

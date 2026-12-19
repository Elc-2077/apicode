/**
 * 自动 PR 修复闭环（apicode pr-fix）：
 *   读取 PR 的 CI 检查（check-runs + commit statuses）→ 汇总失败原因 → 让 Agent 在 PR 分支上修复
 *   → 提交并推送 → 等待新一轮检查 → 仍失败则继续，直到全部通过或达到最大轮数。
 *
 * 依赖全部可注入（gh / runAgent / git / sleep），便于测试与在 GitHub Action 中使用。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);

function parseRepoFromUrl(url) {
  const s = String(url || '').trim();
  let m = /github\.com[:/]+([^/]+)\/([^/.]+?)(?:\.git)?\/?$/i.exec(s);
  if (m) return m[1] + '/' + m[2];
  return '';
}

function detectRepo(cwd, explicit) {
  if (explicit) return String(explicit);
  if (process.env.APICODE_MARKETPLACE_REPO) return process.env.APICODE_MARKETPLACE_REPO;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  try {
    const out = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: cwd || process.cwd(), encoding: 'utf8', windowsHide: true }).trim();
    const r = parseRepoFromUrl(out);
    if (r) return r;
  } catch (e) { /* ignore */ }
  return '';
}

function resolveToken(opts = {}) {
  if (opts.token) return String(opts.token);
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try { return fs.readFileSync(path.join(require('os').homedir(), '.api-usage-tracker', 'github-token'), 'utf8').trim(); } catch (e) { return ''; }
}

function makeGh(opts = {}) {
  const token = opts.token !== undefined ? opts.token : resolveToken(opts);
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  return async function gh(method, apiPath, body) {
    if (typeof fetchImpl !== 'function') throw new Error('当前 Node 不支持 fetch');
    const headers = { 'User-Agent': 'apicode-pr-fix', Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl('https://api.github.com' + apiPath, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs || 30000)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
    if (!res.ok) {
      const msg = (data && data.message) || ('HTTP ' + res.status);
      const err = new Error(`${method} ${apiPath} → ${res.status} ${msg}`);
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  };
}

/** 规范化 check-runs 与 commit statuses 为统一列表 */
function normalizeChecks(checkRuns, combinedStatus) {
  const out = [];
  const runs = Array.isArray(checkRuns) ? checkRuns : ((checkRuns && checkRuns.check_runs) || []);
  for (const r of runs) {
    if (!r) continue;
    const o = r.output || {};
    out.push({
      name: r.name || 'check',
      source: 'check_run',
      status: r.status === 'completed' ? 'completed' : 'pending',
      conclusion: r.conclusion || null,
      url: r.details_url || r.html_url || '',
      title: o.title || '',
      summary: o.summary || '',
      text: o.text || ''
    });
  }
  const statuses = (combinedStatus && Array.isArray(combinedStatus.statuses)) ? combinedStatus.statuses : [];
  for (const s of statuses) {
    if (!s) continue;
    const st = String(s.state || '').toLowerCase();
    const conclusion = st === 'success' ? 'success' : (st === 'failure' || st === 'error') ? 'failure' : null;
    out.push({
      name: s.context || 'status',
      source: 'status',
      status: conclusion ? 'completed' : 'pending',
      conclusion,
      url: s.target_url || '',
      title: s.description || '',
      summary: '', text: ''
    });
  }
  return out;
}

function analyzeChecks(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const failed = list.filter(c => c.status === 'completed' && FAILED_CONCLUSIONS.has(String(c.conclusion || '').toLowerCase()));
  const pending = list.filter(c => c.status !== 'completed');
  const passed = list.filter(c => c.status === 'completed' && !FAILED_CONCLUSIONS.has(String(c.conclusion || '').toLowerCase()) && c.conclusion === 'success');
  const neutral = list.filter(c => c.status === 'completed' && !failed.includes(c) && !passed.includes(c));
  return { total: list.length, failed, pending, passed, neutral, ok: list.length > 0 && failed.length === 0 && pending.length === 0, allGreen: list.length > 0 && failed.length === 0 && pending.length === 0 };
}

/** 把失败检查整理成文本（限制长度） */
function summarizeFailures(failures, maxChars = 12000) {
  const parts = [];
  let budget = maxChars;
  for (const f of failures || []) {
    const block = [
      `## 检查失败：${f.name}（${f.conclusion || 'failed'}）`,
      f.title ? '标题：' + f.title : '',
      f.url ? '详情：' + f.url : '',
      f.summary ? '摘要：\n' + f.summary : '',
      f.text ? '输出：\n' + f.text : ''
    ].filter(Boolean).join('\n');
    const t = block.length > budget ? block.slice(0, Math.max(0, budget)) + '\n…（截断）' : block;
    budget -= Math.min(block.length, budget);
    if (budget <= 0) { parts.push('（其余失败检查已省略）'); break; }
    parts.push(t);
  }
  return parts.join('\n\n') || '（没有可用的失败日志，请根据检查名称判断）';
}

function summarizeFiles(files, maxChars = 6000) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return '';
  let budget = maxChars;
  const parts = [];
  for (const f of list) {
    const head = `- ${f.filename}（${f.status || 'modified'}，+${f.additions || 0}/-${f.deletions || 0}）`;
    const patch = f.patch ? String(f.patch).slice(0, Math.max(0, budget - head.length)) : '';
    budget -= head.length + patch.length;
    parts.push(patch ? head + '\n```diff\n' + patch + '\n```' : head);
    if (budget <= 0) { parts.push('（其余文件已省略）'); break; }
  }
  return parts.join('\n');
}

const BOT_LOGIN_RE = /(\[bot\]$|^github-actions|^dependabot|^apicode)/i;

/** 规范化 PR 评审意见：reviews（评审正文）/ review_comments（行内评论）/ issue comments（普通评论），过滤机器人与空内容 */
function normalizeReviewComments(issueComments, reviewComments, reviews) {
  const out = [];
  const push = (kind, c, extra) => {
    if (!c) return;
    const author = (c.user && c.user.login) || c.author || '';
    if (!author || BOT_LOGIN_RE.test(author)) return;
    const body = String(c.body || '').trim();
    if (!body) return;
    out.push(Object.assign({
      id: c.id != null ? String(c.id) : '',
      kind, author, body,
      url: c.html_url || '',
      createdAt: c.created_at || '',
      state: c.state || ''
    }, extra || {}));
  };
  for (const r of Array.isArray(reviews) ? reviews : []) push('review', r);
  for (const c of Array.isArray(reviewComments) ? reviewComments : []) {
    push('review_comment', c, {
      path: c.path || '',
      line: c.line != null ? c.line : (c.original_line != null ? c.original_line : null),
      inReplyTo: c.in_reply_to_id != null ? String(c.in_reply_to_id) : ''
    });
  }
  for (const c of Array.isArray(issueComments) ? issueComments : []) push('issue_comment', c);
  const seen = new Set();
  return out.filter(c => {
    const k = c.kind + ':' + c.id + ':' + c.body.slice(0, 60);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 把评审意见整理成文本（限制长度） */
function summarizeReviewComments(comments, maxChars = 8000) {
  const list = Array.isArray(comments) ? comments : [];
  if (!list.length) return '';
  const parts = [];
  let budget = maxChars;
  for (const c of list) {
    const where = c.kind === 'review_comment'
      ? `行内评论 ${c.path || ''}${c.line != null ? ':' + c.line : ''}`
      : c.kind === 'review' ? `评审（${c.state || 'review'}）` : '评论';
    const head = `- [${c.author}] ${where}：`;
    const block = head + '\n' + String(c.body || '').trim();
    if (block.length > budget) { parts.push(block.slice(0, Math.max(0, budget)) + '\n…（截断）'); budget = 0; break; }
    budget -= block.length;
    parts.push(block);
  }
  return parts.join('\n\n');
}

/** 逐条回复评审意见：行内评论用 replies 接口，其余合并为一条 PR 评论 */
async function replyToReviewComments(gh, repo, prNumber, comments, opts = {}) {
  let replied = 0;
  const errors = [];
  const body = opts.body || '已处理该评审意见，请复查。';
  const others = [];
  for (const c of Array.isArray(comments) ? comments : []) {
    if (c.kind === 'review_comment' && c.id) {
      try { await gh('POST', `/repos/${repo}/pulls/${prNumber}/comments/${c.id}/replies`, { body }); replied++; }
      catch (e) { errors.push(String(e && e.message || e)); }
    } else others.push(c);
  }
  if (others.length) {
    try {
      await gh('POST', `/repos/${repo}/issues/${prNumber}/comments`, { body: body + `（回应 ${others.length} 条评论）` });
      replied++;
    } catch (e) { errors.push(String(e && e.message || e)); }
  }
  return { replied, errors };
}

/** 生成给 Agent 的修复指令 */
function buildFixPrompt({ pr, failures, files, reviewComments, round, maxRounds, repo }) {
  const prLabel = pr ? `${repo ? repo + '#' : '#'}${pr.number || ''}${pr.title ? ' ' + pr.title : ''}` : 'PR';
  const hasChecks = Array.isArray(failures) && failures.length > 0;
  const hasReviews = Array.isArray(reviewComments) && reviewComments.length > 0;
  const what = hasChecks && hasReviews ? '失败检查与评审意见' : hasReviews && !hasChecks ? '评审意见' : '失败检查';
  const lines = [
    `你在自动修复 PR ${prLabel} 的${what}（第 ${round}/${maxRounds} 轮）。`,
    `当前分支：${pr && pr.head && pr.head.ref ? pr.head.ref : '（当前分支）'}；请直接在当前工作目录修改代码。`,
    '要求：',
    '1. 根据下面的失败检查输出 / 评审意见定位根因并修复；只做与修复相关的最小改动，不要重写无关代码。',
    '2. 修改后运行相关测试 / 构建确认通过（能运行的话务必运行）。',
    '3. 完成后简要总结改了什么、为什么能修复问题。'
  ];
  if (hasChecks) {
    lines.push('', '## 失败的检查', summarizeFailures(failures));
  }
  if (hasReviews) {
    lines.push('', '## PR 评审意见（请逐条处理并在总结中说明如何回应）', summarizeReviewComments(reviewComments));
  }
  if (files && files.length) lines.push('\n## 本 PR 改动过的文件\n' + summarizeFiles(files));
  return lines.filter(Boolean).join('\n');
}

/** 默认 runAgent：调用 apicode 非交互模式（自动批准工具） */
async function defaultRunAgent(prompt, opts = {}) {
  const pm = require('./print-mode');
  const out = [];
  const stdout = { write: (s) => { out.push(String(s)); } };
  const r = await pm.runPrint({
    promptParts: [prompt],
    auto: true,
    outputFormat: 'text',
    cwd: opts.cwd,
    noSignals: true,
    stdout,
    stderr: { write: () => {} }
  });
  const text = out.join('');
  return { ok: !r || r.code === 0 || r.code === undefined, output: text, code: r && r.code };
}

function defaultGit(args, cwd) {
  try {
    const stdout = execFileSync('git', args, { cwd: cwd || process.cwd(), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout: String(stdout || ''), stderr: '' };
  } catch (e) {
    return { code: e.status == null ? 1 : e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || e.message || '') };
  }
}

const defaultSleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * 运行自动修复闭环。
 * @param {{
 *   pr?: number|object, repo?: string, token?: string, cwd?: string, branch?: string,
 *   maxRounds?: number, waitSeconds?: number, pollMs?: number, dryRun?: boolean,
 *   fetchImpl?: Function, gh?: Function, runAgent?: Function, git?: Function, sleep?: Function, log?: Function,
 *   skipPush?: boolean, commitMessage?: string
 * }} opts
 */
async function runPrFixLoop(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const git = typeof opts.git === 'function' ? opts.git : (args) => defaultGit(args, cwd);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  const runAgent = typeof opts.runAgent === 'function' ? opts.runAgent : defaultRunAgent;
  const repo = detectRepo(cwd, opts.repo);
  if (!repo) return { ok: false, status: 'error', error: '无法确定 GitHub 仓库：请传 --repo owner/name 或在 git 仓库中运行', rounds: 0 };
  const gh = typeof opts.gh === 'function' ? opts.gh : makeGh(opts);
  const maxRounds = Number(opts.maxRounds) > 0 ? Math.floor(Number(opts.maxRounds)) : 3;
  const waitMs = opts.waitSeconds != null ? Math.max(0, Number(opts.waitSeconds)) * 1000 : 300000;
  const pollMs = Number(opts.pollMs) > 0 ? Number(opts.pollMs) : 5000;

  const getPr = async (prRef) => {
    if (prRef && typeof prRef === 'object') return prRef;
    if (prRef != null && String(prRef) !== '') {
      const n = Number(String(prRef).replace(/^#/, ''));
      if (!Number.isFinite(n)) throw new Error('PR 编号无效：' + prRef);
      return await gh('GET', `/repos/${repo}/pulls/${n}`);
    }
    // 未指定编号：用当前分支查 open PR
    let branch = opts.branch;
    if (!branch) branch = String(git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim();
    if (!branch || branch === 'HEAD') throw new Error('当前不在分支上，请指定 PR 编号');
    const owner = repo.split('/')[0];
    const list = await gh('GET', `/repos/${repo}/pulls?head=${encodeURIComponent(owner + ':' + branch)}&state=open&per_page=10`);
    if (!Array.isArray(list) || !list.length) throw new Error(`分支 ${branch} 没有打开的 PR`);
    return list[0];
  };

  const fetchChecks = async (sha) => {
    let runs = null, combined = null;
    try { runs = await gh('GET', `/repos/${repo}/commits/${sha}/check-runs?per_page=100`); } catch (e) { runs = null; }
    try { combined = await gh('GET', `/repos/${repo}/commits/${sha}/status`); } catch (e) { combined = null; }
    return normalizeChecks(runs, combined);
  };

  const waitForChecks = async (sha) => {
    const start = Date.now();
    let checks = await fetchChecks(sha);
    for (;;) {
      const a = analyzeChecks(checks);
      if (!a.pending.length) return { checks, analysis: a, timedOut: false };
      if (Date.now() - start >= waitMs) return { checks, analysis: a, timedOut: true };
      await sleep(Math.min(pollMs, Math.max(0, waitMs - (Date.now() - start))));
      checks = await fetchChecks(sha);
    }
  };

  let pr;
  try { pr = await getPr(opts.pr); } catch (e) {
    return { ok: false, status: 'error', error: String(e && e.message || e), rounds: 0, repo };
  }
  const prInfo = { number: pr.number, title: pr.title || '', url: pr.html_url || '', branch: (pr.head && pr.head.ref) || '', sha: (pr.head && pr.head.sha) || '' };
  const handleReviews = opts.handleReviews !== false;
  const addressed = new Set((Array.isArray(opts.addressedCommentIds) ? opts.addressedCommentIds : []).map(String));
  const fetchReviews = async () => {
    if (!handleReviews) return [];
    const get = async (p) => { try { const r = await gh('GET', p); return Array.isArray(r) ? r : []; } catch (e) { return []; } };
    const [reviews, reviewComments, issueComments] = await Promise.all([
      get(`/repos/${repo}/pulls/${pr.number}/reviews?per_page=100`),
      get(`/repos/${repo}/pulls/${pr.number}/comments?per_page=100`),
      get(`/repos/${repo}/issues/${pr.number}/comments?per_page=100`)
    ]);
    return normalizeReviewComments(issueComments, reviewComments, reviews).filter(c => !addressed.has(String(c.id)));
  };
  let totalReplied = 0;
  const history = [];

  for (let round = 1; round <= maxRounds; round++) {
    let sha = (pr.head && pr.head.sha) || prInfo.sha;
    const waited = await waitForChecks(sha);
    let { checks, analysis } = waited;
    const pendingReviews = await fetchReviews();
    history.push({ round, sha, total: analysis.total, failed: analysis.failed.map(f => f.name), pending: analysis.pending.map(f => f.name), reviews: pendingReviews.length });
    if (analysis.total === 0 && !pendingReviews.length) {
      return { ok: false, status: 'no-checks', error: 'PR 没有任何 CI 检查（或缺少读取 checks 的权限）', pr: prInfo, checks, rounds: round - 1, history, repo, reviewComments: [] };
    }
    if (analysis.allGreen && !pendingReviews.length) {
      return { ok: true, status: 'passed', pr: prInfo, checks, rounds: round - 1, history, repo, reviewComments: [], replied: totalReplied };
    }
    if (!analysis.failed.length && !pendingReviews.length) {
      return { ok: false, status: waited.timedOut ? 'timeout' : 'pending', error: waited.timedOut ? '等待检查超时，仍有检查未完成' : '仍有检查未完成', pr: prInfo, checks, rounds: round - 1, history, repo, reviewComments: [] };
    }

    const failedChecks = analysis.failed;
    let files = [];
    try { files = await gh('GET', `/repos/${repo}/pulls/${pr.number}/files?per_page=100`); } catch (e) { files = []; }
    const prompt = buildFixPrompt({ pr, failures: failedChecks, reviewComments: pendingReviews, files, round, maxRounds, repo });
    if (opts.dryRun) {
      return { ok: false, status: 'dry-run', pr: prInfo, checks, failures: failedChecks.map(f => f.name), reviewComments: pendingReviews, prompt, rounds: 0, history, repo };
    }
    const parts = [];
    if (failedChecks.length) parts.push(`${failedChecks.length} 个检查失败（${failedChecks.map(f => f.name).join(', ')}）`);
    if (pendingReviews.length) parts.push(`${pendingReviews.length} 条评审意见（${Array.from(new Set(pendingReviews.map(c => c.author))).join(', ')}）`);
    log(`第 ${round}/${maxRounds} 轮：${parts.join('、')}，交给 Agent 修复 …`);
    let agentRes;
    try { agentRes = await runAgent(prompt, { cwd, round, pr: prInfo }); } catch (e) {
      return { ok: false, status: 'agent-error', error: String(e && e.message || e), pr: prInfo, checks, rounds: round, history, repo, reviewComments: pendingReviews };
    }
    if (agentRes && agentRes.ok === false) {
      return { ok: false, status: 'agent-error', error: String(agentRes.error || 'Agent 修复失败'), output: String(agentRes.output || ''), pr: prInfo, checks, rounds: round, history, repo, reviewComments: pendingReviews };
    }
    const output = typeof agentRes === 'string' ? agentRes : String((agentRes && agentRes.output) || '');

    if (!opts.skipPush) {
      const st = git(['status', '--porcelain']);
      if (st.code === 0 && String(st.stdout || '').trim()) {
        git(['add', '-A']);
        const msg = opts.commitMessage || (failedChecks.length ? `fix: address failing checks (round ${round})` : `fix: address review comments (round ${round})`);
        const cm = git(['commit', '-m', msg]);
        if (cm.code !== 0) {
          return { ok: false, status: 'git-error', error: 'git commit 失败：' + String(cm.stderr || cm.stdout || '').trim(), pr: prInfo, checks, rounds: round, history, repo, reviewComments: pendingReviews };
        }
        const ps = git(['push']);
        if (ps.code !== 0) {
          return { ok: false, status: 'git-error', error: 'git push 失败：' + String(ps.stderr || ps.stdout || '').trim(), pr: prInfo, checks, rounds: round, history, repo, reviewComments: pendingReviews };
        }
        // 刷新 PR head sha
        try { pr = await gh('GET', `/repos/${repo}/pulls/${pr.number}`); } catch (e) { /* 保持旧对象 */ }
        // 已处理的评审意见记入 addressed；可选逐条回复
        for (const c of pendingReviews) if (c.id) addressed.add(String(c.id));
        if (opts.reply && pendingReviews.length) {
          const rr = await replyToReviewComments(gh, repo, pr.number, pendingReviews, { body: opts.replyBody || '已处理该评审意见，请复查。' });
          totalReplied += rr.replied;
          if (rr.errors.length) log('回复评审意见时有部分失败：' + rr.errors.join('；'));
        }
      } else {
        // 没有改动：如果检查仍失败或评审意见未处理，下一轮会再次读取同一 sha；提前结束避免空转
        const again = await waitForChecks(sha);
        if (again.analysis.failed.length || pendingReviews.length) {
          return { ok: false, status: 'no-changes', error: pendingReviews.length && !again.analysis.failed.length ? 'Agent 没有产生任何改动，评审意见仍未处理' : 'Agent 没有产生任何改动，失败检查仍未修复', output, pr: prInfo, checks: again.checks, rounds: round, history, repo, reviewComments: pendingReviews };
        }
      }
    } else {
      for (const c of pendingReviews) if (c.id) addressed.add(String(c.id));
    }
    prInfo.sha = (pr.head && pr.head.sha) || prInfo.sha;
    if (round === maxRounds) {
      const last = await waitForChecks((pr.head && pr.head.sha) || sha);
      const remaining = await fetchReviews();
      history.push({ round: round + 1, sha: prInfo.sha, total: last.analysis.total, failed: last.analysis.failed.map(f => f.name), pending: last.analysis.pending.map(f => f.name), reviews: remaining.length });
      if (last.analysis.allGreen && !remaining.length) return { ok: true, status: 'passed', pr: prInfo, checks: last.checks, rounds: round, history, repo, reviewComments: [], replied: totalReplied };
      const bits = [];
      if (last.analysis.failed.length) bits.push(`${last.analysis.failed.length} 个检查失败`);
      if (remaining.length) bits.push(`${remaining.length} 条评审意见未处理`);
      return { ok: false, status: 'max-rounds', error: `已达到最大修复轮数（${maxRounds}），仍有 ${bits.join('、') || '未通过项'}`, output, pr: prInfo, checks: last.checks, failures: last.analysis.failed.map(f => f.name), reviewComments: remaining, rounds: round, history, repo, replied: totalReplied };
    }
  }
  return { ok: false, status: 'max-rounds', pr: prInfo, rounds: maxRounds, history, repo };
}

function formatPrFixReport(res) {
  const lines = [];
  const pr = res.pr;
  const label = pr ? `${res.repo || ''}#${pr.number || ''}${pr.title ? ' ' + pr.title : ''}` : '';
  if (res.ok) lines.push(`✅ PR ${label} 的检查已全部通过（修复 ${res.rounds} 轮${res.replied ? '，回复评审 ' + res.replied + ' 条' : ''}）`);
  else if (res.status === 'dry-run') {
    const revs = (res.reviewComments || []).length;
    lines.push(`🔍 PR ${label} 有 ${res.failures.length} 个失败检查${revs ? '、' + revs + ' 条评审意见' : ''}（dry-run，未修改）${res.failures.length ? '：' + res.failures.join(', ') : ''}`);
    for (const c of res.reviewComments || []) lines.push(`  · [${c.author}] ${c.kind === 'review_comment' ? (c.path || '') + (c.line != null ? ':' + c.line : '') : c.kind === 'review' ? '评审 ' + (c.state || '') : '评论'}：${String(c.body || '').split('\n')[0].slice(0, 120)}`);
  } else lines.push(`❌ PR ${label} 自动修复未完成：${res.status}${res.error ? ' — ' + res.error : ''}`);
  for (const h of res.history || []) {
    lines.push(`  第 ${h.round} 轮 · sha ${String(h.sha || '').slice(0, 7)} · 失败 [${(h.failed || []).join(', ') || '无'}]${h.pending && h.pending.length ? ' · 进行中 [' + h.pending.join(', ') + ']' : ''}${h.reviews ? ' · 评审 ' + h.reviews + ' 条' : ''}`);
  }
  if (res.status === 'dry-run' && res.prompt) {
    lines.push('');
    lines.push('--- 将发送给 Agent 的修复指令 ---');
    lines.push(res.prompt);
  }
  return lines.join('\n');
}

module.exports = {
  parseRepoFromUrl, detectRepo, resolveToken, makeGh, normalizeChecks, analyzeChecks,
  normalizeReviewComments, summarizeReviewComments, replyToReviewComments,
  summarizeFailures, summarizeFiles, buildFixPrompt, runPrFixLoop, formatPrFixReport, defaultRunAgent, FAILED_CONCLUSIONS
};

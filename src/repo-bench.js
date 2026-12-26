// Source repair benchmark. Hidden reference ASTs never enter the model request.
// Candidate code is parsed, never evaluated. Replay validates the harness, not a model.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const acorn = require('acorn');
const Agent = require('./agent');

const mutations = [
  ['retry', 'Number(s) * 1000', 'Number(s) * 100', 'Retry-After 秒数需转为毫秒'],
  ['retry', 'status === 429', 'status === 428', '限流 429 应重试，428 不重试'],
  ['retry', 'status >= 500', 'status > 500', 'HTTP 500 也需重试'],
  ['retry', 'Math.min(max, fromHeader)', 'Math.max(max, fromHeader)', '服务器退避不能超过最大等待时间'],
  ['retry', 't - Date.now()', 'Date.now() - t', '修正 HTTP 日期距现在的等待时长'],
  ['json-schema', 'value < schema.minimum', 'value <= schema.minimum', 'minimum 应包含边界'],
  ['json-schema', 'value > schema.maximum', 'value >= schema.maximum', 'maximum 应包含边界'],
  ['json-schema', 'types.some', 'types.every', '联合类型满足任一即可'],
  ['edit-match', 'rawStart < 1', 'rawStart < 0', '禁止行号 0'],
  ['edit-match', 'start > lines.length', 'start >= lines.length', '允许替换最后一行'],
  ['term-width', 'w += charWidth', 'w -= charWidth', '修正终端显示宽度累计'],
  ['term-width', 'dispWidth(s) <= cols', 'dispWidth(s) < cols', '刚好能显示时不要裁剪'],
  ['term-width', 'cols - ellW', 'cols + ellW', '预留省略号宽度'],
  ['term-width', 'cp >= 0x2E80', 'cp >= 0xFF80', '恢复从 U+2E80 开始的宽字符范围'],
  ['term-width', '0x0300', '0x0310', '组合符号的起始码位为 U+0300'],
  ['file-drop', 's.slice(1)', 's.slice(2)', 'file URI 的 Windows 盘符不能丢失'],
  ['file-drop', 'decodeURIComponent(s)', 'encodeURIComponent(s)', '拖入文件时解码 URI 空格'],
  ['file-drop', 't.slice(1, -1)', 't.slice(1, -2)', '引号内文件名应保留末字符'],
  ['file-drop', 't.length >= 2', 't.length >= 3', '空引号应返回空字符串'],
  ['edit-match', 'trailing ? eol', '!trailing ? eol', '替换行时保留原有文件末尾换行']
];
function source(name) {
  return fs.readFileSync(path.join(__dirname, name + '.js'), 'utf8').replace(/\r\n/g, '\n');
}
function repair([name, good, bad, goal]) {
  const text = source(name);
  if (text.split(good).length !== 2) throw new Error('基准源文件已变化: ' + good);
  return { file: name + '.js', before: text.replace(good, bad), after: text, goal };
}
function tasks() {
  const out = [];
  const add = (kind, files) => out.push({ id: out.length + 1, kind, files });
  mutations.forEach((m, i) => add(i < 10 ? 'bug' : i < 15 ? 'terminal' : 'windows', [repair(m)]));
  const exportCases = [
    ['term-width','dispWidth'], ['term-width','clipW'], ['json-schema','typeOf'],
    ['json-schema','isValid'], ['file-drop','quotePath'], ['file-drop','fileUriToPath'],
    ['retry','parseRetryAfter'], ['retry','isRetryableError'], ['edit-match','countMatches'], ['edit-match','detectEol']
  ];
  for (const [mod, fn] of exportCases) {
    const src = source(mod);
    const index = src.lastIndexOf('module.exports');
    const before = src.slice(0, index) + src.slice(index).replace(new RegExp('\\b' + fn + '\\b,?'), '');
    if (before === src) throw new Error(fn);
    add('export', [{ file: mod + '.js', before, after: src, goal: '恢复公共导出 ' + fn + '，按原顺序放在 ' +
      src.slice(index).split(fn)[0].trim().split(/[\s,]+/).filter(Boolean).pop() + ' 之后' }]);
  }
  for (const [mod, fn] of exportCases) {
    const entry = 'const { ' + fn + " } = require('./" + mod + "');\nmodule.exports = " + fn + ";\n";
    add('rename', [[mod + '.js', source(mod)], ['entry.js', entry]].map(([file, before]) => ({
      file, before, after: before.replace(new RegExp('\\b' + fn + '\\b', 'g'), fn + 'V2'),
      goal: '重命名所有标识符 ' + fn + ' 为 ' + fn + 'V2，包括定义、导出和引用'
    })));
  }
  for (let i = 0; i < 5; i++) {
    add('multi', [mutations[i], mutations[10+i], mutations[15+i]].map(repair));
    add('recovery', [repair(mutations[i+5]), repair(mutations[i+10])]);
  }
  return out;
}
function ast(text) {
  const tree = acorn.parse(text, { ecmaVersion: 'latest' });
  return JSON.stringify(tree, (key, value) => ['start','end','raw'].includes(key) ? undefined : value);
}

function replay(files, recovery) {
  const calls = [];
  for (const { file, before, after } of files) {
    calls.push(['read_file', { path: file }]);
    if (recovery && calls.length === 1) calls.push(['edit_file', { path: file, old_string: 'missing_previous_version', new_string: 'x' }]);
    calls.push(['edit_file', { path: file, old_string: before, new_string: after }]);
  }
  return { chat: { completions: { async *create() {
    const next = calls.shift();
    const delta = next ? { tool_calls: [{ index: 0, id: 'tool_' + calls.length,
      function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { content: '完成' };
    yield { choices: [{ delta, finish_reason: next ? 'tool_calls' : 'stop' }] };
  } } } };
}

async function runRepoBench({ config, live = false, limit = 50, signal } = {}) {
  if (live && (!config?.model || !config?.apiKey)) throw new Error('请先选择 API 和模型');
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('--limit 须为 1 到 50');
  const results = [];
  for (const { id, kind, files } of tasks().slice(0, limit)) {
    if (signal?.aborted) throw new Error('评测中断');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apicode-repo-'));
    const started = Date.now();
    const approved = new Set(files.map(f => path.join(dir, f.file)));
    let toolCalls = 0, failures = 0;
    try {
      for (const f of files) fs.writeFileSync(path.join(dir, f.file), f.before);
      const agent = new Agent({
        ...(live ? config : { model: 'offline-replay', type: 'openai', apiKey: 'offline' }),
        rootDir: dir, allowedTools: ['read_file', 'edit_file'], mode: 'default', permissions: {},
        allowOutside: false, allowOutsideProject: false, hooksEnabled: false, memory: null, skills: [],
        agentsMd: null, maxSteps: 16, affectedTests: false, frontendCheck: false, autoImpact: false,
        autoLint: false, lsp: null, retry: { retries: 0 }, customTools: [], maxParallelTools: 1
      });
      if (!live) agent.client = replay(files, kind === 'recovery');
      const verify = f => {
        try { return ast(fs.readFileSync(path.join(dir, f.file), 'utf8')) === ast(f.after); }
        catch { return false; }
      };
      // Compare against the original source instead of executing model-generated code.
      agent._postEditChecks = async () => {
        const remaining = files.filter(f => !verify(f)).map(f => f.file);
        const summary = remaining.length ? '未通过参考语法树检查 ' + remaining.join(', ') : '参考语法树检查通过';
        agent._recordTestResult({ kind: 'test', cmd: 'reference-ast', ok: !remaining.length, summary });
        return summary;
      };
      const prompt = '用 read_file 和 edit_file 对下列源码做最小修改。每次编辑自动校验参考语法树，保持其他代码及语句顺序不变。\n' +
        files.map(f => f.file + ' ' + f.goal).join('\n');
      const res = await agent.run(prompt, {
        signal: signal || AbortSignal.timeout(180000),
        confirm: async req => req.name === 'edit_file' && approved.has(path.resolve(dir, req.args.path)),
        onToolResult: e => { toolCalls++; if (/^(❌|⛔)/.test(String(e.result))) failures++; }
      });
      const missed = files.filter(f => !verify(f)).map(f => f.file);
      const ok = !missed.length && !res.stopped && res.verification?.ok !== false && !res.budgetExceeded;
      results.push({ id, name: kind + '-' + id, ok, missed, ms: Date.now() - started, toolCalls, failures,
        tokens: live ? agent.usage.totalTokens : null, costUSD: live ? agent.cost.totalUSD : null });
    } catch (err) {
      results.push({ id, name: kind + '-' + id, ok: false, ms: Date.now() - started, error: String(err.message).slice(0, 240) });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const passed = results.filter(r => r.ok).length;
  return { mode: live ? 'live' : 'replay', model: live ? config.model : null,
    passed, total: results.length, ok: passed === results.length,
    passRate: passed / results.length, elapsedMs: results.reduce((n, x) => n + x.ms, 0),
    calls: results.reduce((n, x) => n + (x.toolCalls || 0), 0),
    tokens: live ? results.reduce((n, x) => n + (x.tokens || 0), 0) : null, results };
}

module.exports = { tasks, runRepoBench, ast };

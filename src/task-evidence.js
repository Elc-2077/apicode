// 请求、工具结果和最终陈述分开记录。计划和 todo 的勾选本身不能证明发生过编辑或测试。
const edit = /修改|改动|改造|实现|增加|添加|新增|创建|开发|重构|修复|修好|解决|优化|调整|搭建|完成(?!后|时|前|再)|编写|更新|删除|移除|升级|替换|写入|补(?:充)?(?:单元)?测试|修正|改为|改成|改文件|\b(?:implement|refactor|create|fix|update|migrate|remove|add|change|modify|rewrite|edit|rename|write|patch|optimize|upgrade)\b/i;
const check = /(?:运行|执行|跑|重跑|通过|完成(?!后|时)|验证)[^，,。；]{0,12}(?:测试|单测|用例)|(?:^|\s)(?:npm test|node --test|pytest|go test|cargo test)|\b(?:run|rerun|execute|pass)\b.{0,22}\b(?:tests?|suite)\b|^test\b/i;
const build = /(?:运行|执行|进行|检查|通过|跑|重新)?(?:编译|构建)(?:$|项目|检查|验证)|\b(?:npm run build|typecheck|build the project|run (?:a |the )?build)\b/i;
const consult = /^(?:请问|解释|说明一下|如何|怎么|怎样|为什么|分析一下|列出|罗列|对比|评估|给出.{0,8}(?:方案|建议)|how (?:can|do|to|would)|why |what |explain |describe |suggest |plan (?:a|the) )|(?:只要|只需|仅需|只做|仅做|只给).{0,8}(?:建议|方案|说明|分析|计划|清单)|(?:怎么|如何|怎样)(?:做|修复|修改|实现|解决|优化)|(?:吗|么)[？?]?$|(?:给我|提供).{0,10}方案[。！]?$/i;
const readOnly = /只读|(?:不要|无需|禁止|别|不许)(?:实际|直接|再|做|进行)?(?:修改|改动|改|修复|写入|编辑|动代码)(?:任何)?(?:文件|源代码|代码)?(?=[，,。；;\s！!]|$)|只(?:做)?(?:分析|检查|解释|看)|\b(?:read[- ]only|do not (?:change|edit|modify)|no (?:changes|edits) (?:please|needed))\b/i;
const skipTests = /(?:不要|不必|无需|别|禁止|跳过|不用|不)(?:运行|执行|跑)?(?:单元)?测试|\b(?:skip|do not run|don't run) (?:the )?tests?\b/i;
const testEdit = /(?:补|增加|添加|新增|调整|修改|写|修复).{0,8}(?:单测|测试|用例)|\b(?:write|add|fix|update) (?:\w+ ){0,2}tests?\b/i;
const testFile = /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|(?:^|\/)test_|(?:\.|_)(?:test|spec)\.\w+$/i;
const clues = {
  auth: /登录|认证|\b(?:login|signin|auth|authenticate)\b/i, signup: /注册|\b(?:register|signup)\b/i,
  order: /订单|\borders?\b/i, payment: /支付|\b(?:pay|payment|checkout)\b/i,
  db: /数据库|表结构|数据迁移|schema|\bmigrations?\b/i, api: /(?:后端|接口|路由|\bapi\b|\bbackend\b)/i,
  ui: /前端|页面|布局|样式|界面|\b(?:css|frontend|page|ui|layout)\b/i, doc: /文档|readme|\bdocs?\b/i
};
const related = {
  auth: /log.?in|auth|sign.?in|登录|认证/i, signup: /register|sign.?up|注册/i, order: /order|订单/i,
  payment: /payment|\bpay\b|checkout|支付/i, db: /database|\bdb\b|schema|migrat|\.sql|prisma|数据库/i,
  api: /api|route|server|controller|backend|endpoint|handler|接口/i,
  ui: /front|view|page|component|style|web|layout|\.(?:html?|css|[jt]sx|vue|svelte)|页面/i,
  doc: /doc|readme|\.md\b/i
};
const labels={db:'数据库',api:'接口',ui:'前端',auth:'登录',signup:'注册',order:'订单',payment:'支付',doc:'文档'};
const commandPattern=/\b(?:(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?(?:test|build|typecheck)(?:[:\-][\w-]+)?|node\s+--test|(?:python\s+-m\s+)?pytest|go\s+(?:test|build)|cargo\s+(?:test|build))\b/ig;
function requestedCommands(part,kind) {
  return [...new Set((part.match(commandPattern)||[]).filter(cmd=>
    /build|typecheck/i.test(cmd) === (kind==='build')).map(normalizeCommand))];
}
function normalizeCommand(cmd) {
  return String(cmd||'').toLowerCase().replace(/\.cmd\b/g,'').replace(/\s+/g,' ').trim()
    .replace(/^((?:npm|pnpm|yarn)) run /,'$1 ').replace(/^python -m pytest\b/,'pytest');
}
function paths(text) {
  const found = text.match(/(?:[\w.$@-]+[\\/])*[\w$@-][\w.$@-]*\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|cpp|cc|c|h|cs|rb|php|sh|sql|json|md|html?|css|scss|ya?ml|txt)\b/gi) || [];
  return [...new Set(found.map(f => f.replace(/\\/g,'/').replace(/^\.\//,'')))];
}
function split(text) {
  return String(text || '').split(/[\n；;。]+|(?:然后|接着|并且|以及|同时)|[，,、]\s*(?=请|还|再|补|跑|执行|新增|修改|修复|更新|添加|优化|实现|检查|运行)|并(?=补|跑|修改|实现|修复|更新|执行|运行|添加|新增|检查|验证|构建|测试)|\s+(?:and then|then|and)\s+(?=run|add|fix|update|edit|write|change|build|test|implement|create)/i)
    .map(t => t.trim().replace(/^[，,]|[，,]$/g, '').trim()).filter(Boolean);
}
function requirements(text) {
  const s = String(text || '').trim();
  const opinion = /^(?:你(?:觉得|认为|怎么看|如何评价)|评价一下|谈谈|点评一下|what do you think|how would you rate)|(?:怎么样|如何评价|怎么看|好不好|有什么问题|什么原因)[？?。！!]*$/i.test(s);
  const act = /(?:然后|并直接|帮我|并请|and (?:then )?implement)|(?:[，,。；;？?\n]|并|顺便|再)(?:\s*请)?\s*(?:修改|修复|改掉|实现|优化|执行|运行|跑|改成|添加|写入)/i.test(s);
  const query = (consult.test(s) || opinion) && !act;
  const readonly = readOnly.test(s);
  const omitTests = skipTests.test(s);
  let priorEdit = false;
  const items = [];
  for (const part of split(s)) {
    const files = paths(part);
    const testCode = testEdit.test(part);
    const testCommands=requestedCommands(part,'test'), buildCommands=requestedCommands(part,'build');
    const tests = !omitTests && !/测试由|不负责测试|(?:我|评测端|系统)(?:会|将|负责).{0,4}(?:运行|执行)测试/.test(part) && (testCommands.length>0 || check.test(part) || /^(测试|单测|回归测试)$/.test(part));
    const compiles = build.test(part) || buildCommands.length>0;
    const negated = /^(?:请)?(?:不要|不必|保持|保留|禁止|不改|不得|无需|别|不允许|keep |preserve |do not |don't )/i.test(part);
    const scope = Object.keys(clues).filter(k => clues[k].test(part));
    const editNeeded = !negated && !readonly && (edit.test(part) || testCode ||
      ((files.length || scope.length && part.length<=18) && priorEdit && !tests && !compiles));
    if (!query && editNeeded && !(tests && !testCode && !files.length && !edit.test(part.replace(/完成/,'').replace(/通过/,'')))) {
      // 并列交付物单独取证，避免只修改页面就算完成数据库、接口和前端。
      const layers = scope.filter(k=>['db','api','ui','doc'].includes(k));
      const features = scope.filter(k=>['auth','signup','order','payment'].includes(k));
      const parallel = /[、，,/]|[和及与含]|包括|包含|\band\b/i.test(part);
      const separate = !files.length && !testCode && parallel ?
        (layers.length>1 ? layers : features.length>1 ? features : []) : [];
      if (separate.length) {
        for (const k of separate) items.push({kind:'edit',text:part.slice(0,270)+' · '+labels[k],
          files:[],scope:[k],requiredScope:k,testCode:false,matched:[]});
      } else items.push({ kind: 'edit', text: part.slice(0,300), files, scope, testCode, matched: [] });
      priorEdit = true;
    }
    if (!query && !negated && tests) items.push({ kind:'test', text:part.slice(0,300), files, commands:testCommands });
    if (!query && !negated && compiles) items.push({ kind:'build', text:part.slice(0,300), files, commands:buildCommands });
  }
  // 「修改以下文件」是列表的引导语。逐个文件验收，避免把总要求重复算作另一次编辑。
  if (items.some(x => x.kind === 'edit' && x.files.length) && items[0]?.kind === 'edit' &&
      !items[0].files.length && /下列|如下|以下|这些文件|following (?:files|changes)/i.test(items[0].text)) items.shift();
  // 单个具名文件后的局部修复说明与该文件关联，避免为同一个补丁凭空要求其他文件。
  const named = [...new Set(items.filter(it=>it.kind==='edit').flatMap(it=>it.files))];
  if (named.length===1) for (const it of items) {
    if (it.kind==='edit' && !it.testCode && !it.files.length && !it.scope.length &&
      /(?:只|仅)(?:修改|修复)|表达式|返回值|判断|循环|常量/.test(it.text)) it.files=named.slice();
  }
  return { items, readonly, query, omitTests, inspections: [] };
}

function fileMatch(expected, file) {
  return expected === file || file.endsWith('/' + expected);
}
function linkChanges(s, diffs) {
  const edits = s?.evidence?.items.filter(it => it.kind === 'edit') || [];
  for (const d of diffs || []) {
    if (!d.path || d.oldText != null && d.newText === d.oldText) continue;
    const lines = String(d.diff || '').split('\n').filter(l => /^[+-](?![+-])/.test(l)).join('\n').slice(0,32000);
    for (const it of edits) {
      if (it.files.length || it.testCode && !testFile.test(d.path)) continue;
      if (it.requiredScope && testFile.test(d.path)) continue;
      const key = it.scope.filter(k => edits.some(x => !x.scope.includes(k)));
      if (key.length ? key.some(k => related[k].test(d.path + '\n' + lines)) :
        edits.length === 1 || (it.testCode === testFile.test(d.path) && edits.filter(x=>x.testCode===it.testCode).length === 1)) {
        if (!it.matched.includes(d.path)) it.matched.push(d.path);
      }
    }
  }
}

function observe(s, name, result, args) {
  const e = s?.evidence;
  if (e && name === 'todo_write' && !/^(?:❌|⛔|⏱)/.test(String(result)) && Array.isArray(args?.todos)) {
    for (const entry of args.todos) {
      const it = e.items[Number(entry?.requirement) - 1];
      if (entry?.status !== 'completed' || it?.kind !== 'edit' || it.files.length || !Array.isArray(entry.files)) continue;
      for (const file of entry.files) {
        if (it.requiredScope && (testFile.test(file) || !related[it.requiredScope].test(file))) continue;
        if (s.changedFiles.includes(file) && !it.matched.includes(file)) it.matched.push(file);
      }
    }
  }
  if (!e || !result || /^(?:❌|⛔|⏱|命令退出码|未执行)/.test(String(result))) return;
  if (/^(?:read_file|search_code|search_files|grep|repo_map|browser_review|browser_flow|find_references|git_diff|git_status|list_dir)$/.test(name)) {
    const label = name + (args?.path ? ' ' + String(args.path).slice(0,160) : '');
    if (!e.inspections.includes(label)) e.inspections = [...e.inspections.slice(-39),label];
  }
}

// 只保留与检查直接相关的状态，不从无关命令的报错推断测试失败。
function observeCheck(s, name, args, result, shell) {
  if (!['run_tests','run_build','run_shell'].includes(name)) return;
  const cmd = String(args?.command || '').trim();
  const simple = require('./task-state').shellCheckKind(cmd);
  const kind = name === 'run_tests' ? 'test' : name === 'run_build' ? 'build' : simple ||
    (/^(?:npm|pnpm|yarn|node|pytest|python|go|cargo)\b/i.test(cmd) && requestedCommands(cmd,'test').length ? 'test' : null);
  if (!kind) return;
  const raw = String(result);
  let why;
  if (shell) {
    if (shell.aborted) why = shell.started ? 'interrupted' : 'cancelled';
    else if (shell.timedOut) why = shell.started ? 'timeout' : 'prepare';
    else if (!shell.started) why = 'start';
    else if (!shell.complete) why = 'unknown';
    else if (shell.code !== 0) why = 'failed';
    else if (shell.ignored) why = shell.ignored;
    else if (name === 'run_shell' && !simple) why = 'compound';
    else return;
  } else if (raw.startsWith('⛔ 路径越界')) why = 'outside';
  else if (/^❌ 用户拒绝/.test(raw)) why = 'declined';
  else if (/^⛔ 当前是计划模式/.test(raw)) why = 'plan';
  else if (/^⛔ 已取消/.test(raw)) why = 'cancelled';
  else if (/^❌ 未在 .*package.json/.test(raw)) why = 'script';
  else if (/^⛔/.test(raw)) why = 'blocked';
  else return;
  s.checkIssues ||= {};
  s.checkIssues[kind] = { why, tool:name, revision:s.revision, code:shell?.code };
}

function explainCheck(s, kind) {
  const test = kind === 'test', label = test ? '测试' : '构建';
  const bucket = test ? s.tests : s.builds;
  const tool = test ? 'run_tests' : 'run_build';
  const issue = s.checkIssues?.[kind];
  const failed = bucket.failed.filter(x => x.revision === s.revision).at(-1);
  const previous = bucket.passed.find(x => x.revision < s.revision);
  const retry = '请用 ' + tool + ' 单独运行' + label + '。';
  const prefix = '回复称已完成' + label + '，';
  if (failed) {
    const code = /退出码 (-?\d+)/.exec(failed.summary)?.[1];
    return prefix + '但' + label + '失败' + (code ? '（退出码 ' + code + '）' : '') + '。请用 /progress 查看失败项，修复后重跑。';
  }
  if (issue?.revision === s.revision) {
    const details = {
      outside:'工作目录超出项目范围，命令被拦截，未启动。请省略 cwd 或改用项目内的目录。',
      declined:'用户拒绝了授权，命令未执行。请如实说明未验证，不要重复申请。',
      plan:'计划模式禁止执行命令。需要验证时请先切换到 /mod default。',
      cancelled:'命令在启动前被取消。请说明未执行。',
      blocked:'命令在执行前被拦截。请用 /progress 查看原因。',
      script:'未找到对应脚本，也没有指定命令。请检查工作目录或指定 command。',
      start:'进程未启动。请检查工作目录和命令是否可用。',
      prepare:'沙箱准备超时，命令未启动。请检查工作目录和沙箱环境。',
      interrupted:'命令被中断，没有收到完整结果。请先核实进程状态。',
      timeout:'命令运行超时，没有收到完整结果。请先核实进程状态。',
      unknown:'命令已启动，但没有收到完整的退出状态。请先核实结果。',
      failed:'命令退出码为 ' + issue.code + '。请查看失败日志，修复后重跑。',
      empty:'输出显示没有用例通过，退出码为 0 也无法确认验证有效。请检查用例路径和筛选条件。',
      invalid:'命令仅显示帮助、空跑或未提供有效验证结果。' + retry,
      compound:'无法从复合命令或非标准调用确认单项结果。' + retry
    };
    if (details[issue.why]) return prefix + '但 ' + issue.tool + ' 未能提供通过记录。' + details[issue.why];
  }
  if (previous) {
    const file = require('./secrets').maskSecrets(s.lastEditedFile || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0,70);
    return prefix + '但上次通过后又修改了' + (file ? ' ' + file : '文件') + '，旧结果不能验证最新改动。请重新' + label + '。';
  }
  if (test && s.evidence?.omitTests) return prefix + '但本次要求跳过测试，请明确说明未测。';
  if (test && current(s,'build').length) return prefix + '但只记录到构建或静态检查通过，无法证明测试通过。' + retry;
  return prefix + '但本次任务没有可核实的' + label + '通过记录。' + retry + '未执行时请说明原因。';
}

function current(s, kind) {
  return (kind === 'build' ? s.builds : s.tests).passed.filter(r => r.revision === s.revision && r.evidence !== false);
}
function assess(s, answer) {
  const e = s.evidence;
  const reasons = [], rows = [];
  if (!e) return { reasons, rows };
  const explanations = [];
  const text = String(answer || '').replace(/[\x60*]/g,'');
  const tests = current(s, 'test'), builds = current(s,'build');
  const noChange = /无需(?:任何)?(?:修改|改动|变更|修复)|不需要(?:再)?(?:修改|改动|修复)|无需更改|已满足.{0,8}要求|no (?:changes?|edits?|fix(?:es)?) (?:are |were )?(?:needed|required)|already (?:meets|satisfies)/i.test(text);
  // 只把直接陈述当作通过声明，标题“构建与测试结果”后面的语法检查不是测试。
  const claims = text
    .replace(/(?:声称|误报|提示|显示|误判为|没有说|没说|未说|不能说)[“「"‘]?(?:已(?:经)?(?:改动|修改|修复|测试|运行测试)|测试通过)[”」"’]?/g, '')
    .replace(/(?:尚未|并未|没有|未能|无法|不能|不会|不)(?:确认|证明|声称|保证|表示|代表|等于|说明|算作|说)?(?:已(?:经)?)?(?:修改|修复|改动|实现|构建成功|编译通过)/g,'')
    .replace(/(?:如果|若|待|等到|确保|请先|尚未|无法确认)(?:构建|编译)(?:已)?(?:通过|成功)/g,'')
    .replace(/(?:尚未|并未|没有|未能|无法|未|不能|不会|不)(?:确认|证明|声称|保证|表示|代表|等于|说明|算作|说)(?:所有|全部)?(?:已(?:经)?(?:运行|执行|完成)?)?(?:测试|单测)(?:已经|已|全部|均)?(?:通过|完成)?/g, '')
    .replace(/(?:计划|准备|接下来|将会|将|待|需要|请|如果|若|必须|确保)(?:先|再)?(?:运行|执行|完成)?(?:所有|全部|单元|回归)?(?:测试|单测)(?:全部|均)?通过/g, '')
    .replace(/(?:已(?:经)?|成功)(?:执行|运行|完成)?(?:单元|回归)?测试(?:脚本|用例|文件)?[，, ]*(?:但|却)?(?:未通过|没有通过|并未通过|未能通过|失败|报错|未成功|被拦截|被取消|超时)/g, '')
    .replace(/(?:未|没有|无法|尚未|并未|不)(?:运行|执行|通过|跑|做|进行)?(?:任何)?测试|(?:测试|单测)(?:尚未|未|没有|没|不|无法)通过/g,'')
    .replace(/(?:等到|待|如果|若|确保|待确认|请确认|请先|直到)(?:所有|全部|相关)?(?:单元|回归)?(?:测试|用例)(?:均|全部)?通过/g,'');
  const testClaim = /(?:已(?:经)?|成功)(?:完成|执行|跑过|跑完|运行|通过)?(?:了)?(?:所有|全部|相关|单元|回归){0,2}(?:测试|单测)|(?:测试|单测|用例)(?:结果)?(?:[（(][^()（）\n]{0,60}[）)])?[ \t:：]*(?:已|经|全部|全数|均|都|成功|执行|运行|顺利|已完成|\d+\s*\/\s*\d+){0,5}\s*通过|(?:测试|单测|用例)(?:已|均已)(?:运行|执行|完成)|(?:tests?|suite)\s+(?:all |have |has |were |are )*(?:pass(?:ed|ing)?|green|successful)\b|\b(?:ran|executed|passed) (?:all |the )?(?:tests?|pytest|npm test)\b/i.test(claims);
  const editClaim = /(?:已(?:经)?|成功)(?:完成了?|经)?(?:修复|改好|修改|实现|更新|新增|写入|创建|解决|添加|重构)|\b(?:i(?:'ve| have)? |we(?:'ve| have)? |^)(?:fixed|implemented|modified|updated|edited|created|patched)\b/i.test(claims);
  const buildClaim = /(?:构建|编译)(?:结果)?[ \t:：]*(?:已|已经|全部|均|顺利){0,3}(?:通过|成功|正常)|\bbuild (?:passed|succeeded)\b/i.test(claims);
  const inspected = e.inspections.length || tests.length || builds.length;
  const explained = noChange && !editClaim && (inspected || (text.length >= 16 && /因为|由于|原因|根据.{1,20}提供|because|provided/i.test(text)));
  const edits = e.items.filter(it => it.kind === 'edit');
  for (const it of e.items) {
    let evidence = [], missing = [];
    if (it.kind === 'edit') {
      const changed = s.changedFiles;
      if (it.files.length) {
        evidence = changed.filter(f => it.files.some(n => fileMatch(n,f)));
        missing = it.files.filter(n => !evidence.some(f => fileMatch(n,f)));
      } else {
        evidence = changed.filter(f => it.testCode ? testFile.test(f) :
          (!it.requiredScope || !testFile.test(f)) &&
          ((!it.requiredScope && edits.length===1) || it.matched.includes(f) || it.scope.some(k => related[k].test(f))));
        if (!evidence.length) missing.push('改动记录');
      }
      if (missing.length && explained && (!changed.length || missing.every(f => text.includes(f)))) {
        evidence = [...evidence, '无需修改 · ' + (e.inspections[0] || '原因已说明')];
        missing = [];
      }
    } else {
      const passed = it.kind === 'test' ? tests : builds.filter(x => !/^(?:frontend-check|browser_review|browser_flow)/.test(x.cmd));
      const commands=it.commands||[];
      const matches=(cmd,want)=>normalizeCommand(cmd)===want || normalizeCommand(cmd).startsWith(want+' ');
      evidence=passed.filter(x=>!commands.length || commands.some(w=>matches(x.cmd,w))).map(x=>x.cmd);
      for (const want of commands) if (!evidence.some(cmd=>matches(cmd,want))) missing.push(want+' 的通过记录');
      if (!commands.length && !evidence.length) missing.push(it.kind === 'test' ? '本次测试通过记录' : '本次构建通过记录');
    }
    rows.push({ requirement: it.text, kind: it.kind, ok: !missing.length, evidence, missing });
    if (missing.length) reasons.push('「' + it.text.slice(0,90) + '」缺少' + missing.join('、'));
  }
  // 咨询里经常引用旧版行为和历史测试数据。没有执行要求或实际改动时，不把介绍当成交付声明。
  if (text && (!e.query || s.changedFiles.length || e.items.length)) {
    if (editClaim && !s.changedFiles.length) explanations.push('回复称已修改文件，但本次任务没有记录到实际改动。请核对文件差异。');
    if (testClaim && !tests.length) explanations.push(explainCheck(s,'test'));
    if (buildClaim && !builds.some(x => !/^(?:frontend-check|browser_)/.test(x.cmd))) explanations.push(explainCheck(s,'build'));
  }
  reasons.push(...explanations);
  return { reasons, rows, explanations, unsupported: explanations.length > 0 };
}

// 具体执行任务先按句核对结论，避免无证据的“已修复”在流式界面和 stdout 抢先出现。
// 咨询仍逐 token 输出，工具调用和思考事件也保持实时。
function guardText(agent,hooks) {
  const state=agent.taskState;
  if (!hooks.onText || !agent.acceptanceGate || !state?.evidence?.items.length)
    return {hooks,flush() {}};
  let pending='';
  const output=chunk=>{
    if (!chunk || (!agent._isConsultation?.() && assess(state,chunk).unsupported)) return;
    hooks.onText(chunk);
  };
  const flush=()=>{
    const text=pending;
    pending='';
    output(text);
  };
  return {flush,hooks:{...hooks,
    onText(chunk) {
      pending+=chunk;
      if (!/[。！？\n]/u.test(chunk)) return;
      const rows=pending.split(/(?<=[。！？\n])/u);
      pending=/[。！？\n]$/u.test(pending) ? '' : rows.pop();
      for (const row of rows) output(row);
    },
    onToolStart(event) { flush(); hooks.onToolStart?.(event); },
    onNotice(message) { flush(); hooks.onNotice?.(message); }
  }};
}

module.exports = { observeCheck, guardText, split, requirements, linkChanges, observe, assess, readOnly, skipTests, edit, check, build, testFile };

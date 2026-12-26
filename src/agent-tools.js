/**
 * Agent Tools - 给 AI 用的「读写文件 / 搜索 / 跑命令」工具集
 * 类似 Claude Code：模型决定调用哪个工具，这里负责真正执行。
 *
 * 设计要点：
 *  - 危险操作（write_file/edit_file/create_dir/run_shell）执行前都会走 confirm 回调，
 *    由调用方（CLI）弹出 y/n 让用户把关。
 *  - 路径不做目录牢笼（用户选择「整个磁盘不限」），相对路径按 rootDir 解析。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { findSkill, readSkillBody, isSkillRecordSafe, posixPath } = require('./skills');
const { ensureBackup } = require('./backups');
const { EXTRA_SCHEMAS, EXTRA_DANGEROUS, runExtraTool } = require('./tools-extra');
const { countMatches, replaceLines, fuzzyRegExp, applyEdit } = require('./edit-match');
const media = require('./media');
const { evaluatePermission, rememberRule, persistRule } = require('./permissions');
const { runHooks } = require('./hooks');
const { isDangerousCommand, sanitizeEnv } = require('./sandbox');
const { maskSecrets } = require('./secrets');
const { unifiedDiff } = require('./diff');
const { runCustomTool } = require('./custom-tools');
const qualityGate = require('./quality-gate');

const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'batch_edit', 'create_dir', 'ast_edit', 'apply_patch', 'notebook_edit']);

// —— 工具 schema（OpenAI function 格式；Anthropic 会在 agent 里转换）——
const TOOL_SCHEMAS = [
  {
    name: 'read_file',
    description: '读取一个文本文件的内容。返回带行号的内容。用于查看代码/文档。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（相对或绝对）' },
        offset: { type: 'integer', description: '从第几行开始读（1 起，可选）' },
        limit: { type: 'integer', description: '最多读多少行（可选，默认 2000）' }
      },
      required: ['path']
    }
  },
  {
    name: 'list_dir',
    description: '列出一个目录下的文件和子目录。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '目录路径（默认当前工作目录）' } },
      required: []
    }
  },
  {
    name: 'glob',
    description: '按通配符查找文件路径，支持 * 和 **。例如 src/**/*.js。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '通配符，如 **/*.md' },
        path: { type: 'string', description: '搜索根目录（默认当前工作目录）' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'grep',
    description: '在文件内容里按正则搜索，返回匹配的 文件:行号: 内容。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        path: { type: 'string', description: '搜索根目录或单个文件（默认当前工作目录）' },
        glob: { type: 'string', description: '只搜匹配该通配符的文件，如 *.js（可选）' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'write_file',
    description: '把内容写入文件（覆盖）。会创建不存在的父目录。危险操作，执行前需用户确认。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        content: { type: 'string', description: '完整文件内容' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'edit_file',
    description: '把文件里的 old_string 替换成 new_string。old_string 必须与文件内容精确匹配。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        old_string: { type: 'string', description: '要被替换的原文（需唯一，除非 replace_all）' },
        new_string: { type: 'string', description: '替换后的新内容' },
        replace_all: { type: 'boolean', description: '是否替换全部匹配（默认 false）' }
      },
      required: ['path', 'old_string', 'new_string']
    }
  },
  {
    name: 'batch_edit',
    description: '批量编辑：一次调用里对多个文件做多次精确替换（edits 按顺序应用，同一文件可多次编辑），也可整文件写入多个文件（writes）。任一校验失败则全部不生效；整体只确认一次。修改前会自动备份原文件以便 /rollback 回滚。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          description: '编辑列表（按顺序应用）',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '文件路径' },
              old_string: { type: 'string', description: '要被替换的原文（需唯一，除非 replace_all）' },
              new_string: { type: 'string', description: '替换后的新内容' },
              replace_all: { type: 'boolean', description: '是否替换全部匹配（默认 false）' }
            },
            required: ['path', 'old_string', 'new_string']
          }
        },
        writes: {
          type: 'array',
          description: '整文件写入列表（新建或覆盖）',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '文件路径' },
              content: { type: 'string', description: '完整文件内容' }
            },
            required: ['path', 'content']
          }
        }
      },
      required: []
    }
  },
  {
    name: 'run_build',
    description: '编译/构建/类型检查项目：自动识别 package.json 里的 build/compile/typecheck 脚本（也可用 command 指定命令），返回输出与退出码。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '自定义构建命令（可选，默认自动识别）' },
        cwd: { type: 'string', description: '工作目录（默认项目根目录）' }
      },
      required: []
    }
  },
  {
    name: 'run_tests',
    description: '运行测试：默认运行 package.json 的 test 脚本（可传 target 指定测试文件/过滤 pattern）；full=true 时运行全量测试（优先 test:full / test:all 脚本）。可用 command 覆盖命令。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '测试文件路径或过滤 pattern（可选；full=true 时忽略）' },
        full: { type: 'boolean', description: '是否运行全量测试（默认 false）' },
        command: { type: 'string', description: '自定义测试命令（可选）' },
        cwd: { type: 'string', description: '工作目录（默认项目根目录）' }
      },
      required: []
    }
  },
  {
    name: 'create_dir',
    description: '创建目录（相当于 mkdir -p）。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '目录路径' } },
      required: ['path']
    }
  },
  {
    name: 'run_shell',
    description: '在终端执行一条命令并返回输出。危险操作，需确认。用于 git/npm/python/构建等。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'shell 命令' },
        cwd: { type: 'string', description: '工作目录（默认当前工作目录）' }
      },
      required: ['command']
    }
  },
  {
    name: 'read_image',
    description: '读取图像 / PDF / 音频 / 视频文件并返回 base64 数据用于多模态分析（PNG、JPEG、GIF、WebP、PDF、mp3、wav、m4a、ogg、flac 等；视频会提示改用抽帧）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图像文件路径（相对或绝对）' }
      },
      required: ['path']
    }
  },
  {
    name: 'load_skill',
    description: '按技能名读取本机技能（SKILL.md）的完整指令正文。当任务与系统提示「可用技能」列表中的某一项匹配时，先调用本工具获取全文，再严格按其指导执行；技能自带脚本经 run_shell 在技能目录内运行。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '技能名（列表中的 name，大小写不敏感）' }
      },
      required: ['name']
    }
  },
  {
    name: 'search_tools',
    description: '按关键词或分组名搜索并按需解锁扩展工具（Git、联网搜索、浏览器、质量检查、代码索引、子 Agent 编排、记忆、媒体等）。默认档位只暴露核心工具；不传参数（或 list=true）时返回可用分组目录。解锁后的工具在本会话后续步骤中可用，无需重复解锁。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词，例如 "git 提交"、"浏览器 截图"、"跑测试"、"向量检索"' },
        groups: { type: 'array', items: { type: 'string' }, description: '要解锁的分组名列表（见分组目录，如 ["git","quality"]）' },
        names: { type: 'array', items: { type: 'string' }, description: '要直接解锁的工具名列表' },
        list: { type: 'boolean', description: '只返回分组目录，不解锁任何工具' }
      }
    }
  }
].concat(EXTRA_SCHEMAS);

const DANGEROUS = new Set(['write_file', 'edit_file', 'batch_edit', 'create_dir', 'run_shell', 'run_build', 'run_tests'].concat(Array.from(EXTRA_DANGEROUS)));
const MAX_READ_BYTES = 200 * 1024;
const MAX_OUTPUT = 30 * 1024;

function truncate(s, n = MAX_OUTPUT) {
  s = String(s);
  return s.length > n ? s.slice(0, n) + `\n... [输出过长，已截断，共 ${s.length} 字符]` : s;
}

// 把 glob 通配符编译成正则（支持 ** / * / ?）
function globToRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') { re += '.*'; i++; if (pattern[i + 1] === '/') i++; }
      else re += '[^/\\\\]*';
    } else if (c === '?') re += '[^/\\\\]';
    else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else if (c === '/') re += '[/\\\\]';
    else re += c;
  }
  return new RegExp('^' + re + '$');
}

// 递归收集文件（跳过 node_modules/.git 等噪音目录），带上限防爆
function walkFiles(root, { maxFiles = 5000 } = {}) {
  const out = [];
  const skip = new Set(['node_modules', '.git', '.svn', 'dist', 'build', '.next', '.cache']);
  const stack = [root];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!skip.has(e.name)) stack.push(full); }
      else if (e.isFile()) out.push(full);
    }
  }
  return out;
}

/**
 * 识别项目里的构建 / 测试命令（读取 package.json 的 scripts，按锁文件判断包管理器）。
 * @returns {{hasPackageJson:boolean, pm:string, scripts:object, build:string|null, test:string|null, testFull:string|null, testScriptName:string|null}}
 */
function detectProjectCommands(rootDir) {
  const out = { hasPackageJson: false, pm: 'npm', scripts: {}, build: null, test: null, testFull: null, testScriptName: null };
  try {
    const pkgPath = path.join(rootDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return out;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    out.hasPackageJson = true;
    let pm = 'npm';
    if (fs.existsSync(path.join(rootDir, 'pnpm-lock.yaml'))) pm = 'pnpm';
    else if (fs.existsSync(path.join(rootDir, 'yarn.lock'))) pm = 'yarn';
    out.pm = pm;
    const scripts = (pkg && pkg.scripts) || {};
    out.scripts = scripts;
    const run = (name) => (pm === 'npm' ? `npm run ${name}` : `${pm} run ${name}`);
    const buildScript = ['build', 'compile', 'typecheck', 'build:all'].find(n => scripts[n]);
    out.build = buildScript ? run(buildScript) : null;
    const fullScript = ['test:full', 'test:all', 'test'].find(n => scripts[n]);
    if (fullScript) {
      out.testScriptName = fullScript;
      out.testFull = fullScript === 'test' ? `${pm} test` : run(fullScript);
      out.test = out.testFull;
    }
  } catch (e) { /* package.json 损坏或无权限时按无脚本处理 */ }
  return out;
}

/** 按 full / target 组装测试命令（det 来自 detectProjectCommands） */
function buildTestCommand(det, opts = {}) {
  if (!det) return null;
  const target = opts.target ? String(opts.target).trim() : '';
  if (opts.full || !target) return det.testFull || det.test || null;
  if (!det.testScriptName) return null;
  if (det.pm === 'yarn') return `yarn ${det.testScriptName} ${target}`;
  if (det.testScriptName === 'test') return `${det.pm} test -- ${target}`;
  return `${det.pm} run ${det.testScriptName} -- ${target}`;
}

/** 从编辑类工具的参数里取出被改动的文件列表 */
function editedFiles(name, args, rootDir) {
  const a = args || {};
  const resolve = p => path.resolve(rootDir, String(p));
  if (name === 'batch_edit') {
    const files = [];
    for (const e of Array.isArray(a.edits) ? a.edits : []) if (e && e.path) files.push(resolve(e.path));
    for (const w of Array.isArray(a.writes) ? a.writes : []) if (w && w.path) files.push(resolve(w.path));
    return files;
  }
  return a.path ? [resolve(a.path)] : [];
}

// 生成危险操作的预览文本（给用户确认时看）
function previewFor(name, args, rootDir) {
  const resolve = p => path.resolve(rootDir, p || '.');
  if (name === 'write_file') {
    const p = resolve(args.path);
    const exists = fs.existsSync(p);
    const body = String(args.content || '');
    if (exists) {
      let diffText = '';
      try {
        const old = fs.readFileSync(p, 'utf-8');
        diffText = unifiedDiff(old, body, { label: path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p), maxLines: 120 });
      } catch (e) { /* ignore */ }
      if (diffText) return `覆盖文件: ${p}\n${diffText}`;
    }
    const head = body.split('\n').slice(0, 20).join('\n');
    return `${exists ? '覆盖' : '新建'}文件: ${p}\n内容(${body.length} 字符, 前 20 行):\n${head}${body.split('\n').length > 20 ? '\n...' : ''}`;
  }
  if (name === 'edit_file') {
    const p = resolve(args.path);
    let diffText = '';
    try {
      const cur = fs.readFileSync(p, 'utf-8');
      const oldStr = String(args.old_string == null ? '' : args.old_string);
      const newStr = String(args.new_string == null ? '' : args.new_string);
      if (oldStr) {
        const r = applyEdit(cur, oldStr, newStr, { replaceAll: !!args.replace_all });
        if (r.ok) diffText = '\n' + unifiedDiff(cur, r.content, { label: path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p), maxLines: 160 });
      }
    } catch (e) { /* ignore */ }
    return `编辑文件: ${p}\n- 删除:\n${truncate(args.old_string, 500)}\n+ 加入:\n${truncate(args.new_string, 500)}${args.replace_all ? '\n(替换全部匹配)' : ''}${diffText}`;
  }
  if (name === 'batch_edit') {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const writes = Array.isArray(args.writes) ? args.writes : [];
    const lines = [`批量编辑: ${edits.length} 处替换 · ${writes.length} 次整文件写入`];
    for (const w of writes.slice(0, 8)) lines.push(`  ✎ 写入: ${resolve(w && w.path)} (${String((w && w.content) || '').length} 字符)`);
    for (const e of edits.slice(0, 12)) {
      lines.push(`  ✎ 编辑: ${resolve(e && e.path)}${e && e.replace_all ? '（全部匹配）' : ''}`);
      lines.push(`    - ${truncate(String((e && e.old_string) || ''), 200).replace(/\n/g, '\n      ')}`);
      lines.push(`    + ${truncate(String((e && e.new_string) || ''), 200).replace(/\n/g, '\n      ')}`);
    }
    if (edits.length > 12 || writes.length > 8) lines.push('  ...');
    return lines.join('\n');
  }
  if (name === 'create_dir') return `创建目录: ${resolve(args.path)}`;
  if (name === 'browser_flow') return require('./browser-flow').preview(args);
  if (name === 'browser_review') return '检查三个视口 · ' + (args.url || '当前页面') +
    (args.images === true ? ' · 将截图发送至当前模型' : ' · 只返回布局诊断');
  if (name === 'run_shell') return `执行命令${args.cwd ? ` (cwd=${args.cwd})` : ''}:\n$ ${args.command}`;
  if (name === 'run_build') {
    const cwd = args.cwd ? resolve(args.cwd) : rootDir;
    const det = detectProjectCommands(cwd);
    const cmd = args.command ? String(args.command) : (det.build || '(未识别到构建脚本)');
    return `编译/构建 (cwd=${cwd}):\n$ ${cmd}`;
  }
  if (name === 'web_fetch') return `抓取网页: ${args.url}`;
  if (name === 'web_search') return `搜索网页: ${args.query}`;
  if (name === 'git_commit') return `Git 提交${args.cwd ? ` (cwd=${resolve(args.cwd)})` : ''}${args.add_all !== false ? '（先 git add -A）' : ''}:\n${args.message || ''}`;
  if (name === 'ast_edit') return `AST 编辑文件: ${resolve(args.path)}\n操作: ${args.op || 'list'}${args.symbol ? ' · 符号 ' + args.symbol : ''}`;
  if (name === 'task') return `启动子 Agent: ${args.description || ''}${args.subagent_type ? ' [' + args.subagent_type + ']' : ''}${args.background ? '（后台运行）' : ''}\n任务: ${truncate(args.prompt, 300)}`;
  if (name === 'parallel_tasks') {
    const list = Array.isArray(args.tasks) ? args.tasks : [];
    return `并行启动 ${list.length} 个子 Agent:\n` + list.map((t, i) => `  ${i + 1}. ${(t && t.description) || '子任务'}`).join('\n');
  }
  if (name === 'orchestrate') {
    const list = Array.isArray(args.steps) ? args.steps : [];
    return `任务编排（${list.length} 步${args.concurrency ? '，并发 ' + args.concurrency : ''}）${args.goal ? '：' + truncate(args.goal, 120) : ''}\n` + list.map((s, i) => `  ${i + 1}. ${(s && (s.description || s.name || s.id)) || '步骤'}${s && Array.isArray(s.depends_on) && s.depends_on.length ? ' ← ' + s.depends_on.join(', ') : ''}${s && s.worktree ? ' [worktree]' : ''}`).join('\n');
  }
  if (name === 'visual_check') return `视觉回归验证: ${args.name || 'snapshot'}${args.url ? ' → ' + args.url : ''}${args.full_page ? '（整页）' : ''}${args.update ? '（更新基线）' : ''}`;
  if (name === 'visual_approve') return `批准视觉基线: ${args.name || 'snapshot'}`;
  if (name === 'apply_patch') return `应用补丁: ${resolve(args.path)}\n${truncate(args.patch, 600)}`;
  if (name === 'notebook_edit') return `编辑 Notebook: ${resolve(args.path)}（cell ${args.cell ?? args.index ?? '?'}，${args.mode || 'replace'}）`;
  if (name === 'diagnostics') return `运行诊断: ${resolve(args.path)}`;
  if (name === 'run_tests') {
    const cwd = args.cwd ? resolve(args.cwd) : rootDir;
    const det = detectProjectCommands(cwd);
    const cmd = args.command ? String(args.command) : (buildTestCommand(det, { target: args.target, full: args.full }) || '(未识别到测试脚本)');
    return `${args.full ? '全量测试' : '运行测试'} (cwd=${cwd}):\n$ ${cmd}`;
  }
  return JSON.stringify(args);
}

/**
 * 异步执行 shell 命令：不阻塞事件循环（界面可继续刷新/响应 Esc），
 * 超时或用户中断时杀掉整个进程树（Windows 用 taskkill /T /F）。
 */
function runShellAsync(command, cwd, opts = {}) {
  const timeoutMs = opts.timeoutMs || 120000;
  const maxBuffer = opts.maxBuffer || 10 * 1024 * 1024;
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    let child;
    try {
      let spawnCmd = command;
      let spawnArgs = undefined;
      let useShell = true;
      let env = opts.env || process.env;
      if (opts.sandbox && typeof opts.sandbox.wrap === 'function') {
        const w = opts.sandbox.wrap(command, cwd);
        if (w && w.refused) { resolve({ code: null, stdout: '', stderr: w.reason || '沙箱拒绝执行', error: w.reason || '沙箱拒绝执行' }); return; }
        if (w) { spawnCmd = w.command; spawnArgs = w.args || undefined; useShell = w.shell !== false; if (w.env) env = w.env; }
      }
      child = spawn(spawnCmd, spawnArgs, { cwd, shell: useShell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', error: e.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let done = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;

    const killTree = () => {
      if (!child || child.killed || child.exitCode !== null) return;
      if (isWin && child.pid) {
        try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch (e) { /* ignore */ }
      } else {
        try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      }
    };
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (opts.signal && typeof opts.signal.removeEventListener === 'function') opts.signal.removeEventListener('abort', onAbort);
      resolve({ stdout, stderr, timedOut, aborted, timeoutMs, ...result });
    };
    const onAbort = () => { aborted = true; killTree(); };
    const append = (which, chunk) => {
      if (truncated) return;
      const text = chunk.toString('utf-8');
      const cur = which === 'stdout' ? stdout : stderr;
      if (cur.length + text.length > maxBuffer) {
        const room = Math.max(0, maxBuffer - cur.length);
        if (which === 'stdout') stdout += text.slice(0, room); else stderr += text.slice(0, room);
        truncated = true;
        killTree();
        return;
      }
      if (which === 'stdout') stdout += text; else stderr += text;
    };
    child.stdout.on('data', (c) => append('stdout', c));
    child.stderr.on('data', (c) => append('stderr', c));
    child.on('error', (e) => finish({ code: null, error: e.message }));
    child.on('close', (code, signal) => {
      if (truncated) { stdout += '\n... [输出过长，已截断]'; }
      finish({ code, signal });
    });
    timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else if (typeof opts.signal.addEventListener === 'function') opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// 显示帮助、空跑、伪造成功文本和零用例不能作为已执行验证的凭据。
function isCheckCommand(cmd, res) {
  if (/^\s*(?:echo|printf|true|exit|write-output|write-host)\b|(?:--help|--version|--dry-run|--listTests|--collect-only)\b|(?:&&|\|\||;)\s*(?:echo|true|exit|printf)\b/i.test(cmd)) return false;
  return !/(?:^|\n)(?:ℹ |# )?(?:tests|pass) 0\b|no tests (?:found|ran)|no test files/i.test(res.stdout || '');
}

/** 归一化路径（解析符号链接，Windows 下忽略大小写）用于 readFiles / 边界比较 */
function normPath(p) {
  let cur = path.resolve(String(p));
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync.native(cur);
      const full = tail.length ? path.join(real, ...tail.reverse()) : real;
      return process.platform === 'win32' ? full.toLowerCase() : full;
    } catch (e) {
      const parent = path.dirname(cur);
      if (parent === cur) { const abs = path.resolve(String(p)); return process.platform === 'win32' ? abs.toLowerCase() : abs; }
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isInsideRoot(p, rootDir) {
  const rel = path.relative(normPath(rootDir), normPath(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 执行一个工具。
 * @param {string} name
 * @param {object} args
 * @param {object} ctx { rootDir, confirm(async({name,args,preview,dangerous})=>bool) }
 * @returns {Promise<string>} 给模型看的执行结果文本
 */
async function executeTool(name, args, ctx = {}) {
  args = args && typeof args === 'object' ? args : {};
  const rootDir = ctx.rootDir || process.cwd();
  const resolve = p => path.resolve(rootDir, p || '.');
  const mode = ctx.mode || 'default';
  if (typeof ctx === 'object' && ctx) ctx._normPath = normPath;

  // 子 Agent 工具集限制
  if (Array.isArray(ctx.allowedTools) && ctx.allowedTools.length && !ctx.allowedTools.includes(name)) {
    return `⛔ 当前子 Agent 的工具集限制不包含 ${name}，已拒绝。可用工具：${ctx.allowedTools.join(', ')}`;
  }

  // 延迟加载工具：search_tools 只做检索与解锁（真正的工具列表由 Agent 在下一步请求时追加到末尾）
  if (name === 'search_tools') {
    if (typeof ctx.searchTools !== 'function') return '❌ 当前工具档位不支持动态解锁（search_tools 仅在 lazy 档可用；可设置 toolProfile:"full" 或 enabledTools 直接启用）。';
    try { return String(ctx.searchTools(args)); } catch (e) { return `❌ search_tools 出错: ${e && e.message ? e.message : e}`; }
  }

  // MCP 外部工具（mcp__server__tool）：计划模式禁止；默认模式先确认；自动模式直接执行
  if (String(name || '').startsWith('mcp__')) {
    if (mode === 'plan') {
      return `⛔ 当前是计划模式（plan），禁止调用外部 MCP 工具 ${name}。请仅用只读工具调研并输出实施计划；需要执行时请让用户用 /mod default 或 /mod auto 切回。`;
    }
    if (mode !== 'auto' && typeof ctx.confirm === 'function') {
      const preview = `调用外部 MCP 工具:\n${name}\n参数:\n${truncate(JSON.stringify(args, null, 2), 800)}`;
      const approved = await ctx.confirm({ name, args, preview, dangerous: true });
      if (!approved) return `❌ 用户拒绝了 MCP 工具调用（${name}），未执行。`;
    }
    if (ctx.signal?.aborted) return '⛔ 已取消，未执行。';
    if (!ctx.mcp || typeof ctx.mcp.call !== 'function') return `❌ MCP 未初始化，无法调用 ${name}`;
    try {
      return truncate(String(await ctx.mcp.call(name, args)));
    } catch (e) {
      return `❌ 调用 MCP 工具 ${name} 出错: ${e && e.message ? e.message : e}`;
    }
  }

  // ── Hooks：PreToolUse（可拦截） ──
  if (ctx.hooks && typeof ctx.hooks === 'object') {
    try {
      const pre = await runHooks(ctx.hooks, 'PreToolUse', { event: 'PreToolUse', tool_name: name, tool_input: args, cwd: rootDir });
      if (pre.blocked) return `⛔ ${name} 被 PreToolUse hook 拦截：${pre.reason}`;
    } catch (e) { /* hook 自身异常不影响工具执行 */ }
  }

  // ── 路径边界校验：默认限制在项目根目录内（allowOutside=true / boundary=off 可关闭） ──
  const boundaryOff = ctx.allowOutside === true || ctx.boundary === 'off' || ctx.boundary === false;
  const outsidePaths = [];
  if (!boundaryOff) {
    const checkP = (raw) => {
      if (raw == null || raw === '') return;
      const abs = resolve(raw);
      if (!isInsideRoot(abs, rootDir)) outsidePaths.push(abs);
    };
    if (['read_file', 'write_file', 'edit_file', 'create_dir', 'read_image', 'ast_edit'].includes(name)) checkP(args.path);
    if (name === 'batch_edit') {
      for (const e of Array.isArray(args.edits) ? args.edits : []) if (e) checkP(e.path);
      for (const w of Array.isArray(args.writes) ? args.writes : []) if (w) checkP(w.path);
    }
    if ((name === 'run_shell' || name === 'run_build' || name === 'run_tests' || String(name).startsWith('git_')) && args.cwd) checkP(args.cwd);
  }

  // ── 细粒度权限规则：deny > allow > ask ──
  const perm = evaluatePermission(ctx.permissions || null, name, args, { rootDir });
  if (perm.action === 'deny') {
    return `⛔ 权限规则拒绝执行 ${name}（规则：${perm.rule.action}:${perm.rule.tool}${perm.rule.pattern ? '(' + perm.rule.pattern + ')' : ''}）。`;
  }
  if (outsidePaths.length && perm.action !== 'allow') {
    return `⛔ 路径越界：${outsidePaths[0]} 不在项目根目录 ${rootDir} 内，已阻止。如确需访问项目外路径，请在 config.json 设置 "allowOutsideProject": true，或添加权限规则如 allow:${name}(../*)。`;
  }

  // ── 先读后写：修改已存在文件前必须先 read_file ──
  if (ctx.requireReadBeforeWrite !== false && ctx.readFiles && typeof ctx.readFiles.has === 'function') {
    const unwritten = [];
    const needRead = (raw) => {
      if (raw == null || raw === '') return;
      const abs = resolve(raw);
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile() && !ctx.readFiles.has(normPath(abs))) unwritten.push(abs);
      } catch (e) { /* ignore */ }
    };
    if (name === 'write_file' || name === 'edit_file' || name === 'ast_edit') needRead(args.path);
    if (name === 'batch_edit') {
      for (const e of Array.isArray(args.edits) ? args.edits : []) if (e) needRead(e.path);
      for (const w of Array.isArray(args.writes) ? args.writes : []) if (w) needRead(w.path);
    }
    if (unwritten.length) return `❌ 先读后写：请先用 read_file 读取 ${unwritten[0]} 的最新内容，再进行修改（文件未改动）。`;
  }

  // 危险操作：计划模式一律拒绝；自动模式跳过确认（显式 ask 规则除外）；默认模式逐条确认
  const dangerous = DANGEROUS.has(name);
  if (mode === 'plan' && dangerous) {
    return `⛔ 当前是计划模式（plan），禁止执行 ${name}（不会修改任何文件或运行命令）。请仅用只读工具调研，并输出实施计划供用户确认；需要执行时请让用户用 /mod default 或 /mod auto 切回。`;
  }
  const acceptEdits = ctx.permissionMode === 'acceptEdits' && EDIT_TOOLS.has(name);
  const needAsk = perm.action === 'ask' || (dangerous && mode !== 'auto' && perm.action !== 'allow' && !acceptEdits);
  if (needAsk) {
    const preview = previewFor(name, args, rootDir);
    // 流程包含真实输入和提交，缺少确认回调时禁止默认放行。
    if (name === 'browser_flow' && typeof ctx.confirm !== 'function') return '⛔ 执行交互流程前需要显式确认。';
    let approved = true;
    if (typeof ctx.confirm === 'function') {
      const res = await ctx.confirm({ name, args, preview, dangerous, rule: perm.rule || null });
      const remember = res === 'allow_always' || res === 'remember' || !!(res && res.remember);
      approved = res === true || res === 'allow_always' || res === 'remember' || !!(res && res.approved);
      if (remember && approved) {
        try {
          const rule = rememberRule(name, args, { rootDir });
          if (ctx.configFile) persistRule(rule, ctx.configFile);
          if (ctx.permissions && typeof ctx.permissions === 'object') {
            if (!Array.isArray(ctx.permissions.allow)) ctx.permissions.allow = [];
            const plain = rule.replace(/^allow:/, '');
            if (!ctx.permissions.allow.includes(plain)) ctx.permissions.allow.push(plain);
          }
          if (typeof ctx.onRemember === 'function') ctx.onRemember(rule);
        } catch (e) { /* 持久化失败不影响本次放行 */ }
      }
    }
    if (!approved) return `❌ 用户拒绝了该操作（${name}），未执行。请换个方案或询问用户。`;
  }

  if (ctx.signal?.aborted) return '⛔ 已取消，未执行。';
  // 修改文件前自动备份原始未改动版本（每个文件只备份一次，/rollback 可回滚）
  const backup = (p) => {
    if (ctx.checkpoints && typeof ctx.checkpoints.snapshotFile === 'function') { try { ctx.checkpoints.snapshotFile(p); } catch (e) { /* ignore */ } }
    if (!ctx.backupSession) return '';
    try {
      const r = ensureBackup(ctx.backupSession, p);
      return r && r.existed ? '（原文件已备份，/rollback 可回滚）' : '（新文件已登记，/rollback 可删除）';
    } catch (e) { return ''; }
  };

  // 记录文件改动 diff（供会话界面内联显示）
  const recordDiff = (p, oldText, newText) => {
    if (!ctx || !Array.isArray(ctx._diffs)) return;
    try {
      const oldS = String(oldText == null ? '' : oldText).replace(/\r\n/g, '\n');
      const newS = String(newText == null ? '' : newText).replace(/\r\n/g, '\n');
      if (oldS === newS) return;
      const label = path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p);
      const diff = unifiedDiff(oldS, newS, { label, maxLines: 400 });
      if (diff) ctx._diffs.push({ path: label, diff, absPath: p, oldText: oldS, newText: newS });
    } catch (e) { /* 记录 diff 失败不影响主流程 */ }
  };
  const readOld = (p) => { try { return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : ''; } catch (e) { return ''; } };

  let resultText;
  try {
    resultText = await (async () => {
    switch (name) {
      case 'read_file': {
        const p = resolve(args.path);
        const stat = fs.statSync(p);
        if (stat.size > MAX_READ_BYTES) return `文件过大(${stat.size} 字节)，请用 offset/limit 分段读取或用 grep。`;
        const text = fs.readFileSync(p, 'utf-8');
        if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(normPath(p));
        let lines = text.split('\n');
        const offset = args.offset && args.offset > 0 ? args.offset - 1 : 0;
        const limit = args.limit && args.limit > 0 ? args.limit : 2000;
        lines = lines.slice(offset, offset + limit);
        const numbered = lines.map((l, i) => `${String(offset + i + 1).padStart(5)}  ${l}`).join('\n');
        return truncate(numbered);
      }
      case 'list_dir': {
        const p = resolve(args.path);
        const entries = fs.readdirSync(p, { withFileTypes: true });
        const lines = entries.map(e => (e.isDirectory() ? '📁 ' : '📄 ') + e.name);
        return lines.length ? lines.join('\n') : '(空目录)';
      }
      case 'glob': {
        const base = resolve(args.path);
        const re = globToRegExp(args.pattern);
        const files = walkFiles(base).filter(f => re.test(path.relative(base, f).replace(/\\/g, '/')));
        return files.length ? truncate(files.map(f => path.relative(base, f).replace(/\\/g, '/')).join('\n')) : '(无匹配文件)';
      }
      case 'grep': {
        const base = resolve(args.path);
        let files;
        const st = fs.existsSync(base) ? fs.statSync(base) : null;
        if (st && st.isFile()) files = [base];
        else {
          files = walkFiles(base);
          if (args.glob) { const g = globToRegExp(args.glob); files = files.filter(f => g.test(path.basename(f))); }
        }
        const re = new RegExp(args.pattern);
        const hits = [];
        for (const f of files) {
          let content;
          try { content = fs.readFileSync(f, 'utf-8'); } catch (e) { continue; }
          const ls = content.split('\n');
          for (let i = 0; i < ls.length; i++) {
            if (re.test(ls[i])) {
              hits.push(`${path.relative(base, f).replace(/\\/g, '/')}:${i + 1}: ${ls[i].trim().slice(0, 200)}`);
              if (hits.length >= 200) break;
            }
          }
          if (hits.length >= 200) break;
        }
        return hits.length ? truncate(hits.join('\n')) : '(无匹配)';
      }
      case 'write_file': {
        const p = resolve(args.path);
        const oldContent = readOld(p);
        if (fs.existsSync(p) && oldContent === String(args.content ?? ''))
          return '❌ 写入内容与原文相同，文件未改动。请核对目标差异，或说明为什么无需修改。';
        const note = backup(p);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, String(args.content ?? ''), 'utf-8');
        if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(normPath(p));
        recordDiff(p, oldContent, String(args.content ?? ''));
        return `✅ 已写入 ${p}（${String(args.content ?? '').length} 字符）${note}`;
      }
      case 'edit_file': {
        const p = resolve(args.path);
        const content = fs.readFileSync(p, 'utf-8');
        const oldStr = args.old_string == null ? '' : String(args.old_string);
        const newStr = String(args.new_string == null ? '' : args.new_string);
        let next = null;
        let how = '';
        if (oldStr) {
          const r = applyEdit(content, oldStr, newStr, { replaceAll: !!args.replace_all });
          if (!r.ok) {
            if (r.reason === 'ambiguous') return `❌ old_string 匹配到 ${r.count} 处（不唯一）。请提供更长的唯一片段，或设 replace_all=true。`;
            if (args.start_line) {
              next = replaceLines(content, args.start_line, args.end_line || args.start_line, newStr);
              if (next == null) return `❌ 未找到要替换的原文，行号 ${args.start_line} 也超出文件范围，文件未改动。请先 read_file 确认精确内容。`;
              how = `（按行 ${args.start_line}-${args.end_line || args.start_line} 替换）`;
            } else {
              return `❌ 未找到要替换的原文（精确与空白模糊匹配均失败），文件未改动。请先 read_file 确认精确内容，或传 start_line/end_line 按行替换。`;
            }
          } else {
            next = r.content;
            how = r.strategy === 'fuzzy' ? '（空白模糊匹配）' : (args.replace_all ? '（替换全部匹配）' : '');
          }
        } else if (args.start_line) {
          next = replaceLines(content, args.start_line, args.end_line || args.start_line, newStr);
          if (next == null) return `❌ 行号 ${args.start_line} 超出文件范围，文件未改动。`;
          how = `（按行 ${args.start_line}-${args.end_line || args.start_line} 替换）`;
        } else {
          return `❌ old_string 不能为空，文件未改动。`;
        }
        if (next === content)
          return '❌ 替换前后内容相同，文件未改动。请检查 old_string 和 new_string，按目标行为更正差异，不要重复原调用。';
        const note = backup(p);
        fs.writeFileSync(p, next, 'utf-8');
        if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(normPath(p));
        recordDiff(p, content, next);
        return `✅ 已编辑 ${p}${how}${note}`;
      }
      case 'batch_edit': {
        const edits = Array.isArray(args.edits) ? args.edits : [];
        const writes = Array.isArray(args.writes) ? args.writes : [];
        if (!edits.length && !writes.length) return '❌ batch_edit 需要 edits 或 writes 至少一项，未做任何改动。';
        // 1) 先在内存里按顺序应用全部改动并校验，任何一项失败则整体不落盘（原子）
        const mem = new Map();
        const order = [];
        for (let i = 0; i < writes.length; i++) {
          const w = writes[i] || {};
          if (!w.path) return `❌ writes[${i}] 缺少 path，全部未改动。`;
          const p = resolve(w.path);
          if (!mem.has(p)) order.push(p);
          mem.set(p, String(w.content ?? ''));
        }
        for (let i = 0; i < edits.length; i++) {
          const e = edits[i] || {};
          if (!e.path) return `❌ edits[${i}] 缺少 path，全部未改动。`;
          const p = resolve(e.path);
          if (!mem.has(p)) {
            if (!fs.existsSync(p)) return `❌ edits[${i}] 目标文件不存在: ${p}，全部未改动。`;
            mem.set(p, fs.readFileSync(p, 'utf-8'));
            order.push(p);
          }
          const content = mem.get(p);
          const oldStr = String(e.old_string == null ? '' : e.old_string);
          if (!oldStr) {
            if (e.start_line) {
              const n2 = replaceLines(content, e.start_line, e.end_line || e.start_line, String(e.new_string));
              if (n2 == null) return `❌ edits[${i}] 行号 ${e.start_line} 超出范围，全部未改动。`;
              mem.set(p, n2);
              continue;
            }
            return `❌ edits[${i}] old_string 为空，全部未改动。`;
          }
          const r = applyEdit(content, oldStr, String(e.new_string == null ? '' : e.new_string), { replaceAll: !!e.replace_all });
          if (!r.ok) {
            if (r.reason === 'ambiguous') return `❌ edits[${i}] 在 ${p} 匹配到 ${r.count} 处（不唯一），全部未改动。请提供更长的唯一片段，或设 replace_all=true。`;
            if (e.start_line) {
              const n2 = replaceLines(content, e.start_line, e.end_line || e.start_line, String(e.new_string));
              if (n2 == null) return `❌ edits[${i}] 在 ${p} 未找到原文，行号 ${e.start_line} 也超出范围，全部未改动。`;
              mem.set(p, n2);
              continue;
            }
            return `❌ edits[${i}] 在 ${p} 未找到要替换的原文，全部未改动。请先 read_file 确认精确内容。`;
          }
          mem.set(p, r.content);
        }
        // 2) 全部校验通过：备份原文件后统一写盘
        const oldContents = new Map(order.map(p=>[p,readOld(p)]));
        const changed = order.filter(p=>!fs.existsSync(p) || mem.get(p)!==oldContents.get(p));
        if (!changed.length) return '❌ 批量编辑前后内容相同，文件未改动。请核对替换目标，不要重复原调用。';
        for (const p of changed) {
          backup(p);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, mem.get(p), 'utf-8');
          if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(normPath(p));
          recordDiff(p, oldContents.get(p), mem.get(p));
        }
        return `✅ 批量编辑完成：${edits.length} 处替换、${writes.length} 次写入，涉及 ${changed.length} 个文件（原文件已自动备份，/rollback 可回滚）：\n` +
          changed.map(p => '  - ' + p).join('\n');
      }
      case 'create_dir': {
        const p = resolve(args.path);
        fs.mkdirSync(p, { recursive: true });
        return `✅ 已创建目录 ${p}`;
      }
      case 'run_shell': {
        const cwd = args.cwd ? resolve(args.cwd) : rootDir;
        const sbBlock = checkSandboxCommand(args.command, ctx);
        if (sbBlock) return sbBlock;
        const revision = ctx.currentRevision?.();
        const res = await runShellAsync(args.command, cwd, {
          timeoutMs: ctx.toolTimeoutMs || 120000,
          maxBuffer: 10 * 1024 * 1024,
          signal: ctx.signal,
          sandbox: ctx.sandbox,
          env: ctx.shellEnv
        });
        const kind = require('./task-state').shellCheckKind(args.command);
        if (kind && ctx.recordTestResult) ctx.recordTestResult({
          kind, revision, cwd, cmd: args.command.trim(), evidence: isCheckCommand(args.command, res),
          ok: res.code === 0 && !res.timedOut && !res.aborted, summary: summarizeRunSummary(res)
        });
        if (ctx.checkpoints && typeof ctx.checkpoints.recordCommand === 'function') { try { ctx.checkpoints.recordCommand(args.command, cwd, res.code); } catch (e) { /* ignore */ } }
        if (res.aborted) return '❌ 命令已被用户中断。';
        if (res.timedOut) {
          const partial = maskSecrets((res.stdout || '') + (res.stderr || ''));
          return truncate(`⏱ 命令执行超过 ${Math.round(res.timeoutMs / 1000)} 秒，已被终止。\n${partial || '(无输出)'}`);
        }
        if (res.code !== 0) {
          const so = maskSecrets((res.stdout || '') + (res.stderr || ''));
          return truncate(`命令退出码 ${res.code ?? '非0'}${res.signal ? ' 信号 ' + res.signal : ''}\n${so || res.error || ''}`);
        }
        return truncate(maskSecrets((res.stdout || '') + (res.stderr || '')) || '(无输出)');
      }
      case 'run_build': {
        const cwd = args.cwd ? resolve(args.cwd) : rootDir;
        const det = detectProjectCommands(cwd);
        const cmd = args.command ? String(args.command) : det.build;
        if (!cmd) return `❌ 未在 ${cwd} 的 package.json 中识别到 build / compile / typecheck 脚本，也未传入 command。请用 run_shell 执行具体构建命令，或传入 command 参数。`;
        const sbBlock = checkSandboxCommand(cmd, ctx);
        if (sbBlock) return sbBlock;
        const revision = ctx.currentRevision?.();
        const res = await runShellAsync(cmd, cwd, { timeoutMs: ctx.toolTimeoutMs || 300000, maxBuffer: 10 * 1024 * 1024, signal: ctx.signal, sandbox: ctx.sandbox, env: ctx.shellEnv });
        const outText = maskSecrets(formatRunResult('编译/构建', cmd, res));
        if (typeof ctx.recordTestResult === 'function') { try { ctx.recordTestResult({ revision, cwd, kind: 'build', evidence: isCheckCommand(cmd, res), ok: res.code === 0 && !res.timedOut && !res.aborted, cmd, summary: summarizeRunSummary(res) }); } catch (e) { /* ignore */ } }
        return outText;
      }
      case 'run_tests': {
        const cwd = args.cwd ? resolve(args.cwd) : rootDir;
        const det = detectProjectCommands(cwd);
        const full = !!args.full;
        const cmd = args.command ? String(args.command) : buildTestCommand(det, { target: args.target, full });
        if (!cmd) return `❌ 未在 ${cwd} 的 package.json 中识别到测试脚本，也未传入 command。请用 run_shell 执行测试命令，或传入 command 参数。`;
        const sbBlock = checkSandboxCommand(cmd, ctx);
        if (sbBlock) return sbBlock;
        const revision = ctx.currentRevision?.();
        const res = await runShellAsync(cmd, cwd, { timeoutMs: ctx.toolTimeoutMs || 600000, maxBuffer: 10 * 1024 * 1024, signal: ctx.signal, sandbox: ctx.sandbox, env: ctx.shellEnv });
        const outText = maskSecrets(formatRunResult(full ? '全量测试' : '测试', cmd, res));
        if (typeof ctx.recordTestResult === 'function') { try { ctx.recordTestResult({ revision, cwd, kind: 'test', evidence: isCheckCommand(cmd, res), ok: res.code === 0 && !res.timedOut && !res.aborted, cmd, summary: summarizeRunSummary(res) }); } catch (e) { /* ignore */ } }
        return outText;
      }
      case 'read_image': {
        const p = resolve(args.path);
        const m = media.readMediaFile(p);
        if (!m.ok) return `❌ ${m.error}`;
        if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(normPath(p));
        if (m.kind === 'video') return media.unsupportedText(m, '当前对话');
        if (m.kind === 'image') {
          // 终端支持内联图片协议（iTerm2 / Kitty / Sixel）且开启 inlineImages 时直接显示给用户
          if (ctx.inlineImages === true) {
            try { require('./term-image').displayImage(p, { out: ctx.imageOut || process.stderr }); } catch (e) { /* 纯展示层，失败忽略 */ }
          }
          // 保持旧格式（type: 'image'），兼容既有 agent 处理分支
          return JSON.stringify({ type: 'image', source: { type: 'base64', media_type: m.mime, data: m.data }, path: p });
        }
        return JSON.stringify({ type: 'media', kind: m.kind, name: m.name, source: { type: 'base64', media_type: m.mime, data: m.data }, path: p });
      }
      case 'load_skill': {
        const skill = findSkill(ctx.skills, args.name);
        // 复核记录边界：只允许读「技能根 / <技能目录> / SKILL.md」，
        // 越界或伪造的记录一律按「未找到」回报，不去碰文件系统
        if (!skill || !isSkillRecordSafe(skill)) {
          const total = (ctx.skills || []).length;
          return total === 0
            ? `当前没有发现任何本机技能，无法加载「${args.name}」。`
            : `未找到技能「${args.name}」（本机共 ${total} 个）。请核对系统提示「可用技能」列表里的名字，或让用户输入 /skills 查看。`;
        }
        const { body, description } = readSkillBody(skill);
        const head = `【技能 ${skill.name}｜目录 ${posixPath(skill.dir)}】` +
          (description ? `\n简介: ${description}` : '') +
          `\n（该目录内的脚本/资源：用 run_shell 并把 cwd 设为上述目录执行，或按相对路径 read_file 读取）\n\n`;
        return truncate(head + body);
      }
      default: {
        if (Array.isArray(ctx.customTools) && ctx.customTools.length) {
          const ct = await runCustomTool(ctx.customTools, name, args, ctx);
          if (ct != null) return ct;
        }
        const extra = await runExtraTool(name, args, ctx);
        return extra != null ? extra : `未知工具: ${name}`;
      }
    }
    })();
  } catch (err) {
    resultText = `❌ 执行 ${name} 出错: ${err && err.message ? err.message : err}`;
  }
  // 编辑后自动收集诊断（LSP）并回灌给模型
  if (typeof ctx.diagnostics === 'function' && ['write_file', 'edit_file', 'batch_edit', 'ast_edit', 'apply_patch', 'notebook_edit'].includes(name) && !/^[❌⛔]/.test(String(resultText))) {
    try {
      const diag = await ctx.diagnostics({ name, args, result: String(resultText) });
      if (diag) resultText = String(resultText) + '\n\n' + diag;
    } catch (e) { /* 诊断失败不影响主流程 */ }
  }
  // 编辑后自动质量检查：运行项目已配置的 lint / format（失败摘要 / 问题回灌给模型）
  if (EDIT_TOOLS.has(name) && !/^[❌⛔]/.test(String(resultText))) {
    try {
      const cfg = ctx.config || {};
      const files = editedFiles(name, args, rootDir);
      const q = await qualityGate.runQualityCheck(rootDir, files, {
        autoLint: cfg.autoLint !== false,
        autoFormat: cfg.autoFormat === true
      });
      if (q) resultText = String(resultText) + '\n\n' + q;
    } catch (e) { /* 自动检查失败不影响主流程 */ }
  }
  // ── Hooks：PostToolUse（可附带 additionalContext） ──
  if (ctx.hooks && typeof ctx.hooks === 'object') {
    try {
      const post = await runHooks(ctx.hooks, 'PostToolUse', { event: 'PostToolUse', tool_name: name, tool_input: args, tool_response: String(resultText).slice(0, 4000), cwd: rootDir });
      if (post.contexts && post.contexts.length) resultText += '\n' + post.contexts.join('\n');
    } catch (e) { /* ignore */ }
  }
  return resultText;
}

/** 软沙箱 / 沙箱模式下的危险命令拦截；返回拒绝文本或 null */
function checkSandboxCommand(command, ctx) {
  if (!ctx || !ctx.sandbox || ctx.sandbox.mode === 'off') return null;
  const r = isDangerousCommand(command);
  if (!r.dangerous) return null;
  return `⛔ 沙箱拦截：命令匹配危险模式（${r.pattern}），已拒绝执行。如确需执行，请让用户设置 sandbox 为 "off"。`;
}

/** 统一格式化构建 / 测试命令的结果（给模型看：明确通过与否 + 失败摘要 + 命令 + 输出） */
/** 测试 / 构建结果摘要（写入结构化任务状态，供验收闸门与压缩保留） */
function summarizeRunSummary(res) {
  if (!res) return '';
  if (res.aborted) return '已中断';
  if (res.timedOut) return '超时';
  if (res.code !== 0) return `失败（退出码 ${res.code}）`;
  return '通过';
}

function formatRunResult(label, cmd, res) {
  if (res.aborted) return '❌ 命令已被用户中断。';
  const out = truncate(((res.stdout || '') + (res.stderr || '')).trim());
  if (res.timedOut) {
    const sum = qualityGate.summarizeTestOutput(out);
    return `⏱ ${label}超过 ${Math.round(res.timeoutMs / 1000)} 秒，已被终止。\n$ ${cmd}\n${sum ? sum + '\n' : ''}${out || '(无输出)'}`;
  }
  if (res.code !== 0) {
    const sum = qualityGate.summarizeTestOutput(out);
    return `❌ ${label}失败（退出码 ${res.code ?? '非0'}${res.signal ? ' 信号 ' + res.signal : ''}）\n$ ${cmd}\n` +
      (sum ? sum + '\n【完整输出】\n' : '') + (out || res.error || '(无输出)');
  }
  return `✅ ${label}通过（退出码 0）\n$ ${cmd}\n${out || '(无输出)'}`;
}

module.exports = {
  TOOL_SCHEMAS,
  DANGEROUS,
  executeTool,
  previewFor,
  detectProjectCommands,
  buildTestCommand,
  formatRunResult,
  runShellAsync,
  checkSandboxCommand
};

/**
 * 细粒度权限规则：按工具 / 路径 / 命令设置 allow / deny / ask。
 *
 * 规则来源：
 *   1. config.json 的 permissions 字段：
 *        "permissions": { "allow": ["run_shell(npm test*)", "read_file"], "deny": ["run_shell(rm -rf*)"], "ask": [...] }
 *   2. 规则字符串格式：`[动作:]工具[ (匹配模式) ]`
 *        allow:run_shell(git status*)   deny:write_file(../*)   ask:run_shell            run_shell(npm *)  ← 省略动作默认 allow
 *   3. 会话中用户在确认框按 s（始终允许）会调用 rememberRule()，写回 config.json（"记住选择"）。
 *
 * 匹配对象（target）：
 *   - run_shell / run_build / run_tests：命令文本（args.command，或解析后的默认命令）
 *   - write_file / edit_file / read_file / batch_edit / read_image / create_dir / ast_edit：解析后的绝对路径 + 传入的相对路径（任一命中即可）
 *   - 其他工具 / MCP 工具：工具名
 * 优先级：deny > allow > ask；都没有命中时由调用方按「是否危险」决定（危险→询问，只读→放行）。
 */

const fs = require('fs');
const path = require('path');

const ACTIONS = ['allow', 'deny', 'ask'];

/**
 * 通配符转正则。
 * 默认按路径语义：单个 * 不跨 /，** 跨目录。
 * 命令类规则（run_shell / run_build / run_tests）传 { starMatchesAny: true }：
 * 命令里的 * 应该匹配任意字符（包括 /），例如 run_shell(rm -rf*) 能匹配 rm -rf /tmp。
 */
function globToRegExp(pattern, opts = {}) {
  const starMatchesAny = !!(opts && opts.starMatchesAny);
  let re = '';
  const p = String(pattern).replace(/\\/g, '/');
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') { re += '.*'; i++; }
      else re += starMatchesAny ? '.*' : '[^/]*';
    } else if (c === '?') re += '.';
    else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}

const COMMAND_TOOLS = new Set(['run_shell', 'run_build', 'run_tests']);

/** 解析单条规则字符串 → { action, tool, pattern } 或 null */
function parseRule(rule) {
  if (rule && typeof rule === 'object') {
    const tool = String(rule.tool || '').trim();
    if (!tool) return null;
    const action = ACTIONS.includes(String(rule.action || '').toLowerCase()) ? String(rule.action).toLowerCase() : 'allow';
    return { action, tool, pattern: rule.pattern ? String(rule.pattern) : null };
  }
  let s = String(rule == null ? '' : rule).trim();
  if (!s) return null;
  let action = 'allow';
  const mAct = s.match(/^(allow|deny|ask)\s*:\s*/i);
  if (mAct) { action = mAct[1].toLowerCase(); s = s.slice(mAct[0].length).trim(); }
  let tool = s;
  let pattern = null;
  const m = s.match(/^([A-Za-z0-9_:-]+)\s*\(([\s\S]*)\)$/);
  if (m) { tool = m[1]; pattern = m[2]; }
  if (!tool) return null;
  return { action, tool, pattern };
}

/** 把 config.permissions 归一化成规则数组（按 deny → allow → ask 顺序） */
function loadRules(config) {
  const out = [];
  let perms = config && config.permissions;
  // 也接受直接传入的 { allow, deny, ask } 对象（agent 的 ctx.permissions 即为此形态）
  if (!perms && config && typeof config === 'object' && (Array.isArray(config.allow) || Array.isArray(config.deny) || Array.isArray(config.ask))) perms = config;
  if (!perms || typeof perms !== 'object') return out;
  for (const action of ['deny', 'allow', 'ask']) {
    const list = Array.isArray(perms[action]) ? perms[action] : [];
    for (const item of list) {
      const r = typeof item === 'string' ? parseRule(`${action}:${item}`) : parseRule(Object.assign({ action }, item || {}));
      if (r) out.push(r);
    }
  }
  return out;
}

/** 一次工具调用的匹配目标列表 */
function targetsFor(name, args, ctx) {
  args = args || {};
  const rootDir = (ctx && ctx.rootDir) || process.cwd();
  const resolve = (p) => path.resolve(rootDir, String(p == null ? '.' : p));
  if (name === 'run_shell' || name === 'run_build' || name === 'run_tests') {
    const out = [];
    if (args.command) out.push(String(args.command));
    if (args.cwd) out.push(resolve(args.cwd));
    return out.length ? out : [''];
  }
  if (name === 'batch_edit') {
    const out = [];
    const groups = [];
    const add = (p) => {
      const abs = resolve(p);
      const g = [abs, String(p), path.relative(rootDir, abs).replace(/\\/g, '/')];
      for (const x of g) out.push(x);
      groups.push(g);
    };
    for (const e of Array.isArray(args.edits) ? args.edits : []) if (e && e.path) add(e.path);
    for (const w of Array.isArray(args.writes) ? args.writes : []) if (w && w.path) add(w.path);
    // 每个文件一组（不可枚举，保持 targetsFor 返回值仍是扁平数组）
    Object.defineProperty(out, 'groups', { value: groups, enumerable: false });
    return out;
  }
  if (['read_file', 'write_file', 'edit_file', 'create_dir', 'read_image', 'read_media', 'ast_edit'].includes(name)) {
    if (args.path == null) return [''];
    const abs = resolve(args.path);
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    return [abs, String(args.path), String(args.path).replace(/\\/g, '/'), rel];
  }
  return [String(name || '')];
}

function matchesRule(rule, name, targets) {
  // batch_edit 是批量写入，同时沿用 write_file / edit_file 的规则
  const aliases = name === 'batch_edit' ? ['batch_edit', 'write_file', 'edit_file'] : [name];
  if (rule.tool !== '*' && !aliases.includes(rule.tool)) {
    // 支持工具前缀通配：mcp__github__* / mcp__*
    if (rule.tool.endsWith('*') && name.startsWith(rule.tool.slice(0, -1))) { /* ok */ }
    else return false;
  }
  if (!rule.pattern) return true;
  const isCommand = COMMAND_TOOLS.has(rule.tool) || (rule.tool === '*' && COMMAND_TOOLS.has(name));
  let re;
  try { re = globToRegExp(rule.pattern, { starMatchesAny: isCommand }); } catch (e) { return false; }
  const hit = (t) => re.test(String(t).replace(/\\/g, '/'));
  // batch_edit 的 allow 规则必须覆盖批次里的每个文件（任一文件未授权就不放行）；
  // deny / ask 仍是任一目标命中即生效
  if (rule.action === 'allow' && name === 'batch_edit' && Array.isArray(targets.groups)) {
    return targets.groups.length > 0 && targets.groups.every(g => g.some(hit));
  }
  return targets.some(hit);
}

/**
 * 评估权限。
 * @returns {{action:'allow'|'deny'|'ask'|null, rule:object|null}}
 */
function evaluatePermission(config, name, args, ctx) {
  const rules = Array.isArray(config) ? config : loadRules(config);
  const targets = targetsFor(name, args, ctx);
  for (const want of ['deny', 'allow', 'ask']) {
    for (const rule of rules) {
      if (rule.action !== want) continue;
      if (matchesRule(rule, name, targets)) return { action: want, rule };
    }
  }
  return { action: null, rule: null };
}

/** 为「始终允许」生成一条可复用的规则字符串 */
function rememberRule(name, args, ctx) {
  args = args || {};
  const rootDir = (ctx && ctx.rootDir) || process.cwd();
  if (name === 'run_shell' && args.command) {
    const parts = String(args.command).trim().split(/\s+/);
    const prefix = parts.slice(0, Math.min(2, parts.length)).join(' ');
    return `run_shell(${prefix}*)`;
  }
  if (['write_file', 'edit_file', 'ast_edit', 'create_dir'].includes(name) && args.path) {
    const abs = path.resolve(rootDir, String(args.path));
    const dir = path.dirname(abs).replace(/\\/g, '/');
    return `${name}(${dir}/*)`;
  }
  if (name === 'batch_edit' && (Array.isArray(args.edits) || Array.isArray(args.writes))) {
    return `${name}(*)`;
  }
  return String(name);
}

/** 把「始终允许」规则追加写回 config.json（去重） */
function persistRule(rule, configFile) {
  const file = configFile || path.join(require('os').homedir(), '.api-usage-tracker', 'config.json');
  let cfg = {};
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    // 文件不存在是正常情况（首次写入）；其他读取失败（权限 / IO）不能当成空配置写回，否则会清空用户的 API Key 等配置
    if (!e || e.code !== 'ENOENT') throw e;
  }
  if (raw !== undefined) {
    try {
      cfg = JSON.parse(raw);
    } catch (e) {
      throw new Error(`配置文件 ${file} 解析失败，已取消写入权限规则以避免覆盖现有配置：${e.message}`);
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error(`配置文件 ${file} 内容格式异常，已取消写入权限规则以避免覆盖现有配置`);
    }
  }
  if (!cfg.permissions || typeof cfg.permissions !== 'object') cfg.permissions = {};
  if (!Array.isArray(cfg.permissions.allow)) cfg.permissions.allow = [];
  if (!cfg.permissions.allow.includes(rule)) cfg.permissions.allow.push(rule);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg.permissions.allow;
}

module.exports = { parseRule, loadRules, targetsFor, evaluatePermission, rememberRule, persistRule, globToRegExp };

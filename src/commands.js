/**
 * 用户自定义斜杠命令：把 Markdown 文件变成 /xxx 命令。
 *   - 项目：<root>/.apicode/commands/*.md
 *   - 用户：~/.api-usage-tracker/commands/*.md
 *
 * frontmatter：description、argument-hint、model（可选）
 * 正文中的 $ARGUMENTS 替换为全部参数，$1..$9 替换为按空格切分的第 n 个参数。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseFrontmatter } = require('./subagents');

function userCommandsDir() {
  return path.join(os.homedir(), '.api-usage-tracker', 'commands');
}

function loadCustomCommands(rootDir, opts = {}) {
  const dirs = [
    { dir: path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'commands'), scope: 'project' },
    { dir: opts.userDir || userCommandsDir(), scope: 'user' }
  ];
  const map = new Map();
  for (const { dir, scope } of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.md')); } catch (e) { continue; }
    for (const f of files.sort()) {
      let raw;
      try { raw = fs.readFileSync(path.join(dir, f), 'utf-8'); } catch (e) { continue; }
      const { meta, body } = parseFrontmatter(raw);
      const name = String(meta.name || path.basename(f, '.md')).replace(/^\/+/, '').trim();
      if (!name) continue;
      map.set(name, {
        name,
        command: '/' + name,
        description: String(meta.description || body.split('\n').find(l => l.trim()) || name).trim(),
        argumentHint: meta['argument-hint'] ? String(meta['argument-hint']) : '',
        model: meta.model ? String(meta.model) : null,
        body,
        file: path.join(dir, f),
        scope
      });
    }
  }
  return Array.from(map.values());
}

function getCustomCommand(name, rootDir, opts = {}) {
  const key = String(name || '').replace(/^\/+/, '').trim();
  return loadCustomCommands(rootDir, opts).find(c => c.name === key) || null;
}

/** 展开命令模板：$ARGUMENTS / $1..$9 */
function expandCommand(cmd, rawArgs) {
  const argsStr = String(rawArgs == null ? '' : rawArgs).trim();
  const parts = argsStr ? argsStr.split(/\s+/) : [];
  let out = String((cmd && cmd.body) || '');
  out = out.replace(/\$ARGUMENTS/g, argsStr);
  out = out.replace(/\$(\d)/g, (_, d) => parts[Number(d) - 1] !== undefined ? parts[Number(d) - 1] : '');
  return out.trim();
}

/** 是否为自定义命令（以 / 开头且不是内置命令） */
function isCustomCommand(input, rootDir, builtinNames = [], opts = {}) {
  const s = String(input || '').trim();
  if (!s.startsWith('/')) return null;
  const name = s.slice(1).split(/\s+/)[0];
  if (!name || builtinNames.includes(name)) return null;
  return getCustomCommand(name, rootDir, opts);
}

module.exports = { loadCustomCommands, getCustomCommand, expandCommand, isCustomCommand, userCommandsDir };

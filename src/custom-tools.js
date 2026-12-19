/**
 * 用户自定义工具：在项目的 .apicode/tools/*.js（或 ~/.api-usage-tracker/tools/*.js）里
 * 写 CommonJS 模块，导出单个工具定义或数组：
 *
 *   module.exports = {
 *     name: 'deploy_check',
 *     description: '检查部署清单',
 *     parameters: { type: 'object', properties: { env: { type: 'string' } }, required: ['env'] },
 *     dangerous: false,
 *     run: async (args, ctx) => '结果文本'   // 也可返回 Promise<string>
 *   };
 *
 * 工具名会加上 "custom_" 前缀以避免与内置工具冲突；加载失败的文件会被跳过。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

function userToolsDir() {
  return path.join(os.homedir(), '.api-usage-tracker', 'tools');
}

function normalizeDef(def, file, scope) {
  if (!def || typeof def !== 'object') return null;
  const rawName = String(def.name || '').trim();
  if (!rawName) return null;
  const name = rawName.startsWith('custom_') ? rawName : 'custom_' + rawName.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (typeof def.run !== 'function' && typeof def.execute !== 'function' && typeof def.handler !== 'function') return null;
  return {
    name,
    description: String(def.description || `自定义工具 ${name}`),
    parameters: def.parameters && typeof def.parameters === 'object' ? def.parameters : { type: 'object', properties: {} },
    dangerous: def.dangerous === true,
    run: def.run || def.execute || def.handler,
    file,
    scope: scope || 'project'
  };
}

function loadCustomTools(rootDir, opts = {}) {
  const dirs = [
    { dir: path.join(path.resolve(rootDir || process.cwd()), '.apicode', 'tools'), scope: 'project' },
    { dir: opts.userDir || userToolsDir(), scope: 'user' }
  ];
  const map = new Map();
  for (const { dir, scope } of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.js') || f.endsWith('.cjs')); } catch (e) { continue; }
    for (const f of files.sort()) {
      const full = path.join(dir, f);
      try {
        delete require.cache[require.resolve(full)];
        const mod = require(full);
        const list = Array.isArray(mod) ? mod : (mod && Array.isArray(mod.tools) ? mod.tools : [mod]);
        for (const d of list) {
          const def = normalizeDef(d, full, scope);
          if (def) map.set(def.name, def);
        }
      } catch (e) { /* 加载失败跳过 */ }
    }
  }
  // 插件（~/.api-usage-tracker/plugins 与 <root>/.apicode/plugins）导出的工具
  try {
    for (const p of require('./marketplace').loadPlugins(rootDir)) {
      for (const d of p.tools || []) {
        const def = normalizeDef(d, p.dir, 'plugin:' + p.name);
        if (def) map.set(def.name, def);
      }
    }
  } catch (e) { /* 插件加载失败不影响内置工具 */ }
  return Array.from(map.values());
}

function customToolSchemas(tools) {
  return (tools || []).map(t => ({ name: t.name, description: t.description, parameters: t.parameters }));
}

async function runCustomTool(tools, name, args, ctx) {
  const t = (tools || []).find(x => x.name === name);
  if (!t) return null;
  const res = await t.run(args || {}, ctx || {});
  return res == null ? '' : (typeof res === 'string' ? res : JSON.stringify(res));
}

module.exports = { loadCustomTools, customToolSchemas, runCustomTool, normalizeDef, userToolsDir };

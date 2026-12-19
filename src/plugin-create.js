/**
 * apicode 插件 / 技能脚手架：在 CLI、REPL /create 与 Hub「创建」面板中共用。
 *
 *   scaffoldPlugin(dir, { name, type, template, description, author, force })
 *     → 生成 apicode-plugin.json + index.js + README.md（插件）
 *       或 SKILL.md + README.md（技能）
 *
 * 生成的插件默认可用：导出一个工具（custom_<name> 的简化版）与一个斜杠命令 /<name>。
 */

const fs = require('fs');
const path = require('path');

const TEMPLATES = [
  { id: 'tool', label: '工具 + 命令', desc: '导出一个模型工具和一个斜杠命令（推荐）' },
  { id: 'command', label: '仅斜杠命令', desc: '只导出 REPL 里的 /<名称> 命令' },
  { id: 'hook', label: 'Hook 示例', desc: 'PreToolUse 钩子骨架，可拦截 / 记录工具调用' }
];

const SKILL_TEMPLATE = `---
name: {{name}}
description: {{description}}
---

# {{name}}

{{description}}

## 使用说明

当用户提出相关需求时，按以下步骤执行：

1. 明确输入与目标
2. 执行具体步骤（在此补充你的技能指令）
3. 输出结果并检查
`;

function normalizeName(raw) {
  let n = String(raw == null ? '' : raw).trim().toLowerCase();
  n = n.replace(/\s+/g, '-').replace(/[^a-z0-9._-]/g, '').replace(/^[-._]+/, '').replace(/[-._]+$/, '');
  return n;
}

function validateName(name) {
  const n = String(name || '');
  if (!/^[a-z0-9][a-z0-9._-]{1,40}$/i.test(n)) return '名称只能包含字母、数字、点、下划线、连字符（2-41 个字符）';
  return '';
}

function toolId(name) {
  const id = normalizeName(name).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return id || 'my_plugin';
}

function manifestFor(opts) {
  const name = opts.name;
  const desc = opts.description || '';
  return {
    name,
    version: opts.version || '0.1.0',
    description: desc,
    author: opts.author || '',
    tags: Array.isArray(opts.tags) ? opts.tags : [],
    main: 'index.js',
    hooks: opts.template === 'hook' ? { PreToolUse: ['PreToolUse'] } : {}
  };
}

function indexJsFor(opts) {
  const name = opts.name;
  const desc = opts.description || ('插件 ' + name);
  const tid = toolId(name);
  const template = opts.template || 'tool';
  if (template === 'command') {
    return `/**
 * apicode 插件 ${name}
 * ${desc}
 *
 * 导出 commands：REPL 里的斜杠命令 /${name}，run(args, ctx) 返回要打印的文本。
 */
module.exports = {
  tools: [],
  commands: [
    {
      name: '/${name}',
      description: ${JSON.stringify(desc)},
      run: async (args, ctx) => \`[${name}] \${args || '（无参数）'} · 工作目录 \${(ctx && ctx.rootDir) || process.cwd()}\`
    }
  ]
};
`;
  }
  if (template === 'hook') {
    return `/**
 * apicode 插件 ${name}
 * ${desc}
 *
 * hooks.PreToolUse：每次工具调用前触发，可返回 { block: true, reason } 拦截。
 * 可用事件见文档：PreToolUse / PostToolUse / UserPromptSubmit / Stop / SessionStart / SessionEnd 等。
 */
module.exports = {
  tools: [],
  commands: [],
  hooks: {
    PreToolUse: async (payload, ctx) => {
      // payload: { tool, args, ... }；返回 undefined 表示放行
      return undefined;
    }
  }
};
`;
  }
  return `/**
 * apicode 插件 ${name}
 * ${desc}
 *
 * 导出 { tools, commands }：
 *   tools    —— 会以 custom_<name> 的名字注册给模型（parameters 为 JSON Schema）
 *   commands —— REPL 里的斜杠命令 /<name>，run(args, ctx) 返回要打印的文本
 */
module.exports = {
  tools: [
    {
      name: '${tid}',
      description: ${JSON.stringify(desc)},
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: '输入内容' }
        },
        required: []
      },
      dangerous: false,
      run: async (args, ctx) => {
        const input = (args && args.input) || '';
        return \`[${name}] 输入：\${input || '（空）'} · 工作目录 \${(ctx && ctx.rootDir) || process.cwd()}\`;
      }
    }
  ],
  commands: [
    {
      name: '/${name}',
      description: ${JSON.stringify(desc)},
      run: async (args, ctx) => \`[${name}] \${args || '（无参数）'}\`
    }
  ]
};
`;
}

function readmeFor(opts) {
  const typeLabel = opts.type === 'skill' ? '技能' : '插件';
  const dirHint = opts.type === 'skill' ? 'SKILL.md' : 'index.js';
  return `# ${opts.name}

${opts.description || typeLabel + ' ' + opts.name}

- 类型：${typeLabel}
- 版本：${opts.version || '0.1.0'}

## 开发与使用

- 编辑 \`${dirHint}\` 实现功能
- 仅自己使用：\`apicode plugin install ${opts.dir}\`（或 REPL 里 \`/publish\` 选择「自己使用」）
- 发布到插件市场：\`apicode hub publish ${opts.dir}\`（或 REPL 里 \`/publish\`，或 \`/hub\` 点击「发布」）
`;
}

/**
 * 在 dir 创建插件 / 技能骨架。
 * @param {string} dir 目标目录（默认 ./<name>）
 * @param {{name:string, type?:string, template?:string, description?:string, author?:string, force?:boolean, version?:string}} opts
 */
function scaffoldPlugin(dir, opts = {}) {
  const type = opts.type === 'skill' ? 'skill' : 'plugin';
  let template = type === 'skill' ? 'skill' : (opts.template || 'tool');
  if (type === 'plugin' && !TEMPLATES.some(t => t.id === template)) template = 'tool';
  const name = normalizeName(opts.name);
  const bad = validateName(name);
  if (bad) return { ok: false, error: '名称不合法：' + bad };
  const abs = path.resolve(String(dir || name));
  if (fs.existsSync(abs)) {
    let entries = [];
    try { entries = fs.readdirSync(abs); } catch (e) { entries = []; }
    if (entries.length && !opts.force) return { ok: false, error: '目录已存在且非空：' + abs + '（加 --force 覆盖骨架文件）' };
    if (!fs.statSync(abs).isDirectory()) return { ok: false, error: '目标路径不是目录：' + abs };
  }
  const description = String(opts.description || '').replace(/\s+/g, ' ').trim() || (type === 'skill' ? '技能 ' + name : '插件 ' + name);
  const ctx = { name, type, template, description, author: String(opts.author || ''), dir: abs, version: opts.version || '0.1.0' };
  const files = [];
  try {
    fs.mkdirSync(abs, { recursive: true });
    if (type === 'skill') {
      const skill = SKILL_TEMPLATE.replace(/\{\{name\}\}/g, name).replace(/\{\{description\}\}/g, description);
      fs.writeFileSync(path.join(abs, 'SKILL.md'), skill, 'utf8');
      files.push('SKILL.md');
    } else {
      fs.writeFileSync(path.join(abs, 'apicode-plugin.json'), JSON.stringify(manifestFor(ctx), null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(abs, 'index.js'), indexJsFor(ctx), 'utf8');
      files.push('apicode-plugin.json', 'index.js');
    }
    fs.writeFileSync(path.join(abs, 'README.md'), readmeFor(ctx), 'utf8');
    files.push('README.md');
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
  return { ok: true, dir: abs, name, type, template, description, files };
}

/** 给 Agent 的后续指令：创建骨架后回到聊天区继续制作 */
function agentPromptFor(created, userRequest) {
  const kind = created.type === 'skill' ? '技能' : '插件';
  const req = String(userRequest || '').trim();
  return [
    `我在 ${created.dir} 创建了${kind}骨架「${created.name}」（${created.files.join('、')}）。`,
    req ? `请按下面的需求编写/补全这个${kind}：${req}` : `请先查看骨架文件，然后告诉我需要实现什么功能，并帮我编写这个${kind}。`,
    `要求：只修改 ${created.dir} 目录内的文件；遵循 apicode 插件规范（apicode-plugin.json 清单 + index.js 导出 tools/commands/hooks，技能为 SKILL.md）；完成后运行 node -e 检查语法，并告诉我可以输入 /publish 发布到插件市场或安装给自己使用。`
  ].join('\n');
}

module.exports = { TEMPLATES, normalizeName, validateName, toolId, scaffoldPlugin, agentPromptFor, indexJsFor, manifestFor };

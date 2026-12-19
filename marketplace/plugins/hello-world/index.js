/**
 * apicode 插件示例（marketplace/plugins/hello-world）
 * 导出 { tools, commands }：
 *   tools    —— 会以 custom_<name> 的名字注册给模型（parameters 为 JSON Schema）
 *   commands —— REPL 里的斜杠命令 /<name>，run(args, ctx) 返回要打印的文本
 */
module.exports = {
  tools: [
    {
      name: 'hello',
      description: '向指定的人打招呼（示例工具）',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '名字（默认 world）' } },
        required: []
      },
      dangerous: false,
      run: async (args) => `Hello, ${(args && args.name) || 'world'}!`
    }
  ],
  commands: [
    {
      name: '/hello',
      description: '示例插件命令：打印问候语',
      run: async (args, ctx) => `👋 Hello${args ? ', ' + args : ''}！来自插件 hello-world（工作目录 ${ctx && ctx.rootDir ? ctx.rootDir : process.cwd()}）`
    }
  ]
};

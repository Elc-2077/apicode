# apicode 插件市场

这是 apicode 的官方插件 / 技能市场，直接托管在本仓库的 `marketplace/` 目录里。由社区开发者维护：**提交插件只需要改 `marketplace/` 下的文件，不会碰 agent 本体**，PR 通过校验后合并即可在 CLI 里直接下载使用。

## 目录结构

```
marketplace/
├── index.json                       市场目录索引（CLI 读取的唯一入口）
├── plugins/<name>/
│   ├── apicode-plugin.json          插件清单 { name, version, description, main, hooks }
│   ├── index.js                     入口模块：module.exports = { tools, commands }
│   └── ...                          其他文件（README、辅助模块等）
└── skills/<name>/
    ├── SKILL.md                     技能说明（frontmatter 带 name / description）
    └── ...
```

## 在 CLI 里使用市场

```bash
apicode -hub                        # 直接进入交互式 Hub（浏览 / 搜索 / 下载 / 上传）
apicode hub list                    # 列出市场里的插件和技能
apicode hub search <关键字>          # 搜索
apicode hub install hello-world     # 从市场下载并安装（--global 装到全局）
apicode hub remove hello-world      # 卸载
apicode hub publish ./my-plugin     # 把自己做的插件/技能提交到本市场（自动开 PR）
```

在 REPL 里：

- `/hub` —— 用底部选择面板浏览、搜索、下载、安装、卸载（等同于 `apicode -hub` 的市场入口）
- `/plugin` —— 选择要加载（启用）的插件；也支持 `/plugin install <名称>`、`/plugin enable|disable <名称>`、`/plugin remove <名称>`、`/plugin publish <目录>`
- `apicode plugin install marketplace:<name>` / `apicode skill install marketplace:<name>` 也可以直接按名称从市场安装

## 插件能做什么

`index.js` 导出：

```js
module.exports = {
  tools: [{
    name: 'hello',                       // 注册为 custom_hello 给模型调用
    description: '...',
    parameters: { type: 'object', properties: { name: { type: 'string' } } },
    dangerous: false,
    run: async (args, ctx) => '结果文本'
  }],
  commands: [{
    name: '/hello',                      // REPL 斜杠命令
    description: '...',
    run: async (args, ctx) => '要打印的文本'
  }]
};
```

`apicode-plugin.json` 里还可以写 `hooks`（`PreToolUse` / `PostToolUse` / `SessionStart` / `SessionEnd` / `PreCompact` / `SubagentStop` 等），格式与 apicode 的 hooks 配置一致。

## 上传自己的插件

1. 在本地新建目录，写好 `apicode-plugin.json` 和 `index.js`（或技能的 `SKILL.md`）。
2. 运行：

   ```bash
   apicode hub publish ./my-plugin            # 创建分支 + 自动开 PR，只改 marketplace/
   apicode hub publish ./my-plugin --direct   # 有写权限时直接提交到 main
   ```

   Token 取自 `GITHUB_TOKEN` / `GH_TOKEN` 环境变量，或 `~/.api-usage-tracker/github-token` 文件（需要 `public_repo` 权限）。
3. 仓库的 **Marketplace** 工作流会自动校验（`scripts/validate-marketplace.js`）并检查 PR 是否只修改了 `marketplace/` 下的文件；通过后合并即上架。
4. 也可以手动 Fork 本仓库，把目录放到 `marketplace/plugins/<name>/`（或 `skills/<name>/`），在 `marketplace/index.json` 里登记条目后提 PR。

详细规范见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

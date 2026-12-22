# apicode 插件市场

这是 apicode 的官方插件 / 技能市场，直接托管在本仓库的 `marketplace/` 目录里。由社区开发者维护：**提交插件只需要改 `marketplace/` 下的文件，不会碰 agent 本体**，PR 通过校验后合并即可在 CLI 里直接下载使用。

## 目录结构

```
marketplace/
├── index.json                       市场目录索引（CLI 读取的唯一入口，每条带 integrity 哈希白名单）
├── trusted-keys.json                受信任的发布者公钥（Ed25519，keyId → publicKey）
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

### 安装前校验与确认

- **完整性（强制）**：`index.json` 每个条目都带逐文件 `integrity: { "<相对路径>": "sha256-<base64>" }`。安装时逐个文件比对 SHA-256，哈希不匹配直接拒绝安装；旧条目缺少 `integrity` 默认也拒绝，只有显式 `--allow-unverified` 才放行。
- **发布者签名（可选）**：条目可带 `signature: { alg: "ed25519", keyId, value }`。只有登记在受信任公钥里的 `keyId` 才会被接受，签名无效或密钥未知一律拒绝；`--require-signature` 可强制要求签名。
- **安装前确认**：下载并校验完成后，CLI / Hub 会先展示目标目录、文件新增 / 修改 / 不变状态、完整性校验结果与签名状态，确认后才写入磁盘；取消则不落盘。
- 受信任公钥来源：`marketplace/trusted-keys.json`、`~/.api-usage-tracker/trusted-keys.json`、配置项 `marketplaceTrustedKeys`、环境变量 `APICODE_MARKETPLACE_TRUSTED_KEYS` 或 `apicode hub install --trusted-keys <file>`。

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

   Token 取自 `GITHUB_TOKEN` / `GH_TOKEN` 环境变量，或 `~/.api-usage-tracker/github-token` 文件（需要 `public_repo` 权限）。发布时会自动计算每个文件的 `integrity` 哈希并写入 `index.json`；如需发布者签名，设置 `APICODE_SIGNING_KEY`（PEM 私钥内容或文件路径）与 `APICODE_SIGNING_KEY_ID`，并把对应公钥登记到 `marketplace/trusted-keys.json`。
3. 仓库的 **Marketplace** 工作流会自动校验（`scripts/validate-marketplace.js`）：条目必须有与磁盘文件一致的 `integrity`，带 `signature` 时必须能由 `trusted-keys.json` 验证；同时检查 PR 是否只修改了 `marketplace/` 下的文件。通过后合并即上架。
4. 也可以手动 Fork 本仓库，把目录放到 `marketplace/plugins/<name>/`（或 `skills/<name>/`），在 `marketplace/index.json` 里登记条目（含 `integrity`，生成方法见 [CONTRIBUTING.md](./CONTRIBUTING.md)）后提 PR。

详细规范见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

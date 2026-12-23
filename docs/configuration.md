#  配置

配置文件存储在 `~/.apicode/config.json`（API Key 写入时自动用 AES-256-GCM 加密为 `enc:v1:...`，读取时透明解密；可用环境变量 `APICODE_CONFIG_KEY` 指定主密钥）。老用户已有 `~/.api-usage-tracker/config.json` 时自动兼容继续读取；运行 `apicode migrate-home` 可安全迁移到 `~/.apicode`（`--dry-run` 先预览）；也可用 `APICODE_HOME` 指定其他数据目录。下文所有数据目录路径（`~/.api-usage-tracker/...`）均指该目录，默认即 `~/.apicode/...`

支持多个 API 配置：

```json
{
  "apis": [
    {
      "name": "OpenAI",
      "type": "openai",
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "sk-..."
    },
    {
      "name": "Claude",
      "type": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "apiKey": "sk-ant-..."
    }
  ]
}
```

### 常用配置字段

| 字段 | 说明 |
| --- | --- |
| `apis` / `lastApi` | 多 API 配置列表与上次使用的配置 |
| `model` / `reasoningEffort` / `style` / `mode` | 默认模型、思考强度、风格、运行模式 |
| `permissionMode` | 权限分级：`default` / `acceptEdits` / `plan` / `bypassPermissions` |
| `toolProfile` | 工具配置档：`core`（默认，仅 9 个核心工具：read_file / list_dir / glob / grep / write_file / edit_file / run_shell / task / todo_write）或 `full`（全部内置工具）；也可用环境变量 `APICODE_TOOL_PROFILE` |
| `enabledTools` | 在 core 档基础上按需启用的工具组或工具名，如 `["git", "web", "browser", "computer", "media", "code", "quality", "batch", "subagents", "memory"]`；MCP / 自定义插件工具始终可用 |
| `autoUpdate` | 启动时检查更新并提示（默认 `true`，只提示不安装）；`false` 关闭检查 |
| `autoUpdateInstall` | 设为 `true` 才允许后台自动下载并安装更新（默认 `false`，推荐用 `apicode update` 手动更新） |
| `sandbox` | shell 沙箱：`off` / `soft` / `on` / `auto`（Linux bubblewrap、macOS seatbelt、Windows AppContainer 文件系统级隔离） |
| `sandboxNetwork` | 沙箱是否允许网络（默认 `false`）：Linux bwrap 默认加 `--unshare-net`、macOS seatbelt 默认 `(deny network*)`、Windows AppContainer 不授予 internetClient；设为 `true` 放开 |
| `sandboxFsIsolation` | 设为 `false` 时 Windows 退回仅 Job Object 沙箱（`win-job`，不做文件系统隔离）；默认 `true` |
| `protocol` | OpenAI 协议：`chat`（默认）或 `responses` |
| `budgetUSD` / `maxCostUSD` | 费用预算上限（美元） |
| `vim` | 启动时是否启用 vim 模式 |
| `lsp` | LSP 语言服务器配置（`lsp.servers` 显式指定；缺省按项目语言自动探测已安装的默认服务器；`lsp.autoInstall: true` 自动安装，`lsp.auto: false` 关闭自动探测） |
| `routing` | 自动模型路由：`{ enabled, simple, default, complex, rules: [{ pattern, model }], longChars }` |
| `promptCaching` / `forcePromptCacheKey` | 提示缓存开关；`forcePromptCacheKey: true` 对非官方兼容网关也发送 `prompt_cache_key` |
| `autoMemory` | 是否自动从用户消息提取并写入记忆（默认开启，`false` 关闭） |
| `inlineImages` | 设为 `true` 时 `read_image` 在支持的终端（iTerm2 / Kitty / Sixel）内联显示图片 |
| `audio` | 音频转写配置：`{ baseUrl, apiKey, model, language }`（缺省回退主配置的 baseUrl / apiKey） |
| `marketplaceIndex` | 插件市场索引 URL（默认仓库内置 `marketplace/index.json`；也可用环境变量 `APICODE_MARKETPLACE_INDEX`） |
| `video` | 视频抽帧配置（`video.ffmpeg` 指定 ffmpeg 路径） |
| `permissions` / `hooks` / `mcpServers` | 权限规则、hooks、MCP 服务（见下文） |
| `encryptKeys` | 设为 `false` 时明文保存 API Key（不推荐） |

### 项目级扩展目录 `.apicode/`

| 路径 | 作用 |
| --- | --- |
| `.apicode/agents/*.md` | 类型化子 Agent 定义（frontmatter：`name` / `description` / `model` / `tools` / `reasoning` / `background`，正文为系统提示）；`task` 工具用 `subagent_type` 指定 |
| `.apicode/commands/*.md` | 自定义斜杠命令（正文支持 `$ARGUMENTS` 与 `$1`…`$9` 占位符），会出现在 `/` 面板中 |
| `.apicode/tools/*.js` | 自定义工具（导出 `name` / `description` / `parameters` / `run` 或 `execute`），自动注册为 `custom_*` 工具 |
| `.apicode/memory.md` | 项目长期记忆（`remember` 写入，启动时自动注入） |
| `.apicode/hooks.json` | 项目级 hooks 配置（支持 PreToolUse / PostToolUse / UserPromptSubmit / Stop / SessionStart / SessionEnd / PreCompact / SubagentStop / Notification） |
| `.apicode/skills/<name>/SKILL.md` | 项目技能（`apicode skill install` 默认安装位置） |
| `.apicode/plugins/<name>/` | 项目插件（`apicode-plugin.json` 清单 + 入口模块导出的 tools / commands 与清单里的 hooks）；启用状态在 `~/.api-usage-tracker/plugins-state.json`，`/plugin` 切换 |

用户级对应目录为 `~/.api-usage-tracker/agents`、`~/.api-usage-tracker/commands`、`~/.api-usage-tracker/tools`、`~/.api-usage-tracker/skills`、`~/.api-usage-tracker/plugins`（项目级优先）。

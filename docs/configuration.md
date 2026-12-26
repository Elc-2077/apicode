#  配置

状态存储：会话、用量记录、后台子 Agent 任务、检查点元数据与键值状态统一保存在 `~/.apicode/state.db`（SQLite，WAL 模式，Node 22.5+ / 24 内置 `node:sqlite`；不可用时自动退回 JSON 文件）。

配置文件存储在 `~/.apicode/config.json`（API Key 写入时自动用 AES-256-GCM 加密为 `enc:v1:...`，读取时透明解密；可用环境变量 `APICODE_CONFIG_KEY` 指定主密钥）。老用户已有 `~/.api-usage-tracker/config.json` 时自动兼容继续读取；运行 `apicode migrate-home` 可安全迁移到 `~/.apicode`（`--dry-run` 先预览）；也可用 `APICODE_HOME` 指定其他数据目录。下文所有数据目录路径（`~/.api-usage-tracker/...`）均指该目录，默认即 `~/.apicode/...`

### 规划和页面检查

`autoPlan` 默认开启，可设为 `false` 关闭自动拆分任务。`frontendCheck` 控制编辑后的页面检查，`responsiveCheck` 设为 `false` 可仅保留控制台与白屏检查。对需要开发服务器的应用，先启动项目，再将 `frontendUrl` 设为实际预览地址，例如 `http://localhost:5173/`。详见[示例](v1.25.1.md)。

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
| `autoUpdate` | 交互会话约每 15 分钟检查 npm latest，默认 `true`。设为 `false` 或 `APICODE_NO_AUTO_UPDATE=1` 关闭后台检查和提示 |
| `autoUpdateInstall` | 默认 `false`，仅提示。在 `/update` 面板选择“仅提醒”或“自动更新”会立即应用并保存。终端执行 `apicode autoupdate on` 开启空闲时自动安装，`off` 关闭，`status` 查看。新会话读取设置，安装后重启生效 |
| `sandbox` | shell 沙箱：`off` / `soft` / `on` / `auto`（Linux bubblewrap、macOS seatbelt、Windows AppContainer 文件系统级隔离） |
| `sandboxNetwork` | 沙箱是否允许网络（默认 `false`）：Linux bwrap 默认加 `--unshare-net`、macOS seatbelt 默认 `(deny network*)`、Windows AppContainer 不授予 internetClient；设为 `true` 放开 |
| `sandboxFsIsolation` | 设为 `false` 时 Windows 退回仅 Job Object 沙箱（`win-job`，不做文件系统隔离）；默认 `true` |
| `protocol` | OpenAI 协议：`chat`（默认）或 `responses` |
| `budgetUSD` / `maxCostUSD` | 费用预算上限（美元） |
| `vim` | 启动时是否启用 vim 模式 |
| `lsp` | LSP 语言服务器配置（`lsp.servers` 显式指定；缺省按项目语言自动探测已安装的默认服务器；`lsp.autoInstall: true` 自动安装，`lsp.auto: false` 关闭自动探测） |
| `routing` / `modelRouter` | 旧配置保留但不生效。主任务与子任务使用当前选定的模型，通过 /model 手动切换。 |
| `promptCaching` / `forcePromptCacheKey` | 提示缓存开关；`forcePromptCacheKey: true` 对非官方兼容网关也发送 `prompt_cache_key` |
| `autoMemory` | 是否自动从用户消息提取并写入记忆（默认开启，`false` 关闭） |
| `inlineImages` | 设为 `true` 时 `read_image` 在支持的终端（iTerm2 / Kitty / Sixel）内联显示图片 |
| `audio` | 音频转写配置：`{ baseUrl, apiKey, model, language }`（缺省回退主配置的 baseUrl / apiKey） |
| `marketplaceIndex` | 插件市场索引 URL（默认仓库内置 `marketplace/index.json`；也可用环境变量 `APICODE_MARKETPLACE_INDEX`） |
| `video` | 视频抽帧配置（`video.ffmpeg` 指定 ffmpeg 路径） |
| `permissions` / `hooks` / `mcpServers` | 权限规则、hooks、MCP 服务（见下文） |
| `encryptKeys` | 设为 `false` 时明文保存 API Key（不推荐） |
| `subagentWorktree` | 写操作子 Agent 的 worktree 隔离：`"auto"`（默认，读写工具的子 Agent 自动进独立 worktree）/ `true` / `false`；也可在单次 `task` 调用里用 `isolation: "worktree" \| "none" \| "auto"` 覆盖 |
| `acceptanceGate` | 设为 `false` 关闭任务结束前的客观验收闸门（默认开启：最近测试 / 构建失败或改动后未重新验证时先提醒，多次后附警告） |
| `autoImpact` | 设为 `false` 关闭编辑后的跨文件「影响面」提示（默认开启） |
| `affectedTests` / `affectedTestTimeoutMs` | 编辑后按依赖映射自动只跑受影响的相关单测（默认开启，超时默认 45000ms）；设为 `false` 关闭 |
| `frontendCheck` / `frontendUrl` / `frontendCheckTimeoutMs` | 前端文件（html / jsx / tsx / vue / svelte / css 等）改动后自动用无头浏览器打开页面扫 Console 报错与白屏（默认开启，超时默认 15000ms）；`frontendUrl` 指定要打开的地址，缺省优先打开改动的 html 或项目根 index.html |
| `familyTuning` | 设为 `false` 关闭系统提示词里的模型家族差异化调优段落（默认开启，按模型名识别 Claude / GPT / DeepSeek；也可用 `APICODE_FAMILY_TUNING=0`） |
| `familyCorrection` | 设为 `false` 关闭按模型家族定制的失败自纠偏提示（默认开启：非法 JSON 参数、空响应 / 只思考、相同工具调用连续重复、工具调用被截断丢弃；也可用 `APICODE_FAMILY_CORRECTION=0`） |
| `lsp.resident` | 设为 `false` 关闭常驻 LSP 会话（默认开启：语言服务器按项目常驻复用，每次编辑后增量拉取诊断） |

### 项目级扩展目录 `.apicode/`

| 路径 | 作用 |
| --- | --- |
| `.apicode/agents/*.md` | 类型化子 Agent 定义（frontmatter：`name` / `description` / `model` / `tools` / `reasoning` / `background`，正文为系统提示）；`task` 工具用 `subagent_type` 指定 |
| `.apicode/commands/*.md` | 自定义斜杠命令（正文支持 `$ARGUMENTS` 与 `$1`…`$9` 占位符），会出现在 `/` 面板中 |
| `.apicode/tools/*.js` | 自定义工具（导出 `name` / `description` / `parameters` / `run` 或 `execute`），自动注册为 `custom_*` 工具 |
| `.apicode/memory.md` | 项目长期记忆（`remember` 写入，启动时自动注入） |
| `.apicode/hooks.json` | 项目级 hooks 配置（支持 PreToolUse / PostToolUse / UserPromptSubmit / Stop / SessionStart / SessionEnd / PreCompact / SubagentStop / Notification） |
| `.apicode/skills/<name>/SKILL.md` | 项目技能（`apicode skill install` 默认安装位置） |
| `.apicode/workflows/<name>.json|js` | 确定性工作流定义（`command` / `prompt` / `fanout` / `foreach` / `aggregate` / `gate`），可用 `run_workflow` 工具或 `apicode workflow run <name>` 执行 |
| `.apicode/plugins/<name>/` | 项目插件（`apicode-plugin.json` 清单 + 入口模块导出的 tools / commands 与清单里的 hooks）；启用状态在 `~/.api-usage-tracker/plugins-state.json`，`/plugin` 切换 |

用户级对应目录为 `~/.api-usage-tracker/agents`、`~/.api-usage-tracker/commands`、`~/.api-usage-tracker/tools`、`~/.api-usage-tracker/skills`、`~/.api-usage-tracker/plugins`（项目级优先）。

## 工具超时与浏览器交互

`toolTimeoutMs` 限制单次工具的执行时间。设为正整数时单位为毫秒，上限一小时。未指定时沿用各命令的默认超时。等待人工确认的时间不占用异步工具等待额度。交互提问、编排和子任务沿用各自的时限。

`browserFlowStepMs` 控制 `browser_flow` 每个元素的等待时间，默认 3500 毫秒，范围为 150 至 15000 毫秒。自动页面检查不执行表单提交。浏览器流程会在三个独立会话里重复动作，只能使用允许重复提交的数据。

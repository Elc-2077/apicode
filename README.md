# api-code-cli

**AI 编码助手 CLI** — 零黑盒、不暗改降智，首轮固定开销约 2.1K token，全模型与中转站零摩擦，Windows 原生友好。读写文件、搜索代码、执行命令，支持 OpenAI / Anthropic / DeepSeek 等多家模型。当前版本 **v1.25.14** · [English](README.en.md)

## v1.25.14

- 普通咨询和主观评价不再触发额外的验收追问。开发中插入提问后，可以继续原任务。
- 验收提示说明测试未启动、执行失败、未发现用例或测试后又改动文件等原因，并给出处理建议。支持识别 Windows 的 `npm.cmd test`。
- 命令工作目录超出项目范围时提示如何修正。确需在项目外执行时，交互终端可申请单次授权，默认拒绝。

## VS Code 侧栏

CLI 和 VS Code 侧栏分别保存 `/think` 和 `/mod`。例如，终端可以使用 Persistent 和计划模式，侧栏同时使用轻度思考和逐项确认。新建对话、重启或切换模型不会从另一端导入这两项设置。

请安装 [1.25.14 侧栏插件](https://github.com/Elc-2077/apicode/releases/download/v1.25.14/apicode-selection-1.25.14.vsix) 并重新加载 VS Code 窗口。插件首次使用默认关闭思考、逐项确认。终端保留已有设置，可用 `/think` 和 `/mod` 调整。

侧栏输入框支持粘贴或拖入图片、PDF 和 UTF-8 文本文件。点击顶部服务商名称切换 API，点击时钟搜索历史对话。字标、输入框扫光和忙碌指示符沿用 CLI 效果。详见[侧栏说明](extensions/vscode/README.md)。

在会话中输入 `/whats-new` 或在终端运行 `apicode whats-new` 查看最近五版更新。

终端和侧栏都支持 `/think ultra`、`/think persistent`，非交互模式可用 `--think persistent`。原来的 1 到 5 编号不变，6 是 Ultra，7 是 Persistent。高档位可能消耗更多额度。

- 两档优先请求 max 推理强度。OpenAI Chat 和 Responses 在接口拒绝该值时依次尝试 xhigh、high。Anthropic 使用自适应思考，对旧接口尝试在输出上限内分配思考预算。兼容回退会提示，模型选择不变。
- Persistent 默认允许最多 10 次截断续写和 4 次验收提醒，其他档位分别为 5 和 2。`maxAutoContinue`、`acceptanceGateMaxNudges` 的显式配置优先。正常完成后立即停止，费用上限、工具审批和中断操作仍然有效。

[![npm version](https://img.shields.io/npm/v/api-code-cli.svg)](https://www.npmjs.com/package/api-code-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

![apicode 演示](docs/demo.gif)

## v1.25.6 使用指南

- 终端默认只显示 `▸ run 3 shell…`。点这行展开工具名，再点某个工具看参数、输出和补丁。收起整组会记住单项的展开状态。
- `/progress` 把需求、实际改动、验证结果放在一起。被中断的外部操作需要核实，确认已生效用 `/resolve 1 done`，确认未生效用 `/resolve 1 retry`。
- 可用 `browser_flow` 在三个视口复测登录和表单。每个视口都会实际执行一遍，请使用测试环境和测试账号。
- [VS Code 选区审阅](extensions/vscode/README.md) 支持逐块接受、拒绝和撤销。运行 `apicode plugin search --bundled` 或 `apicode skill search --bundled` 查看随包扩展。
- [v1.25.6 操作说明与评测记录](docs/v1.25.6.md) 涵盖检索、多项目对照、断点恢复和离线安装。

- 任务执行时用 `/progress` 看计划，用 `/steer 保留原有接口` 追加约束。普通输入排到下一轮，`/queue` 查看队列。
- 在原项目目录用 `/history` 查看任务状态。中断后可继续执行、仅恢复会话或查看进度。恢复的队列默认暂停，用 `/queue run` 继续。
- `/map 登录` 查找相关模块、引用方、接口候选和测试。编辑页面后自动检查三种视口，默认只返回文字诊断。
- [长任务、提问和浏览器使用指南](docs/v1.25.1.md)
- 主任务、子任务和重试使用同一个模型。用 `/model` 手动切换，`/agents` 查看五种协作角色。
- `/context` 查看上下文分项估算。只有显式标注的参考章节按需读取。
- 失败的构建、测试和未完成待办会触发纠错。`-p` 在验收未通过时以非零状态退出。
- `apicode bench --repo` 离线回放 50 个源码修复任务。加 `--live` 才调用选定模型并产生 API 费用。

[验收、上下文与评测说明](docs/v1.25.md)

## 核心卖点

- **零黑盒，不暗改降智**：`apicode doctor` 与会话内 `/doctor` 摊开最近 50 轮快照——请求的模型 vs 响应实际返回的模型（抓中转偷换模型）、当前思考档位与每轮 thinking tokens（看思考量有没有掉）、缓存命中率、首轮固定 token 开销、已压缩次数，以及沙箱 / MCP / 浏览器就绪状态；`apicode doctor --ping` 还能发一次极短探活测延迟并核对实际模型
- **首轮超低 Token 开销**：默认 `lazy` 工具档基础集为 Core-9 + 一个极轻量的 `search_tools`（基础开销 2,187 tokens，全量 10,512，省 79%，规划时按需加载的额外工具另计）；模型需要 Git、浏览器、向量索引等扩展工具时先调 `search_tools` 按关键词 / 分组解锁，解锁的工具追加在工具列表末尾、不改写系统提示前缀，不打断 Prompt Cache
- **全模型与中转站零摩擦**：OpenAI 兼容 / Anthropic / Responses 三套协议，任意 baseUrl 与中转站即填即用；DeepSeek 推理内容、Anthropic thinking、`reasoning_effort` 自动适配，不认参数时自动降级重试
- **Windows 原生友好**：纯 JS 无原生编译依赖，PowerShell / Git Bash 都能跑；AppContainer 沙箱、原生路径与 CRLF 编辑兼容，中文界面与提示词全内置

## 安装与快速开始

```bash
npm install -g api-code-cli

apicode                          # 首次运行按提示配置 API，进入交互式助手
apicode -p "解释这个仓库的结构"    # 非交互模式，适合脚本 / CI / 管道
git diff | apicode -p "审查这些改动" --output-format json
```

交互会话启动时读取更新缓存，之后约每 15 分钟检查 npm 最新版本。有更新时，输入框下方的会话统计旁会显示橙色版本号。默认只提示。会话内输入 `/update`，用方向键选择检查版本、立即更新、仅提醒或自动更新，再按 Enter 确认。也可在终端执行 `apicode update` 手动更新，或用 `apicode autoupdate on` 开启空闲时自动安装。`apicode autoupdate off` 会恢复为只提示。`APICODE_NO_AUTO_UPDATE=1` 可关闭后台检查。

配置与数据目录：`~/.apicode/`（`config.json` 等）。老用户已有 `~/.api-usage-tracker/` 时自动兼容继续读取，不会丢配置；运行 `apicode migrate-home` 可一键安全迁移（先复制校验，再把旧目录改名备份；`--dry-run` 预览）。也可用环境变量 `APICODE_HOME` 指定其他目录。

## 核心能力

- **默认 10 个基础工具（lazy 档）**：Core-9（读 / 写 / 改 / 搜 / 终端 / 子任务 / todo）+ `search_tools`；Git、浏览器、向量索引、质量检查等 51 个扩展工具由模型按需解锁（遵守子 Agent 白名单与 `permissions.deny`），也可设 `toolProfile: "core"`（基础集为 Core-9）/ `"full"`（一次全给）或 `enabledTools` 直接启用；MCP 与插件始终可用
- **多 Agent 编排**：写操作子 Agent 默认独立 git worktree 隔离并由主 Agent 验收合并；`run_workflow` 用配置定义确定性流水线（扇出审查 → 汇总 → 修复 → 测试闸门）；结构化任务状态 + 任务结束前验收闸门
- **编辑验证闭环**：常驻 LSP 每次编辑后增量拉取诊断；改导出符号自动附跨文件调用点；改完只跑受影响单测，前端改动自动无头浏览器扫 Console 报错与白屏
- **编辑精准**：`edit_file` 支持精确 → 空白模糊（缩进对齐、CRLF 兼容）→ 按行号替换回退；`batch_edit` 原子落盘
- **Agent 闭环**：子 Agent（`task`，支持 worktree 隔离）、`todo_write`、计划模式、权限规则、沙箱、自动备份与 `/rollback`、上下文自动压缩、长期记忆
- **提示缓存**：Anthropic 缓存断点 + OpenAI `prompt_cache_key`，多轮对话稳定复用前缀
- **界面**：全屏底部输入区、`@` 文件补全、`/` 命令面板、内联 diff、Markdown 高亮
- **插件市场**：`apicode -hub` 浏览 / 安装 / 发布插件与技能，安装前校验 SHA-256 完整性与 Ed25519 签名并展示 diff 确认
- **集成**：`apicode -p` / `--output-format json|stream-json` / `--json-schema`、Node SDK、`apicode mcp-serve`、`apicode lsp`

## 常用命令

```bash
apicode doctor [--ping]      # 透明诊断：模型是否被换 / 思考量 / 缓存 / 首轮开销 / 沙箱·MCP·浏览器就绪
apicode migrate-home         # 把旧数据目录安全迁移到 ~/.apicode（--dry-run 预览）
apicode workflow run <name>  # 运行 .apicode/workflows 下的确定性工作流（list 查看）
apicode update               # 手动更新，重启生效
apicode autoupdate status    # 查看设置，使用 on 或 off 开关自动安装
apicode -hub                 # 插件市场 Hub
apicode pr-fix [PR编号]      # 自动修复失败的 CI 检查与 PR 评审意见
apicode mcp-serve            # 作为 MCP Server 供其他客户端调用
```

## 文档

[命令与交互](docs/commands.md) · [可用工具](docs/tools.md) · [功能详解](docs/features.md) · [配置](docs/configuration.md) · [安全](docs/security.md) · [进阶](docs/advanced.md) · [图像](docs/images.md) · [更新日志](docs/changelog.md) · [开发与发布](docs/development.md) · [能力对比](docs/comparison.md) · [插件市场](marketplace/README.md) · [贡献指南](CONTRIBUTING.md)

## 许可证

MIT License · 详见 [LICENSE](LICENSE) · 问题反馈：[GitHub Issues](https://github.com/Elc-2077/apicode/issues)

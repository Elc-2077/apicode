# api-code-cli

**AI 编码助手 CLI** — 类似 Claude Code 的命令行工具：读写文件、搜索代码、执行命令，支持 OpenAI / Anthropic / DeepSeek 等多家模型。当前版本 **v1.20.10** · [English](README.en.md)

[![npm version](https://img.shields.io/npm/v/api-code-cli.svg)](https://www.npmjs.com/package/api-code-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

![apicode 演示](docs/demo.gif)

## 安装与快速开始

```bash
npm install -g api-code-cli

apicode                          # 首次运行按提示配置 API，进入交互式助手
apicode -p "解释这个仓库的结构"    # 非交互模式，适合脚本 / CI / 管道
git diff | apicode -p "审查这些改动" --output-format json
```

更新：`apicode update`（启动时只检查并提示新版本，不会静默安装；`APICODE_NO_AUTO_UPDATE=1` 可关闭检查）。配置保存在 `~/.api-usage-tracker/config.json`。

## 核心能力

- **默认 9 个核心工具**：读 / 写 / 改 / 搜 / 终端 / 子任务；浏览器、语音、电脑控制、Git、联网搜索等按需启用（`toolProfile: "full"` 或 `enabledTools`），MCP 与插件始终可用
- **编辑精准**：`edit_file` 支持精确 → 空白模糊（缩进对齐、CRLF 兼容）→ 按行号替换回退；`batch_edit` 原子落盘
- **Agent 闭环**：子 Agent（`task`）、`todo_write`、计划模式、权限规则、沙箱、自动备份与 `/rollback`、上下文自动压缩、长期记忆
- **提示缓存**：Anthropic 缓存断点 + OpenAI `prompt_cache_key`，多轮对话稳定复用前缀
- **界面**：全屏底部输入区、`@` 文件补全、`/` 命令面板、内联 diff、Markdown 高亮
- **插件市场**：`apicode -hub` 浏览 / 安装 / 发布插件与技能，安装前校验 SHA-256 完整性与 Ed25519 签名并展示 diff 确认
- **集成**：`apicode -p` / `--output-format json|stream-json` / `--json-schema`、Node SDK、`apicode mcp-serve`、`apicode lsp`

## 常用命令

```bash
apicode update               # 更新到最新版本（校验 SRI / provenance 后安装）
apicode -hub                 # 插件市场 Hub
apicode pr-fix [PR编号]      # 自动修复失败的 CI 检查与 PR 评审意见
apicode mcp-serve            # 作为 MCP Server 供其他客户端调用
```

## 文档

[命令与交互](docs/commands.md) · [可用工具](docs/tools.md) · [功能详解](docs/features.md) · [配置](docs/configuration.md) · [安全](docs/security.md) · [进阶](docs/advanced.md) · [图像](docs/images.md) · [更新日志](docs/changelog.md) · [开发与发布](docs/development.md) · [能力对比](docs/comparison.md) · [插件市场](marketplace/README.md) · [贡献指南](CONTRIBUTING.md)

## 许可证

MIT License · 详见 [LICENSE](LICENSE) · 问题反馈：[GitHub Issues](https://github.com/Elc-2077/apicode/issues)

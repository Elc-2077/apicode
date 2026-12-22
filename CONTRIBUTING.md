# 贡献指南 / Contributing

感谢你愿意为 apicode（npm 包名 `api-code-cli`）做贡献！本文说明本地开发、测试与提交规范。

## 开发环境

- Node.js 20+（推荐 24）
- Windows / macOS / Linux 均可；SQLite 统一使用纯 JS 的 `sql.js`，没有需要编译的原生依赖（`typescript` 仅在 `devDependencies`，用于可选 AST 解析与测试）
- 克隆后安装依赖：

```bash
git clone https://github.com/Elc-2077/apicode.git
cd apicode/apicode-core
npm install
```

本地调试直接运行 `node bin/cli.js`（或 `npm start`）。

## 目录结构

```
bin/cli.js            命令行入口（参数分发、startREPL 与 / 候选面板）
src/cli/              入口拆出的模块：setup（API/模型选择）、actions（风格/模式）、commands（斜杠命令）、dock（全屏 REPL）
src/repl-agent-engine.js  REPL 引擎：Agent + MCP + 权限 + hooks + 会话状态
src/agent.js          Agent 类（上下文 / 压缩 / 子 Agent / 权限 / 成本）
src/agent-prompt.js   系统提示词组装、提示缓存、工具格式转换等辅助
src/agent-runners.js  三套模型对话循环（OpenAI 兼容 / Anthropic / Responses）
src/marketplace-integrity.js  插件市场 SHA-256 哈希白名单与 Ed25519 签名校验
src/hub.js / hub-ui.js / hub-ui-render.js  插件市场 Hub 发布 / 交互控制 / 纯渲染
scripts/validate-marketplace.js  插件市场 CI 校验（哈希 / 签名 / 结构）
src/agent-tools.js    内置工具与 executeTool（路径边界、权限规则、先读后写、hooks）
src/tools-extra.js    扩展工具：web_search / web_fetch / git_* / task / todo_write / remember / ast_edit
src/tui/              终端界面渲染（dock-renderer.js 为纯函数渲染器）
src/mcp.js            MCP 客户端（stdio / Streamable HTTP / SSE）与管理器
src/print-mode.js     非交互模式（-p / --print）
src/sdk.js            可编程 SDK
src/lsp-server.js     LSP 服务端（apicode lsp）
src/permissions.js    细粒度权限规则
src/hooks.js          外部 hooks 执行
src/memory.js         分层长期记忆
src/tokenizer.js      真实 BPE 分词计数
src/model-limits.js   模型窗口表与 max_tokens 自适应
src/edit-match.js     精确 / 模糊 / 按行号匹配
src/ast-edit.js       acorn AST 结构化修改
src/media.js          图像 / PDF / 音频 / 视频识别与协议转换
src/providers.js      Azure / Copilot / Bedrock / Vertex 托管通道
src/updater.js        检查更新（默认只提示，不静默安装）与 SRI / provenance 校验
src/logger.js         日志分级 / trace / span
test/                 自动化测试（node:test）
```

## 测试

```bash
npm test
# 等价于：
node --test "test/*.test.js"
```

- 测试使用 Node 内置的 `node:test` 与 `node:assert`，无需额外框架。
- 新增 / 修复功能时请同步补充测试：工具逻辑放 `test/agent-tools-security.test.js` 或 `test/tools-extra.test.js`，Agent / 上下文放 `test/agent-core.test.js`，对话循环放 `test/agent-loop.test.js`，插件市场完整性与确认流程放 `test/marketplace-integrity.test.js`，其余按模块对应文件放置。
- 测试不得依赖真实网络或真实 API Key（用注入的 `fetchImpl` / `axiosImpl` / 假引擎）。
- 覆盖率（可选）：

```bash
node --test --experimental-test-coverage "test/*.test.js"
```

- 本地临时脚本（`test-*.js`、`_*.html`）已在 `.npmignore` 中排除，**不要提交到仓库**。

## 提交规范

- 提交信息用中文简洁说明「做了什么、为什么」，必要时列出改动点；结尾附：

```
Co-Authored-By: Your Name <you@example.com>
```

- 一个提交尽量只做一件事；功能改动请附带测试。
- 涉及界面 / 交互的改动请附截图或说明手动验证步骤。

## 新增工具的约定

1. 在 `src/agent-tools.js` 的 `TOOL_SCHEMAS`（或 `src/tools-extra.js` 的 `EXTRA_SCHEMAS`）中声明 schema。
2. 危险操作加入 `DANGEROUS` / `EXTRA_DANGEROUS`，执行前走确认；只读工具直接放行。
3. 通过 `executeTool` 的 `runExtraTool` 分支接入，复用 `ctx`（`rootDir` / `confirm` / `readFiles` / `permissions` / `hooks` 等）。
4. 补充确认预览（`previewFor`）与测试。

## 文档

- 用户文档：`README.md`（中文）、`README.en.md`（English）；详细章节在 `docs/`（命令、工具、配置、安全、更新日志等）
- 仓库内约定与架构说明：`AGENTS.md`
- 命令、参数、配置项有变化时请同步更新以上文档与 `docs/` 对应章节。

## 发布（维护者）

```bash
npm test
npm version patch|minor|major
npm publish --otp=<6 位验证码>
```

## 行为准则

- 尊重每一位贡献者，对事不对人。
- 不提交任何密钥、令牌或他人的私有数据。
- 安全相关的问题请优先通过 GitHub Security Advisory 或私下联系维护者，而不是公开 issue。

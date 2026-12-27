# 开发与发布

- 仓库包含运行时代码（`bin/`、`src/`、`index.js`、类型声明、文档）与测试（`test/*.test.js`）；本地临时验证脚本（`test-*.js`、`_*.html`）仍被 `.gitignore` 忽略。
- `package.json` 的 `files` 白名单只打包运行时代码，`npm publish` 不会把测试文件打进 npm 包，但测试会随 Git 仓库提交并在 CI 运行。
- CI（`.github/workflows/ci.yml`）在 Ubuntu / macOS / Windows 上做语法检查、CLI 启动自检、离线 bench 与 `npm test`（Node 22 / 24，Windows 仅 Node 24）。
- 每个版本都要在 `src/whats-new.js` 的 `CHANGELOG` 顶部填写本版标题、标签和更新内容，同时更新 `docs/changelog.md` 和 `docs/changelog.en.md`。运行 `npm run release:check` 检查版本与发布说明。
- 发布：`npm publish --otp=<6位验证码>`。

## 架构分层（core / providers / tools / ui）

- **core**：`src/agent.js`（Agent 状态与工具循环调度）、`src/agent-prompt.js`（系统提示词 / 缓存断点 / 工具格式转换）
- **providers**：`src/agent-runners.js`（OpenAI / Anthropic / Responses 三套请求循环）、`src/providers.js`、`src/api.js`、`src/model-router.js`
- **tools**：`src/agent-tools.js`、`src/tools-extra.js` + `tools-extra-schemas.js` + `tools-extra-browser.js`、`src/tool-profile.js`（默认只暴露 9 个核心工具）
- **ui**：`bin/cli.js` + `src/cli/*`（setup / actions / commands / dock）、`src/tui/*`、`src/repl-dock-ui.js`、`src/repl-fixed-ui.js`、`src/hub-ui*.js`

## 渐进式 TypeScript

仓库保持零构建步骤（CommonJS 直接运行）。`tsconfig.json` 对选定的纯逻辑模块开启 `allowJs` + `checkJs` + `noEmit`，新模块在文件头加 `// @ts-check` 并写 JSDoc 类型注释即可纳入检查：

```bash
npm run typecheck     # tsc -p tsconfig.json
```

`types/node-shim.d.ts` 提供离线环境所需的最小 Node 全局声明；新增纳入检查的模块时把它加进 `tsconfig.json` 的 `include`。

## 核心成功率基准

```bash
npm run bench         # node scripts/bench-core.js --strict
```

- `benchmarks/edit-cases.json`：19 个真实开源 JS 代码风格的编辑用例（精确 / 空白模糊 / CRLF / 歧义 / 标识符边界 / 全部替换），逐条断言 `applyEdit` 的策略与结果
- 同时模拟 6 轮对话，输出 Anthropic 缓存前缀稳定率、缓存断点覆盖率与 OpenAI `prompt_cache_key` 稳定率

## 演示 GIF

`docs/demo.gif` 是 15 秒的脚本化终端演示（800×450，120 帧）。需要重新生成时（Windows）：

```bash
node scripts/make-demo-gif.js          # 调用 make-demo-gif.ps1 渲染帧并编码为 docs/demo.gif
```

## Contributors / 共创者

<table>
  <tr>
    <td align="center">
      <a href="https://github.com/Elc-2077">
        <img src="https://github.com/Elc-2077.png" width="80" alt="Elc-2077" /><br />
        <sub><b>Elc-2077</b></sub>
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/aoye666">
        <img src="https://github.com/aoye666.png" width="80" alt="aoye666" /><br />
        <sub><b>aoye666</b></sub>
      </a>
    </td>
  </tr>
</table>

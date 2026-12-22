# 浏览器自动化与 Computer Use

- **浏览器自动化**（`src/browser.js`，零额外依赖）：通过 Chrome DevTools Protocol 启动本机 Chrome / Edge / Chromium 无头实例。`browser_open` 打开网页，`browser_snapshot` 返回标题、正文与带编号的可交互元素（链接 / 按钮 / 输入框），`browser_click` 按编号 / CSS 选择器 / 坐标点击，`browser_type` 输入并可选提交，`browser_screenshot` 截图（可整页），`browser_eval` 执行页面 JS，`browser_close` 关闭并清理临时目录。可用 `APICODE_BROWSER_PATH` / `CHROME_PATH` 指定浏览器路径。
- **Computer Use**（`src/computer.js`）：`computer_screenshot` 截取桌面（可指定区域），`computer_click` 移动 / 单击 / 双击 / 滚动，`computer_type` 输入文本，`computer_key` 发送按键组合（如 `ctrl+c`、`alt+tab`）。Windows 使用系统 PowerShell；macOS 使用 `screencapture` / `cliclick`；Linux 使用 `scrot`（或 ImageMagick `import`）与 `xdotool`。

## 视频抽帧与符号索引

- **视频抽帧**（`src/video.js`）：`video_frames` 调用本机 ffmpeg 按时间均匀抽取 1–24 帧（默认 6 帧，可选 `timestamps` 指定时间点，`format` 为 jpg / png），返回帧路径列表后用 `read_image` 逐帧查看。
- **符号索引**（`src/symbol-index.js`）：`search_symbols` 按名称搜索函数 / 类 / 方法 / 变量 / 类型定义，返回 `文件:行号` 与声明摘要；支持 `kind`、`path`、`lang`、`exact`、`limit` 过滤，覆盖 JS/TS/Python/Go/Rust/Java/C#/Ruby/PHP/C/C++/Swift。
- **仓库地图与语义检索**（`src/repo-map.js`）：`repo_map` 输出按重要性排序的文件 / 符号 / 依赖概览（缓存于 `~/.api-usage-tracker/cache/repo-map/`，只重扫变更文件）；`search_code` 用 TF-IDF 余弦相似度找「功能实现在哪里」。

## 会话恢复、检查点与工作树

- **`-p` 会话恢复**：`--resume <id|last>` 恢复指定或最近会话，`--continue` / `-c` 恢复当前目录最近会话，`--save-session` 保存本次运行，`--session-id <id>` 指定 id；返回 JSON 的 `sessionId` 可用于后续恢复。
- **会话导出导入**：`src/sessions.js` 提供 `findSession` / `latestSession` / `exportSession` / `importSession`。
- **步骤检查点**（`src/checkpoints.js`）：每步编辑前自动快照文件，shell 命令也会记录；`/checkpoints` 查看，`/rollback step-N` 回滚到任意步骤（恢复文件、删除新建文件）；`createWorktree` 可基于 `git worktree` 创建隔离工作区。

## 成本、预算与可观测性

- **费用预算**：`--max-cost <usd>` 或配置 `budgetUSD` / `maxCostUSD`；达到 80% 时提醒，超限后停止本轮。`/cost` 显示按模型与工具拆分的费用明细（`src/cost.js`）。
- **OpenTelemetry**：设置 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 或 `OTEL_EXPORTER_OTLP_ENDPOINT` 后，模型与工具 span 会以 OTLP/HTTP JSON 导出（`src/otel.js`）；`APICODE_OTEL=off` 可关闭。
- **推理续传**：OpenAI 兼容推理模型（如 DeepSeek reasoner）在工具回合回传 `reasoning_content`；Anthropic 扩展思考保留 thinking 块（`preserveReasoning: false` 可关闭）。

## GitHub Action PR 评审

`.github/workflows/pr-review.yml` 在 PR 打开 / 更新或评论包含 `/apicode review` 时，使用 apicode（`--permission-mode plan`、`--max-cost`）评审 PR diff 并回帖（同一 PR 的旧评论会被更新）。需要在仓库 Secrets 配置 `APICODE_API_KEY`，可选 Variables：`APICODE_BASE_URL`、`APICODE_MODEL`、`APICODE_MAX_COST`。

#  可用工具

> **默认只暴露 9 个核心工具**（下表带 ★）：`read_file`、`list_dir`、`glob`、`grep`、`write_file`、`edit_file`、`run_shell`、`task`、`todo_write`。
> 其余工具按需启用：`config.json` 设置 `"toolProfile": "full"`，或用 `"enabledTools": ["git", "web", "browser", "computer", "media", "code", "quality", "batch", "subagents", "memory"]` 按组 / 按名启用（环境变量 `APICODE_TOOL_PROFILE` / `APICODE_ENABLED_TOOLS` 同理）。MCP 与自定义插件工具始终可用。

| 工具 | 描述 | 危险操作 |
|------|------|----------|
| `ask_user` | 等待文字或选项回答。SDK 通过 `askUser` 提供回调 | ❌ |
| `browser_review` | 三种视口布局检查。`images: true` 会把截图加入当前模型上下文 | ✅ |
| `read_file` ★ | 读取文本文件 | ❌ |
| `write_file` ★ | 写入/覆盖文件 | ✅ |
| `edit_file` ★ | 精确替换文件内容（精确 → 空白模糊 / 缩进对齐 / CRLF 兼容 → 按行号替换回退） | ✅ |
| `batch_edit` 🆕 | 批量编辑：一次调用内按顺序对多个文件做多次精确替换 / 整文件写入；任一校验失败整体不落盘，只确认一次 | ✅ |
| `list_dir` ★ | 列出目录内容 | ❌ |
| `glob` ★ | 通配符搜索文件 | ❌ |
| `grep` ★ | 正则搜索文件内容 | ❌ |
| `run_shell` ★ | 执行 shell 命令 | ✅ |
| `run_build` 🆕 | 编译/构建/类型检查：自动识别 `package.json` 的 build / compile / typecheck 脚本（可用 `command` 覆盖） | ✅ |
| `run_tests` 🆕 | 运行测试：`target` 指定测试文件/过滤，`full=true` 跑全量测试（优先 `test:full` / `test:all` / `test` 脚本） | ✅ |
| `read_image` 🆕 | 读取和分析图像 | ❌ |
| `load_skill` 🆕 | 按名称读取本机技能（SKILL.md）完整指令 | ❌ |
| `mcp__<服务>__<工具>` 🆕 | 外部 MCP 服务的工具（IDE / 画图 / 剪辑 / PCB 等，见「MCP 外部工具」）；支持 stdio、Streamable HTTP 与 SSE 传输，以及 resources / prompts / sampling / OAuth | ✅（默认需确认；自动模式直接放行；计划模式禁止） |
| `web_search` 🆕 | 联网搜索（DuckDuckGo HTML）并返回标题 / 链接 / 摘要 | ❌ |
| `web_fetch` 🆕 | 抓取网页并转成纯文本（含标题、自动截断） | ❌ |
| `git_status` / `git_diff` / `git_log` / `git_blame` 🆕 | 查看 Git 状态、差异、提交历史与逐行溯源 | ❌ |
| `git_commit` 🆕 | 暂存全部改动并提交（可指定 message / 仅暂存指定文件） | ✅ |
| `task` ★ | 启动子 Agent：独立上下文运行子任务（可并行、最多嵌套 2 层、token 计入父 Agent）；`isolation: "auto" \| "worktree" \| "none"` 控制是否进独立 git worktree（默认写操作自动隔离） | ❌（子 Agent 内工具照常确认） |
| `todo_write` ★ | 维护任务清单（pending / in_progress / completed），`/todo` 查看 | ❌ |
| `remember` / `memory_search` 🆕 | 写入 / 检索长期记忆（全局 + 项目两层，`/memory` 查看） | ❌ |
| `ast_edit` 🆕 | JS/TS 的 AST 级结构化修改：list / replace / insert_after / insert_before / delete | ✅ |
| `worktree` 🆕 | 验收子 Agent 的 worktree 改动：`list` 列出待验收 worktree、`diff` 查看 diff、`accept` 应用到当前工作区、`discard` 丢弃 | ✅（accept / discard 需确认） |
| `run_workflow` 🆕 | 运行 `.apicode/workflows/` 下定义的确定性工作流（`action: "list"` 列出，`action: "run"` + `name` + `vars` 执行） | ❌（内部子 Agent / 命令照常按规则确认） |
| `parallel_tasks` 🆕 | 并行启动多个子 Agent 处理互不依赖的子任务，全部完成后汇总结论 | ❌（子 Agent 内工具照常确认） |
| `task_status` / `task_cancel` 🆕 | 查询 / 取消后台运行的子 Agent（`task` 的 `background=true`） | ❌ |
| `apply_patch` 🆕 | 应用标准 unified diff 补丁到指定文件（多处小改动一次落盘） | ✅ |
| `notebook_edit` 🆕 | 编辑 Jupyter Notebook（.ipynb）单元格：replace / insert_after / append / delete | ✅ |
| `diagnostics` 🆕 | 对指定文件运行 LSP 诊断（语法 / 类型错误），返回错误与警告 | ❌ |
| `search_symbols` 🆕 | 按名称搜索函数 / 类 / 方法 / 变量 / 类型定义（JS/TS/Python/Go/Rust/Java/C#/Ruby/PHP/C/C++/Swift） | ❌ |
| `video_frames` 🆕 | 调用本机 ffmpeg 从视频均匀抽帧（默认 6 帧），再用 `read_image` 查看 | ❌ |
| `browser_flow` | 按顺序填写、点击和断言，独立运行三个视口，留存脱敏结果 | ✅ |
| `browser_open` / `browser_snapshot` / `browser_screenshot` 🆕 | 无头浏览器打开网页、获取页面结构与可交互元素编号、截取页面 PNG | ❌ |
| `browser_click` / `browser_type` / `browser_eval` / `browser_close` 🆕 | 点击元素 / 输入文本 / 执行页面 JS / 关闭浏览器 | ✅（eval / 点击 / 输入需确认） |
| `computer_screenshot` 🆕 | 截取当前桌面屏幕为 PNG（Computer Use） | ❌ |
| `computer_click` / `computer_type` / `computer_key` 🆕 | 桌面鼠标点击 / 滚动、输入文本、发送按键组合 | ✅ |
| `repo_map` / `search_code` 🆕 | 仓库结构地图（AST 符号 + 依赖边 + 缓存，支持 focus 加权）/ TF-IDF 代码语义检索 | ❌ |
| `find_definition` 🆕 | AST 语义「跳转到定义」：按符号名查找函数 / 类 / 方法 / 属性 / 类型 / 变量定义（带容器、导出标记与签名） | ❌ |
| `find_references` 🆕 | AST 语义「查找引用」：跨文件查找引用并区分 call / member / read / write / new / type / component / extends | ❌ |
| `file_outline` 🆕 | AST 文件大纲：导入、导出与符号层级（类 → 方法 / 属性） | ❌ |
| `call_graph` 🆕 | AST 调用图：函数调用了谁 / 被谁调用 / 双向，支持深度 1-4 | ❌ |
| `notebook_execute` 🆕 | 执行 Jupyter Notebook（nbconvert）并把输出写回文件（需本机 jupyter） | ✅ |
| `transcribe_audio` 🆕 | 音频转写为文本（OpenAI 兼容 /audio/transcriptions，如 whisper-1） | ❌ |
| `browser_click_text` / `browser_scroll` 🆕 | 按页面可见文本查找并点击 / 滚动页面 | ✅ / ❌ |
| `browser_tabs` / `browser_network` 🆕 | 多标签页管理（list / new / switch / close）/ 网络请求监控与拦截（block / mock / wait） | ❌ / ✅ |
| `orchestrate` 🆕 | 复杂任务编排：用 DAG 描述多步骤任务（`depends_on` 依赖），按拓扑层级并行执行、失败重试、上游结论注入下游，支持 `on_failure` 与 `worktree` 隔离 | ❌（子 Agent 内工具照常确认） |
| `visual_check` 🆕 | 视觉回归：用无头浏览器截图并与 `.apicode/visual/` 基线逐像素对比，返回差异比例、区域 bbox 与高亮 diff 图 | ❌ |
| `visual_approve` 🆕 | 把最近一次截图批准为视觉回归基线 | ✅ |

> 所有写文件类工具（`write_file` / `edit_file` / `batch_edit`）在执行前都会**自动备份原文件的未改动版本**，可用 `/rollback` 一键回滚。

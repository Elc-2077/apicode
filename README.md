# api-code-cli

**AI 编码助手 CLI** - 类似 Claude Code 的命令行工具，支持读写文件、搜索代码、执行命令、读取图像。当前版本 **v1.20.6**。 [English README](README.en.md)

[![npm version](https://img.shields.io/npm/v/api-code-cli.svg)](https://www.npmjs.com/package/api-code-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

##  特性

-  **文件操作**: 读写文件、编辑文件、创建目录
-  **代码搜索**: 支持 glob 通配符和正则表达式搜索
-  **命令执行**: 在终端执行 shell 命令
-  **图像读取**: 读取和分析图像（PNG/JPEG/GIF/WebP）- **v1.1.0 新功能**
-  **技能加载**: 自动发现本机 `SKILL.md` 技能并注入技能索引，任务匹配时 AI 读取技能全文照做 - **新功能**
-  **风格切换**: `/style` 回车弹出选择面板（↑↓ 选、再回车确认），Code / 猫娘两种预设，只改语气、不改代码能力 - **新功能**
-  **思考强度**: `/think` 弹出 Claude Code 风格浮层（档位轨道 + 强度仪表），最高 `xhigh`
-  **历史对话**: `/history` 查看并恢复以前保存的对话，支持 `/history back` 返回上一个会话
-  **剪贴板挂文件**: 资源管理器复制文件后在输入框 `Ctrl+V` 或 `/attach` 挂入（管理员终端无法拖拽时的替代方案）
-  **拖拽文件**: 把文件拖进聊天框即可让 AI 读取代码
-  **工具调用折叠**: 工具调用默认折叠为一行摘要，和思考链一样点击展开查看参数/结果
-  **终端标题与完成提醒**: 标签页标题显示 `✳ apicode · 模型名`，忙碌时显示当前阶段；任务完成时终端响铃 + 系统通知（OSC 9 / OSC 777），并输出 `✻ 已完成 · 用时 Xs`
-  **并行工具调用**: 同一轮返回多个工具调用时并行执行，确认框自动排队
-  **长任务不中断**: 工具循环和并行工具数量默认不设上限，空响应/只返回思考内容会自动继续，直到模型给出最终回答或按 Esc 中断
-  **自动更新**: 启动时异步检查更新，发现新版本后台自动下载安装
-  **多 API 支持**: OpenAI、Anthropic Claude、DeepSeek，以及 Azure / GitHub Copilot / AWS Bedrock / Google Vertex 托管通道
-  **非交互模式**: `apicode -p "..."` 不打开界面直接运行，支持 stdin 管道、`--output-format json|stream-json` 与程序可读的退出码，适合脚本 / CI
-  **可编程集成**: Node SDK（`src/sdk.js`）与 LSP 服务（`apicode lsp`），可供 IDE 插件对接
-  **Agent 能力**: 子 Agent（`task`，可并行、上下文隔离）、`todo_write` 任务清单、`maxSteps` 默认上限 100、消息编辑重跑（`/edit`、`/retry`）与会话分叉（`/fork`）
-  **成本与上下文**: Anthropic 提示缓存、真实 BPE tokenizer（gpt-tokenizer）、`max_tokens` 自适应、渐进式自动压缩（70% 提醒 → 局部压缩 → 全文摘要，失败兜底）、摘要附最近对话与任务 / 已改文件快照、分层长期记忆（`remember` / `memory_search`）
-  **安全与权限**: 细粒度权限规则（allow / deny / ask）、权限分级（`--permission-mode`）、bubblewrap / seatbelt 沙箱、API Key AES-256-GCM 加密、日志 / trace / 工具输出脱敏、hooks 系统、路径边界校验、强制先读后写、SRI 与 npm provenance 校验
-  **编辑质量**: 模糊匹配回退、按行号替换、AST 级结构化修改（`ast_edit`，基于 acorn）、会话界面内联 diff 与逐 hunk 接受 / 拒绝
-  **任务编排与 PR 闭环**: `orchestrate` DAG 多步骤编排、`apicode pr-fix` 自动修复失败的 CI 检查与 PR 评审意见、`apicode visual` 视觉回归验证
-  **跨平台沙箱**: Linux bubblewrap / macOS seatbelt / Windows AppContainer，默认禁网 + 写白名单，启动时实际探测可用性（`apicode sandbox` 查看状态）
-  **可观测性**: 日志分级（`/log`）、请求 trace 与工具 / 模型耗时 span（`/trace`）
-  **多模态输入**: 截图粘贴（剪贴板图片）、图像 / PDF / 音频、视频抽帧（`video_frames`，调用 ffmpeg）
-  **浏览器与桌面**: 无头浏览器自动化（`browser_*`，CDP 驱动 Chrome / Edge）与 Computer Use 桌面控制（`computer_*`）
-  **代码智能**: 多语言符号索引搜索（`search_symbols`）、编辑后 LSP 诊断回灌、确认框 diff 预览、`apply_patch`、`notebook_edit`
-  **会话与检查点**: `-p` 支持 `--resume` / `--continue`、会话导出导入、步骤检查点与 `/rollback step-N`、git worktree
-  **子 Agent 编排**: `.apicode/agents/*.md` 类型化子 Agent、按类型指定模型与工具集、会话级调度器（并发上限 + 优先级队列 + 嵌套复用槽位）、后台任务（进度 / tokens / 超时 / 完成通知，`task_status` / `task_cancel`）、`parallel_tasks` 并行扇出（单任务重试 / 超时 / 结果截断）
-  **可扩展**: `apicode mcp-serve` 作为 MCP Server、自定义斜杠命令 `.apicode/commands/*.md`、自定义工具 `.apicode/tools/*.js`、自定义工具注册
-  **协议与成本**: OpenAI Responses API（`--protocol responses`）、429/5xx 指数退避 + Retry-After、推理续传、`--max-cost` 费用预算、`/cost` 明细、OpenTelemetry OTLP 导出
-  **CI 与非交互**: `--json-schema` 结构化输出校验、`--save-session`、`--permission-mode`、`--sandbox`、GitHub Action PR 评审工作流、stream-json 格式文档
-  **TUI 增强**: `@` 文件补全、常驻任务清单面板、vim 模式（`/vim`）、多行输入（Ctrl+J / Shift+Enter）、Markdown 代码高亮、彩色 diff、可点击文件链接（OSC 8）
-  **更新内容页**: 每次版本更新后在开屏动画之后播放 lusion 风格「WHAT'S NEW」页，`/whats-new` 可随时查看
-  **SDK 与类型**: `exports` 入口、`index.d.ts` / `sdk.d.ts` 类型声明
-  **工程质量**: GitHub Actions CI（Linux / macOS / Windows）、Issue / PR 模板、本地测试套件
-  **安全机制**: 危险操作需用户确认
-  **交互模式**: 类似 Claude Code 的对话式编程体验

##  安装

```bash
npm install -g api-code-cli
```

##  更新
```bash
apicode update
```

启动 `apicode` 时会自动在后台检查 npm registry 最新版本（默认 24 小时一次，不阻塞界面）；发现新版本会自动执行 `npm install -g api-code-cli@latest` 并在完成后提示重启生效。

- 关闭自动更新：环境变量 `APICODE_NO_AUTO_UPDATE=1`，或在 `~/.api-usage-tracker/config.json` 设置 `"autoUpdate": false`
- 自定义 registry：环境变量 `APICODE_UPDATE_REGISTRY=https://registry.npmjs.org`
- 更新状态文件：`~/.api-usage-tracker/update-state.json`


##  快速开始

### 1. 配置 API

首次运行时需要配置 API：

```bash
apicode
```

按提示添加你的 API 配置（OpenAI、Anthropic、DeepSeek 等），即可进入交互式编程助手模式。

AI 可以：
- 读取和分析代码
- 修改文件
- 执行命令
- **读取和分析图像** 🆕

### 2. 使用示例

#### 代码编写

```
You › 帮我创建一个 Express 服务器，监听 3000 端口
AI › ⚙ write_file {"path":"server.js","content":"..."}
    ✅ 已创建 server.js
```

#### 代码搜索

```
You › 找出所有使用 axios 的文件
AI › ⚙ grep {"pattern":"require.*axios|import.*axios"}
    ↳ src/api.js:3: const axios = require('axios');
```

#### **图像分析** 🆕

```
You › 请读取 design.png 并分析这个设计图的布局
AI › ⚙ read_image {"path":"design.png"}
    ↳ 已读取图像: design.png
    
    这个设计图展示了一个现代化的 Web 应用界面...
```

##  图像功能详解

### 支持的格式
- PNG (.png)
- JPEG (.jpg, .jpeg)
- GIF (.gif)
- WebP (.webp)

### 使用场景

1. **UI/UX 设计审查**: 分析设计稿，提供改进建议
2. **截图调试**: 描述错误截图中的问题
3. **图表分析**: 解读数据可视化图表
4. **代码截图**: 识别和理解代码图片

### 示例

```bash
# 启动 apicode
apicode

# 在对话中
You › 分析 screenshot.png 中的错误信息
You › 这个 UI 设计图 design.png 有什么可以改进的地方？
You › 读取 chart.png 并总结图表中的数据趋势
```

##  可用工具

| 工具 | 描述 | 危险操作 |
|------|------|----------|
| `read_file` | 读取文本文件 | ❌ |
| `write_file` | 写入/覆盖文件 | ✅ |
| `edit_file` | 精确替换文件内容 | ✅ |
| `batch_edit` 🆕 | 批量编辑：一次调用内按顺序对多个文件做多次精确替换 / 整文件写入；任一校验失败整体不落盘，只确认一次 | ✅ |
| `list_dir` | 列出目录内容 | ❌ |
| `glob` | 通配符搜索文件 | ❌ |
| `grep` | 正则搜索文件内容 | ❌ |
| `run_shell` | 执行 shell 命令 | ✅ |
| `run_build` 🆕 | 编译/构建/类型检查：自动识别 `package.json` 的 build / compile / typecheck 脚本（可用 `command` 覆盖） | ✅ |
| `run_tests` 🆕 | 运行测试：`target` 指定测试文件/过滤，`full=true` 跑全量测试（优先 `test:full` / `test:all` / `test` 脚本） | ✅ |
| `read_image` 🆕 | 读取和分析图像 | ❌ |
| `load_skill` 🆕 | 按名称读取本机技能（SKILL.md）完整指令 | ❌ |
| `mcp__<服务>__<工具>` 🆕 | 外部 MCP 服务的工具（IDE / 画图 / 剪辑 / PCB 等，见「MCP 外部工具」）；支持 stdio、Streamable HTTP 与 SSE 传输，以及 resources / prompts / sampling / OAuth | ✅（默认需确认；自动模式直接放行；计划模式禁止） |
| `web_search` 🆕 | 联网搜索（DuckDuckGo HTML）并返回标题 / 链接 / 摘要 | ❌ |
| `web_fetch` 🆕 | 抓取网页并转成纯文本（含标题、自动截断） | ❌ |
| `git_status` / `git_diff` / `git_log` / `git_blame` 🆕 | 查看 Git 状态、差异、提交历史与逐行溯源 | ❌ |
| `git_commit` 🆕 | 暂存全部改动并提交（可指定 message / 仅暂存指定文件） | ✅ |
| `task` 🆕 | 启动子 Agent：独立上下文运行子任务（可并行、最多嵌套 2 层、token 计入父 Agent） | ❌（子 Agent 内工具照常确认） |
| `todo_write` 🆕 | 维护任务清单（pending / in_progress / completed），`/todo` 查看 | ❌ |
| `remember` / `memory_search` 🆕 | 写入 / 检索长期记忆（全局 + 项目两层，`/memory` 查看） | ❌ |
| `ast_edit` 🆕 | JS/TS 的 AST 级结构化修改：list / replace / insert_after / insert_before / delete | ✅ |
| `parallel_tasks` 🆕 | 并行启动多个子 Agent 处理互不依赖的子任务，全部完成后汇总结论 | ❌（子 Agent 内工具照常确认） |
| `task_status` / `task_cancel` 🆕 | 查询 / 取消后台运行的子 Agent（`task` 的 `background=true`） | ❌ |
| `apply_patch` 🆕 | 应用标准 unified diff 补丁到指定文件（多处小改动一次落盘） | ✅ |
| `notebook_edit` 🆕 | 编辑 Jupyter Notebook（.ipynb）单元格：replace / insert_after / append / delete | ✅ |
| `diagnostics` 🆕 | 对指定文件运行 LSP 诊断（语法 / 类型错误），返回错误与警告 | ❌ |
| `search_symbols` 🆕 | 按名称搜索函数 / 类 / 方法 / 变量 / 类型定义（JS/TS/Python/Go/Rust/Java/C#/Ruby/PHP/C/C++/Swift） | ❌ |
| `video_frames` 🆕 | 调用本机 ffmpeg 从视频均匀抽帧（默认 6 帧），再用 `read_image` 查看 | ❌ |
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

## 📝 命令

```bash
# 启动交互式编程助手
apicode

# 更新到最新版本
apicode update

# 启动代理服务器（可选）
apicode serve

# 非交互模式（不打开界面）：直接运行一次任务，适合脚本 / CI / 管道
apicode -p "解释这个仓库的结构"
git diff | apicode -p "审查这些改动" --output-format json
apicode -p "修复测试" --auto --max-steps 30
# 选项：--output-format text|json|stream-json  --api  --model  --auto/--yolo  --mode  --style  --think
#       --max-steps  --max-tokens <n|max>  --allow-outside  --no-hooks  --no-memory  --no-mcp  --cwd  --timeout
#       --resume [id|last]  --continue/-c  --save-session  --session-id <id>
#       --json-schema <file|json>  --max-cost <usd>  --permission-mode default|acceptEdits|plan|bypassPermissions
#       --sandbox off|soft|on|auto  --protocol chat|responses  --no-anim  --no-splash  --no-whats-new
# 退出码：0 成功 · 1 运行错误 · 2 用法/配置错误 · 130 被中断
# stream-json 事件格式见 docs/stream-json.md

# 恢复上次会话继续跑（-p 模式）
apicode -p "继续刚才的重构" --continue
apicode -p "补充测试" --resume <sessionId> --save-session
# 要求结构化 JSON 输出并校验
apicode -p "列出所有 TODO" --json-schema ./todo.schema.json --output-format json

# 插件市场 Hub（GitHub 仓库 marketplace/ 目录）
apicode -hub                      # 交互式：浏览 / 搜索 / 下载 / 上传自己的插件
apicode hub list | search <关键字> | install <名称> | remove <名称> | installed
apicode hub publish ./my-plugin   # 提交插件/技能到市场（自动开 PR，只改 marketplace/；--direct 直接提交主分支）
apicode plugin enable|disable <名称>

# PR 自动修复闭环（检查失败 / 评审意见 → Agent 修复 → 提交推送 → 复查）
apicode pr-fix [PR编号] [--repo owner/name] [--max-rounds 3] [--reply] [--no-reviews] [--dry-run] [--json]
#   --reply       推送修复后逐条回复评审意见（行内评论走 replies 接口，其余合并为一条评论）
#   --no-reviews  只处理失败的 CI 检查，不读取 / 不修复 PR 评审意见
#   --dry-run     只查看失败检查与待处理评审意见，以及将发送给 Agent 的修复指令

# 视觉回归验证（无头浏览器截图 vs .apicode/visual/ 基线）
apicode visual test [--name 页面] [--url 地址] [--threshold 0.01] [--pixel-threshold 16] [--update]
apicode visual approve [名称]
apicode visual list

# 查看当前平台的 shell 沙箱状态（Linux bubblewrap / macOS sandbox-exec / Windows AppContainer）
apicode sandbox [--mode auto|on|off|soft] [--network] [--json]

# 作为 MCP Server 供其他客户端调用（stdio，JSON-RPC）
apicode mcp-serve
apicode mcp-serve --read-only

# 启动 LSP 服务（stdio，供 IDE 插件对接；支持 apicode.ask / apicode.explain / apicode.fix 与 apicode/run）
apicode lsp

# 在对话模式中的命令
/exit    # 返回对话界面（只收拾界面，会话不重置，可继续聊）
/clear   # 清空对话上下文（也会清掉已加载的技能）
/style   # 切换表达风格（回车后 ↑↓ 选择；也可 /style code、/style neko）
/think   # 思考强度浮层（off / low / medium / high / xhigh，←/→ 调节、Enter 确认）
/mod     # 运行模式浮层（default / auto / plan，与 /think 同款浮层与动效；也可 /mod auto、/mod plan）
/compact # 手动把上下文压缩成摘要（对话估算超过 726K tokens 时也会自动压缩）
/rollback # 回滚本会话修改过的文件（恢复修改前的原始备份；会话中新建的文件会被删除）
/mcp     # MCP 外部服务状态（/mcp reload 重新加载配置并重连）
/history # 历史对话（回车弹列表打开并恢复；/history <编号或ID前缀> 直接打开；/history back 返回上一个会话）
/attach  # 从剪贴板挂入文件（资源管理器 Ctrl+C 复制文件后执行；输入框里也可直接按 Ctrl+V）
/skills  # 技能状态（/skills <名称> 直接加载、/skills all 重扫并列前 40 个）
/todo    # 查看当前任务清单（由 todo_write 工具维护）
/cost    # 费用统计（按模型 / 工具拆分）
/agents  # 查看类型化子 Agent 与后台任务
/checkpoints # 查看步骤检查点（/rollback step-N 回退到指定步骤）
/vim     # 切换 vim 模式（Esc 进入 normal，i/a/A/I/o/O 返回插入）
/whats-new # 查看当前版本与历史更新内容
/resume  # 恢复历史会话
/fork    # 会话分叉：复制当前上下文得到一个独立会话（后续消息互不影响）
/retry   # 重新发送最后一条用户消息（重跑）
/edit    # 编辑最后一条用户消息并截断其后的历史后重跑
/memory  # 查看长期记忆（全局 + 项目两层）
/trace   # 查看最近一次请求的 trace（模型 / 工具耗时 span）
/log     # 查看或切换日志级别（/log debug、/log info、/log warn）
/paste   # 把剪贴板图片保存为临时 PNG 并让 AI 读取（截图后直接粘贴）
/quit    # 退出 apicode（同 Ctrl+C）

# 拖拽文件到输入框：终端会粘贴文件路径，自动规范化为绝对路径；提交后 AI 直接读取代码
# 一次性粘贴超过 50 字的文本：输入框里折叠显示 [Past text for N lines] 占位符，发送时自动展开为完整内容
# 输入 / 即可打开实时搜索面板（↑↓ 选择，PgUp/PgDn 翻页，回车加载）
# 输入 @ 唤起文件补全面板（按路径 / 文件名匹配，↑↓ 选择，Enter / Tab 补全路径）
# 输入 # 开头的内容可快速写入长期记忆（如 # 项目使用 pnpm）
# Ctrl+J / Shift+Enter 插入换行（多行输入），Esc 后按 vim 键位编辑（/vim 开启）
```

> `/exit` 与 `/quit` 的区别：`/exit` 是**软返回** —— 只把输入行和候选面板收拾干净，回到对话界面；会话上下文、已加载技能、待发送队列、token 统计全部原样保留，接着聊即可。真正结束进程用 `/quit` 或 `Ctrl+C`。

## 上下文压缩（726K 自动压缩 + /compact）

- **自动压缩**：发送消息前估算当前上下文（system 提示 + 全部消息）的 token 数（中文约 1 字 1 token，英文约 4 字符 1 token），达到 **726,000 tokens** 阈值且已有至少两轮对话时，自动让模型把历史压成结构化摘要（用户需求 / 已完成修改 / 关键决策 / 测试与构建 / 待办），并用「摘要消息 + 助手确认」替换旧历史；界面会提示压缩前后 token 数。
- **手动压缩**：随时输入 `/compact` 触发同样的摘要压缩。
- **阈值调整**：默认 726K；可在 `~/.api-usage-tracker/config.json` 设置 `"compactThreshold": 500000`，或设置环境变量 `APICODE_COMPACT_AT=500000` 覆盖。
- 压缩请求本身的 token 用量计入会话统计与本地记录；模块实现见 `src/context-compact.js`。

## 运行模式（/mod：default / auto / plan）

输入 `/mod` 弹出与 `/think` 思考强度相同的浮层（档位轨道 + 渐变仪表 + 说明，←/→ 或 ↑/↓ 调节、数字 1-3 直选、Enter 确认、Esc 取消、鼠标可点/可滚轮），也可以直接 `/mod auto`、`/mod plan`、`/mod default`。

| 模式 | 行为 |
|------|------|
| `default` | 标准模式：写文件、执行命令等危险操作逐条弹确认卡片 |
| `auto` | 自动模式：所有工具调用（含 MCP 工具）自动批准，不再逐条确认，适合连续执行批量任务 |
| `plan` | 计划模式：只允许只读工具（read_file / list_dir / glob / grep / read_image / load_skill）调研，所有写入/编辑/命令/构建/测试/MCP 调用都会被拒绝；模型只输出实施计划，确认后再切回执行 |

非 default 模式会在底部状态栏显示 `mode: auto` / `mode: plan` 标签（可点击）；模式选择自动写入 `config.json` 的 `mode` 字段。

## 代码规范能力（AGENTS.md / 批量工具 / 备份回滚）

- **自动加载 AGENTS.md**：启动时从项目根目录逐级向上查找 `AGENTS.md`（兼容 `AGENT.md`），内容自动写入 system prompt，模型必须遵循其中的代码风格、目录与测试要求；启动时会提示加载了哪些文件。
- **批量编辑 / 编译 / 测试 / 全量测试**：`batch_edit` 在一次确认内原子地完成多处或跨文件编辑；`run_build` 自动识别 `build` / `compile` / `typecheck` 脚本；`run_tests` 跑相关测试，`full=true` 跑全量测试（优先 `test:full` / `test:all`）。系统提示要求模型完成需求后先编译、再跑测试并修复到通过。
- **备份与回滚**：每次 `write_file` / `edit_file` / `batch_edit` 修改已有文件前，原始未改动版本自动复制到 `~/.api-usage-tracker/backups/<会话 id>/files/` 并记录在 `manifest.json`（同一文件只备份第一次，保证回到会话开始前的状态）；新建文件登记为「新建」。输入 `/rollback` 即可把本会话改过的所有文件恢复到原始版本，并删除会话中新建的文件。

## MCP 外部工具（IDE / 画图 / 剪辑 / PCB 等）

apicode 内置 MCP（Model Context Protocol，stdio 传输）客户端，可以把外部 MCP 服务提供的工具交给模型调用；也可以用任意脚本作为启动命令，直接驱动支持命令行/脚本的软件。

配置文件（按顺序合并，后者补充/覆盖前者）：

1. `~/.api-usage-tracker/mcp.json`
2. `~/.api-usage-tracker/config.json` 里的 `mcpServers` 字段
3. 项目根目录的 `.mcp.json`（或 `.apicode/mcp.json`）

格式与 Claude Code 一致：

```json
{
  "mcpServers": {
    "blender": { "command": "uvx", "args": ["blender-mcp"] },
    "kicad":   { "command": "python", "args": ["D:/tools/kicad-mcp/server.py"], "cwd": "D:/project" },
    "my-ide":  { "command": "node", "args": ["./scripts/ide-mcp.js"], "env": { "IDE_TOKEN": "..." } }
  }
}
```

- `command` / `args` 可以是 `npx`、`uvx`、`node`、`python` 或任意可执行程序/脚本；Windows 上 `npx` / `uvx` / `.cmd` 会自动经 shell 启动。
- 启动时后台自动连接（不阻塞界面），连接成功后提示可用工具数；`/mcp` 查看各服务状态与工具列表，`/mcp reload` 重新加载配置并重连。
- 工具以 `mcp__<服务>__<工具>` 命名提供给模型；默认模式下每次调用需确认，自动模式直接放行，计划模式禁止。
- 若目标软件没有现成 MCP 服务，也可以写一个几十行的 stdio 脚本包装它的命令行/API（实现 `initialize`、`tools/list`、`tools/call` 三个方法即可），或直接让模型用 `run_shell` / `run_build` 调用其脚本。

## 长任务稳定性与自动更新

- **工具调用折叠**：工具调用和思考链一样默认折叠为一行摘要（`▸ 工具调用 · read_file · 点击展开`），点击摘要可展开/收起参数与结果；并行工具调用各自独立显示执行状态。
- **并行执行**：模型同一轮返回多个工具调用时并行执行；危险操作确认框自动排队，一次只弹一个，选「本次全部同意」后后续确认直接通过；工具结果按原始调用顺序回传给模型。
- **不设轮数上限**：工具循环轮数和并行工具数量默认都不设上限，会一直等到模型给出最终回答，或用户按 Esc 中断。需要限制时可用环境变量 `APICODE_MAX_STEPS`（轮数）和 `APICODE_MAX_PARALLEL_TOOLS`（并行工具数）。
- **不再静默中断**：模型只返回思考内容（`reasoning_content`）不再当作最终回答，会自动继续请求；空响应自动重试（默认不设次数上限）；达到显式设置的轮数上限时会给出可见提示。
- **输出截断自动续写**：`finish_reason=length` / `stop_reason=max_tokens` 时自动续写（最多 3 次）并拼接正文；截断发生在工具调用参数上会丢弃不完整调用并继续。
- **流式超时**：模型流式响应 120 秒无数据会自动中止并报错，不会永远卡在「思考中」。
- **run_shell 异步执行**：命令运行期间界面不冻结，Esc 可中断并结束整个进程树；超时会返回明确原因。
- **自动检查更新与自动下载**：启动后异步检查最新版本，发现新版本后台自动执行 `npm install -g api-code-cli@latest`，完成后提示重启生效；默认 24 小时检查一次。

## 开屏动画与对话衔接（参考 lusion.co）

- **开屏动画**：TTY 下启动 `apicode` 时在**备用屏**内播放约 2 秒的开屏 —— 大字 `APICODE` 彩色流水灯字标从下方缓动升起、色带持续横向流动，下方强调色细线从中心展开并淡入 `AI 对话 CLI · v版本`，结尾整体淡出后归还主屏。任意键立即跳过，Ctrl+C 退出；不往主屏或对话记录里写任何一帧。
- **开关与时长**：非 TTY、`--no-anim`、`APICODE_NO_ANIM=1`、`--no-splash`、`APICODE_NO_SPLASH=1` 不播放；终端小于 80×24 或颜色等级 0 时降级为一行 `APICode v<版本> · AI 对话 CLI`。时长用 `--splash-duration <秒>` 或 `APICODE_SPLASH_DURATION` 调整（0.3–15 秒，默认 2.0）。
- **对话衔接**：进入全屏对话界面（`REPLDockUI.init()`）时播放约 1.4 秒的衔接动画（动画期间帧率提高到约 60fps）：大字流水灯字标连同页头信息从屏幕中央以**半行分辨率**平滑滑到页头位置并淡入，底部输入框从屏幕下方滑入，颜色相位与开屏结束时的色带无缝衔接；任意按键立即跳过且不吞按键。`--no-anim` / `APICODE_NO_ANIM=1` 下不播放，直接显示静态彩色大字页头。
- **防闪烁渲染**：开屏、衔接动画与对话界面的每一帧都选用**同步输出**（`\x1b[?2026h` … `\x1b[?2026l`）包裹，支持该特性的终端会把整帧的多行改写合并成一次刷新；整行重绘时行宽已等于终端宽度就直接覆盖，不再先清空整行再重画（仅内容不足一行宽时才清行）。鼠标在底部状态栏上移动时，只有悬停目标真的变化才会触发重绘。
- **更新内容页（v1.15.0）**：版本变化后的第一次启动，开屏动画结束会紧接着在备用屏播放 lusion 风格的「WHAT'S NEW」页 —— 大字流水灯 `APICODE` 字标、从中心展开的强调线、`v版本 WHAT'S NEW · 更新内容` 徽标、逐条从右侧缓入的版本亮点（标签配色：橙 / 青 / 紫 / 绿 / 黄）以及底部进度条；默认停留 6 秒，任意键跳过，Ctrl+C 退出。每个版本只展示一次（记录在 `~/.api-usage-tracker/whats-new-state.json`）；`--no-whats-new`、`APICODE_NO_WHATS_NEW=1` 可关闭，`--whats-new-duration <秒>` 或 `APICODE_WHATS_NEW_DURATION` 调整时长；`/whats-new` 可随时查看纯文本版。
- 旧的长按确认 / 圆环扫描 / 语音开屏 `src/splash.js`、`src/splash-voice.js` 仍保留在仓库里，启动流程不再加载它们。

## 全屏对话界面：底部固定输入区

TTY 下默认使用全屏备用屏界面（`REPLDockUI`），对话正文在上方滚动，底部固定 5 行：

| 行 | 内容 |
|---|---|
| 上边框 | `╭─ ▌ APICODE` 流动字标 + 边框扫光（忙碌时高亮） |
| 输入行 | `│ > ` + 输入内容（超过 50 字的粘贴折叠为占位符，发送时自动展开） |
| 下边框 | `╰───…───╯` |
| 会话统计条 | ` 会话: N tokens ($费用) ` —— 只统计**本次会话**累计的 token 与费用，灰色字体、无底色高亮；不写入对话正文、不随滚动，切换会话或 `/clear` 后归零 |
| 状态栏 | 可点击的 chips：`model: …`、`style: …`、`think: …`、`mode: …`（非 default 时）、`help`、`clear`；右侧显示 `Enter 发送 · / 命令` 等当前提示 |

- chips 支持鼠标悬停高亮（平滑渐入）与点击：点 `help` 发送 `/help`，点 `clear` 发送 `/clear`，其余同对应斜杠命令。
- 页头信息行（`AI 对话 CLI · 模型 … v版本`）下方是细横线，`输入 /help 查看命令` 提示放在细横线右侧同一行；终端过窄时才单独成行。
- 每帧只在行内容变化时才重写该行，并配合同步输出避免闪烁（见上文「防闪烁渲染」）。
- **输入增强**：`@` 文件补全、`#` 快捷记忆、`/vim` vim 模式（normal 下 h/j/k/l、w/b、0/$、x、dd、cc、D、C、i/a/A/I/o/O、gg；Esc 进入 normal）、Ctrl+J / Shift+Enter 多行输入、Markdown 代码高亮、彩色 diff、OSC 8 可点击文件链接。
- **常驻任务清单**：模型调用 `todo_write` 后，任务清单以面板形式常驻在输入框上方（☑ / ◐ / ☐ 状态），完成或清空后自动消失；`/todo` 查看完整清单。

## 字标：大字彩色流水灯（`src/wordmark.js`）

- 所有出现 APICODE 的地方统一走 `src/wordmark.js`：5 行块状大字字形（横向 9 列宽、2 列粗笔画，整词宽 67 列）+ 循环色环（橙→琥珀→黄→绿→青→蓝紫→紫→玫红）横向流动 + 灯珠高光；终端宽度不足 70 列时退回单行 `▌ APICODE` 流水灯。
- 出现位置：开屏动画、对话衔接动画、对话页头（大字字标，约 12fps 流动）、输入框上边框 `▌APICODE`、配置 / 模型选择页品牌页头、固定输出界面页头、旧版全屏 UI 页头与 `apicode agent` 旧入口横幅。
- 颜色等级 0（`NO_COLOR` / 非 TTY）下只输出纯文本字形，不带任何转义序列；颜色按 8 级量化，`fgSeq` 缓存有界。

## 跳转页面：居中排版（无动画）

除**选择供应商**（`pickPreset`，保持原样贴左）和**对话界面**本身以外，跳转页面（选择 API 配置 / 删除配置 / 选择模型 / 添加配置向导）仍由 `src/ui-fx.js` 负责排版与配色：

- **居中**：按**显示列**计算偏移，不用 `String.length` —— 中文与全角字符占 2 列，用字符数居中会整体偏右。列表按**最宽一行**整体平移（逐行各自居中会把编号打散成锯齿）；提示行 `请选择 (…)` 用同一个补白，光标才会落在列表左边界下方。终端比内容还窄时自动放弃居中、退回贴左排版，并把每行按显示列裁剪（越界即物理折行，会把整屏排版打乱）。
- **静态等待提示**：会等待的步骤（拉 `GET /models`、验活）只打一行静态的 `▌ 正在…` 提示，请求结束就把那一行擦干净；不再有来回扫描的载入动画，也没有 `transition()` 的跳转等待（该函数保留为空操作）。
- **主题（参考 lusion.co）**：近黑底、米白字、单一橙色强调（`#ff6a2b`）+ 低饱和灰做次要信息。页头是「橙色竖块 `▌` + 大字彩色流水灯 `APICODE` + 版本号 + 细横线」；对话界面顶部边框的字标也是流动的 `▌ APICODE`。

## Agent 风格（/style）

`/style` 切换 AI 的**表达风格**，内置两种预设：

| id | 名称 | 说明 |
|---|---|---|
| `code` | Code 模式（默认） | 简洁中文技术说明；system prompt 与未启用本功能时逐字节一致 |
| `neko` | 猫娘模式 🐱 | 只把说话方式换成猫娘，代码能力、工具纪律、危险操作确认全部不变 |

```
You: /style                          ← 输入 /style 回车，面板出现在输入行下方
> 
  Code 模式（当前）   默认技术风格：简洁中文说明 + 可运行代码
▶ 🐱 猫娘模式        代码能力完全不变，只把说话方式换成猫娘
  第 2/2 项 · ↑↓ 选择 · Enter 或数字确认 · Esc 取消 · 当前：Code 模式

  → /style neko                      ← 再按一次回车才真正切换
🐱 ℹ️  已切换到 🐱 猫娘模式（代码能力与危险操作确认保持不变；/style 可再选，/style code 切回默认）
```

- 用的就是输入 `/` 时那套候选面板：`↑↓` 移动、`Enter`/`Tab`/数字 `1`·`2` 确认、`Esc` 取消并保持原风格。
- 不想按两次也可以直接带 id：`/style neko`、`/style code`。终端窄到画不出面板时，自动退回静态列表。

猫娘模式的边界（写在 `src/styles.js` 的风格段落里）：

- 只作用于「怎么说」：句末可以加「喵」、语气轻松，但结论仍须准确可执行；闲聊类回答 2~4 句最自然，技术回答该长就长。
- **严禁**把「喵」或颜文字放进代码块、终端命令、文件路径、diff、JSON 与工具参数、报错原文、日志 —— 这些必须原样可复制，不能污染要提交的内容。
- 不削弱安全边界：危险操作照旧弹 y/n 确认，报错与警告不会被语气淡化；被问到使用的模型时仍如实回答。
- 本地 UI 里只有信息类提示（`ℹ️`）会加 🐱 前缀；**报错和确认框文案保持原样**，统计栏会常驻显示当前风格。
- 说「正常说话 / 别猫娘了」模型会立刻回到纯技术表达；`/style code` 是彻底切回。
- 加第三种风格：往 `src/styles.js` 的 `STYLES` 里加一项即可（默认风格必须返回空串），其余代码不用动。

选择持久化在 `~/.api-usage-tracker/config.json` 的 `style` 字段，下次启动自动生效；无效值回落 `code`。

## 技能（Skills）

### 手动加载（推荐用法）

在输入行敲 `/`，输入行下方立刻浮出候选面板（**斜杠命令 + 全部技能**都在里面）。继续打字实时过滤（技能名前缀 > 名字包含 > 描述包含，中文描述也能搜）：

| 键 | 作用 |
|---|---|
| 打字 / 退格 | 实时过滤，窗口回到顶部 |
| `↑` `↓` | 逐条移动，走到窗口边缘时自动滚动 |
| `PgUp` `PgDn` | 整页翻（几百个技能也能几秒翻到底） |
| `Home` `End` | 跳到第一条 / 最后一条 |
| `Enter` / `Tab` | 选中高亮项（技能→加载进上下文；命令→填入输入行） |
| `Esc` | 收起面板（已输入内容保留） |

**回车即把该技能的 `SKILL.md` 全文加载进上下文**：

```
> /
▶ /help  显示帮助
  /clear  清空会话
  /model  查看/切换模型
  /style  切换 Agent 风格
  /skills - 技能状态
  /exit   返回对话界面（会话保留）
  /quit   退出 apicode（同 Ctrl+C）
  accessibility — 使用 WCAG 2.2 AA 级标准设计、实现和审计…
  agent-architecture-audit — 针对 Agent 和 LLM 应用的全栈诊断…
  agent-eval — 在自定义任务上对编码 Agent 进行对比评估…
  ↑↓ 选择 · PgUp/PgDn 翻页 · Home/End 首尾 · Enter 接受 · Esc 关闭 · 第 1/336 项 · 匹配技能 330 个

（打字 kotlin → ↓ 选中 → 回车）
  ✓ 已选入技能 kotlin-testing（9214 字符）—— 下一条消息发出时会自动带上它的 SKILL.md 指令
> 帮我把这个模块的测试补齐
```

你选中的技能会先进「待发送队列」，在你下一次按回车发消息时拼在消息最前面一起发出，之后留在对话历史里持续生效（`/clear` 卸载）。面板行数随终端高度自适应，宽度按显示列裁剪，任何一行都不会挤到换行。

### 自动加载（模型侧兜底）

启动时同样会扫描技能并把「技能名索引」注入系统提示；任务明显匹配某个技能时，AI 会自己调用 `load_skill(name)` 读取全文再照做，无需你手动选。

- 项目级（优先，可覆盖同名全局技能）：`./.zcode/skills/`、`./.agents/skills/`、`./.claude/skills/`
- 全局级：`~/.zcode/skills/`、`~/.agents/skills/`、`~/.claude/skills/`
- 每个技能是一个含 `SKILL.md` 的目录，顶部 `---` frontmatter 里的 `name` / `description` 被用作索引
- 技能目录增删后用 `/skills all` 重扫，不必重启

### 成本说明

- 名字索引按字符预算自适应：技能少时每行带描述，技能很多（本机 330 个）时自动降级为只列名字，约 +3K token/请求
- 技能正文一旦进入对话历史，之后**每轮都会重发**（单个技能约 5–20K 字符），这是「加载进上下文」的固有代价；不需要时用 `/clear` 清掉
- 技能自带的脚本由 AI 通过 `run_shell` 在技能目录内执行（同样走危险操作确认）

## v1.13.0 新增能力（安全 / 会话 / 子 Agent / 协议 / 可观测性）

- **沙箱执行**：`--sandbox soft|on|auto`（配置 `sandbox`），Linux 使用 bubblewrap、macOS 使用 seatbelt 隔离 shell 命令，自动剥离含密钥的环境变量，并拦截 `rm -rf /` 等危险命令
- **密钥保护**：配置文件中的 API Key 以 AES-256-GCM（`enc:v1:`）加密存储，读取时透明解密；日志、trace、工具输出自动脱敏
- **会话恢复与导出**：`apicode -p --resume <id|last>`、`--continue`、`--save-session`、`--session-id`；`/export` / `/import` 导出导入会话
- **步骤检查点**：每步编辑前自动快照，`/checkpoints` 查看，`/rollback step-N` 回滚到任意步骤；`git worktree` 隔离工作区
- **权限分级**：`--permission-mode default|acceptEdits|plan|bypassPermissions`，`acceptEdits` 自动放行文件编辑，shell 仍需确认
- **类型化子 Agent**：`.apicode/agents/*.md`（frontmatter：name / description / model / tools / reasoning / background）；`task` 支持 `subagent_type` 与 `background`，配合 `parallel_tasks`、`task_status`、`task_cancel`
- **编辑与代码智能**：`apply_patch`（unified diff）、`notebook_edit`（.ipynb）、编辑后 LSP 诊断回灌、确认框内 diff 预览
- **模型与协议**：OpenAI Responses API（`--protocol responses`）、429/5xx 指数退避并遵守 Retry-After、费用预算（`--max-cost`）
- **工具生态**：`apicode mcp-serve` 将 apicode 作为 MCP Server 暴露；自定义斜杠命令 `.apicode/commands/*.md`；自定义工具 `.apicode/tools/*.js`
- **CI 与非交互**：`--json-schema` 结构化输出校验；`/cost` 与成本明细；OpenTelemetry OTLP span 导出（`OTEL_EXPORTER_OTLP_ENDPOINT`）
- **TUI**：Markdown 代码高亮、彩色 diff、可点击文件链接（OSC 8）、`#` 快速写入记忆
- **SDK 与类型**：`exports` 入口与 `index.d.ts` / `sdk.d.ts` 类型声明

## v1.14.0 新增能力（浏览器 / 桌面 / 视频 / TUI / 推理续传 / 符号索引）

- **浏览器自动化**：`browser_open` / `browser_snapshot` / `browser_click` / `browser_type` / `browser_screenshot` / `browser_eval` / `browser_close`，零依赖通过 Chrome DevTools Protocol 驱动本机 Chrome / Edge / Chromium（可用 `APICODE_BROWSER_PATH` 指定浏览器）
- **Computer Use（桌面控制）**：`computer_screenshot` / `computer_click` / `computer_type` / `computer_key`，Windows 使用系统 PowerShell，macOS 使用 screencapture / cliclick，Linux 使用 scrot / xdotool
- **视频抽帧**：`video_frames` 调用本机 ffmpeg 均匀抽帧（默认 6 帧），再用 `read_image` 逐帧查看
- **符号索引搜索**：`search_symbols` 按名称检索函数 / 类 / 方法 / 变量 / 类型定义，支持 JS/TS/Python/Go/Rust/Java/C#/Ruby/PHP/C/C++/Swift
- **TUI 增强**：输入框 `@` 文件补全（↑↓ 选择、Enter/Tab 补全路径）、常驻任务清单面板（todo_write 自动显示在输入框上方）、vim 模式（`/vim` 或 config `vim: true`，Esc 进入 normal，i/a/A/I/o/O 返回插入，dd/cc/x/D/C 等）、多行输入（Ctrl+J / Shift+Enter 换行，↑↓ 跨行移动）
- **推理续传**：OpenAI 兼容推理模型（DeepSeek reasoner 等）在工具回合回传 `reasoning_content`；Anthropic 扩展思考保留 thinking 块（`preserveReasoning: false` 可关闭）
- **GitHub Action PR 评审**：`.github/workflows/pr-review.yml` 在 PR 打开/更新或评论 `/apicode review` 时用 apicode 生成评审并回帖
- **stream-json 格式文档**：见 [docs/stream-json.md](docs/stream-json.md)

## v1.15.0 新增能力（更新内容开屏页）

- **更新内容页**：每次版本更新后，开屏动画结束会紧接着播放 lusion 风格的「WHAT'S NEW」页（大字流水灯字标 + 逐条缓入的版本亮点 + 底部进度条，任意键跳过），每个版本只展示一次
- **/whats-new 命令**：随时在对话中查看当前版本与历史更新内容
- **关闭方式**：`--no-whats-new`、`APICODE_NO_WHATS_NEW=1`，或 `--whats-new-duration <秒>` 调整停留时长
- **修复**：输入行 vim 指示器导致的启动报错

## v1.20.6 新增能力（大仓库语义向量索引 · 跨文件理解）

- **真正的语义向量索引**：新增 `src/vector-index.js`，按函数 / 类 / 方法符号边界把源码切成带行号的块（超大符号按 60 行窗口、10 行重叠切分），调用 OpenAI 兼容的 `/embeddings` 接口生成向量（默认 `text-embedding-3-small`，可用 `config.embeddings` 或环境变量 `APICODE_EMBEDDINGS_API_KEY` / `APICODE_EMBEDDINGS_BASE_URL` / `APICODE_EMBEDDINGS_MODEL` 自定义端点、模型、维度、批量大小与并发请求数）
- **增量持久化缓存**：向量以 Float32 base64 紧凑存储在 `~/.api-usage-tracker/cache/vector-index/<rootHash>.json`，按文件 mtime + size 与块内容哈希复用——无改动时零 embedding 请求，改动文件只重嵌变化的块；单次运行默认最多新嵌入 600 块（`embeddings.maxChunksPerRun` 或 `vector_index` 工具的 `max_chunks` 可调），大仓库分批构建、剩余块下次自动继续
- **`search_code` 接入向量检索**：`mode=auto`（默认）在已配置 embedding 时走向量余弦相似度，返回最相似的文件、行号范围与符号名，并沿 import 依赖补充「相关文件」（谁引用它 / 它引用谁），增强跨文件理解；`refresh: true` 强制重建索引；`mode=keyword` 保持原 TF-IDF 检索
- **自动回退**：未配置 embedding、鉴权失败或接口不可用时自动回退 TF-IDF 并给出提示，完全离线可用；Anthropic 主 API 的 key 不会自动用于 embeddings，需要在 `config.embeddings` 中单独配置
- **索引管理工具 `vector_index`**：`status` 查看模型 / 维度 / 块数量与配置，`build` 增量（`refresh: true` 全量）建立索引，`clear` 清空该仓库缓存

配置示例（`~/.api-usage-tracker/config.json`）：

```json
{
  "embeddings": {
    "apiKey": "sk-...",
    "baseUrl": "https://api.openai.com/v1",
    "model": "text-embedding-3-small"
  }
}
```

> 不配置 `embeddings` 时，若当前对话使用的是 OpenAI 兼容 API，会自动复用其 `apiKey` / `baseUrl` 作为 embedding 端点。

## v1.20.5 新增能力（代码完成能力与工程质量保障升级 · 测试随仓库提交）

- **编辑后自动 lint / format 检查**：每次写文件 / 编辑 / 批量编辑 / AST 编辑 / 打补丁 / Notebook 编辑后，自动检测并运行项目已配置的 eslint、prettier、ruff、flake8、black、gofmt（优先使用本地 `node_modules/.bin`，未安装工具时静默跳过）；发现的问题直接追加到工具结果里回灌给模型修复，`config.autoLint: false` 可关闭
- **可选自动格式化**：`config.autoFormat: true` 时编辑后自动调用项目格式化工具写回（默认关闭，只做 `--check` / `-l` 只读检查）
- **测试 / 构建失败摘要**：`run_tests` / `run_build` 失败时自动提取【失败摘要】（node:test `✖` / `not ok`、Jest `FAIL` / `●`、pytest `FAILED` / `ERROR`、Go `--- FAIL`、Mocha、Cargo 以及 Error / 断言 / TypeScript 错误行），放在完整输出之前，模型先看摘要定位再修复
- **只读代码评审工具 `code_review`**：自动收集 git diff 与改动文件，先静态扫描冲突标记、`debugger`、`console.log`、Python `print()`，再启动只读子 Agent（仅允许 `read_file` / `grep` / `git_diff` 等只读工具）评审正确性、边界条件、错误处理、安全与可维护性；不修改任何文件
- **质量规范写入系统提示**：新增最小改动原则（不顺手重构无关代码）、完成后自检清单（未使用 import / 变量、调试输出、遗留 TODO / FIXME、冲突标记、临时文件与硬编码密钥）、编辑后自动检查说明，以及大改动 / 核心模块汇报前调用 `code_review` 的要求
- **测试进入仓库与 CI**：`test/*.test.js`（25 个测试文件、230+ 用例）随仓库提交；GitHub Actions CI 在 Linux / macOS / Windows 上新增 `npm test` 步骤，每次推送都会运行全部测试

## v1.20.4 新增能力（上下文管理与压缩加强 · 子 Agent 调度成熟度 · 会话界面修复）

- **渐进式自动压缩**：上下文用量达到阈值 70% 时提醒一次（可用 `/compact` 或 `/compact partial`）；达到阈值时先做局部压缩（零模型调用，只截断较早的大工具输出），仍超阈值再调用模型做完整摘要
- **摘要保留最近对话 + 状态快照**：完整压缩保留最近一段完整对话（从普通用户消息开始的安全尾部，默认 4 条，`config.compactKeepRecent` 可调），并在摘要中附上任务清单与本次已修改文件快照；英文对话自动使用英文摘要指令与英文摘要包装
- **摘要失败兜底**：摘要器不可用或失败时自动丢弃最旧消息（保留 system 提示 + 最近对话），不会因压缩失败直接超上下文；单个工具结果超过 60000 字符时保留头尾、中间截断（`config.toolResultMaxChars` 可调，0 关闭）
- **子 Agent 调度器**：新增会话级任务调度器（`src/task-scheduler.js`）——子 Agent（含 `parallel_tasks` / `orchestrate` / 后台任务）受全局并发上限约束（默认 4，`config.subagentConcurrency` 或 `APICODE_SUBAGENT_CONCURRENCY` 可调），超出自动按优先级排队（`task.priority`）；嵌套子任务复用当前槽位，不会死锁
- **后台任务进度 / 超时 / 完成通知**：后台子 Agent 记录已调用工具次数、最近工具与 tokens 统计；支持超时（`task.timeout_sec` 或 `config.subagentTimeoutSec`，超时状态为 `timeout`）；完成后写入通知队列，主循环下一步自动把结果交给模型，不必反复轮询 `task_status`
- **parallel_tasks 增强**：支持单任务重试（`retries`）与超时（`timeout_sec`），汇总头部显示成功 / 失败数量并截断过长结果（`max_result_chars`，默认 4000）；子 Agent 使用独立的任务清单与已读文件副本，不再串改父 Agent 的 `todo_write`；`task_status` 展示进度、tokens 与调度器运行 / 排队情况
- **会话界面修复**：修复任务清单面板显示成彩色 `[object Object]` 的问题；修复工具调用块未进入折行缓存导致思考链 / 工具详情无法点击展开的问题；任务清单热区不再拦截正文折叠行的鼠标点击

## v1.20.3 新增能力（跨平台沙箱加固 · PR 评审意见处理 · 内联 diff 逐块接受/拒绝）

- **Linux bubblewrap 加固**：只读根文件系统，仅项目根与临时目录可写；独立 IPC / UTS / PID 命名空间；默认 `--unshare-net` 禁网（`sandboxNetwork: true` 放开）
- **macOS seatbelt 加固**：默认 `(deny network*)`，写白名单覆盖项目根、`/private/tmp`、`/private/var/folders` 及自定义临时目录
- **沙箱探测**：实际运行 `bwrap` / `sandbox-exec` 探测可用性（user namespace 被禁用或策略禁用时给出原因）；`sandbox=on` 探测失败拒绝执行，`auto` 回退软沙箱；新增 `apicode sandbox [--mode] [--network] [--json]` 查看当前沙箱状态
- **PR 评审意见**：`apicode pr-fix` 读取 reviews、行内 review comments 与普通评论（过滤机器人）；检查全绿但有未处理评审时也会调用 Agent 逐条修复
- **逐条回复**：`--reply` 在修复推送后逐条回复评审（行内评论走 replies 接口，其余合并回复）；`--no-reviews` 关闭评审处理；`--dry-run` 展示待处理评审
- **内联 diff 评审**：会话界面每个 hunk 带 `[接受]` `[拒绝]` 按钮——拒绝立即从文件回退该块并保留其余已接受改动，再点接受可恢复；文件头实时显示有效 `+N -N` 与已拒绝块数

## v1.20.2 新增能力（会话界面内联 diff · AI 修改代码实时可见）

- **内联 diff**：AI 修改文件时，会话界面的工具块直接显示彩色 diff——删行红色、增行绿色、`@@` 青色、上下文灰色，文件头带 `+N -N` 统计；无需点击展开，超过 80 行自动折叠并提示
- **覆盖全部改动工具**：`edit_file`、`write_file`（新建 / 覆盖）、`batch_edit`、`apply_patch`、`ast_edit`、`notebook_edit` 都会记录改动前后 diff；一次改动多个文件时每个文件单独一段
- **互不干扰**：并行工具调用各自记录 diff；普通终端模式与 `apicode -p` 非交互模式同样打印彩色 diff

## v1.20.1 新增能力（复杂任务编排 · 自动 PR 修复闭环 · 视觉回归验证）

- **复杂任务编排（orchestrate 工具）**：用 DAG 描述多步骤任务，每个步骤可声明 `depends_on` 依赖；按拓扑层级自动并行执行（`concurrency` 控制并发数），失败自动重试（步骤级或全局 `retries`），上游步骤结论自动注入下游提示词；`on_failure: continue` 可让失败步骤不阻塞其他分支；`worktree: true` 让步骤在独立 git worktree 中执行
- **编排可观测**：执行状态实时持久化到 `.apicode/orchestrations/<id>.json`，结束后返回逐步状态、尝试次数、失败原因与各步骤结论；子 Agent 新增 `cwd` 参数，可在指定目录（如 worktree）中工作
- **自动 PR 修复闭环（`apicode pr-fix [PR编号]`）**：读取 PR 的 check-runs 与 commit status 并等待检查完成；有失败时汇总失败日志与 PR 改动文件，调用 Agent 修复 → 自动 `git add/commit/push` → 复查，直到全部通过或达到 `--max-rounds`（默认 3 轮）
- **PR 修复选项**：`--dry-run` 只查看失败项与将发送给 Agent 的修复指令；`--json` 输出结构化结果；`--repo owner/name`、`--token`、`--wait-seconds`、`--poll-ms`、`--no-push` 可调；未指定编号时按当前分支查找打开的 PR
- **视觉回归验证（`visual_check` / `visual_approve` 工具与 `apicode visual <test|approve|list>`）**：无头浏览器截图与 `.apicode/visual/` 下的基线逐像素对比，输出差异像素比例、差异区域 bbox 与高亮 diff 图；首次运行自动创建基线，`--update` 更新基线，`approve` 批准最近一次截图
- **纯 JS 图像处理**：内置 PNG 解码 / 编码（Node zlib，无额外依赖）；`--threshold`（允许的差异比例，默认 0.001）与 `--pixel-threshold`（单像素色差，默认 16）可调，`--full-page` 截整页；基线、最新截图与差异图分别保存便于排查

## v1.20.0 新增能力（Hub 鼠标点击与按钮 · 发布时选择要上传的文件）

- **鼠标操作**：Hub 全屏界面支持鼠标点击——单击条目选中，双击打开操作菜单，点击菜单项直接执行，滚轮滚动列表；底部新增按钮栏（搜索 / 分类 / 刷新 / 安装 / 发布 / 退出），无需只靠键盘
- **发布面板**：按 `p` 或点击「发布」进入，自动扫描本地可发布的插件 / 技能目录，点击目录切换，点击文件（或空格）勾选要上传的文件，支持全选 / 全不选 / 反选；点击「发布所选」或 Enter 提交 PR
- **按需上传**：`apicode hub publish <目录> --files a,b`（或 `hubPublish(dir, { files })`）只上传勾选的文件，并校验必需文件（插件需 `apicode-plugin.json` 与入口文件，技能需 `SKILL.md`）
- **创建自己的插件**：命令行 `apicode create <名称> [描述] [--type plugin|skill] [--template tool|command|hook] [--publish|--local|--global]` 生成插件 / 技能骨架；对话里输入 `/create <名称> [需求...]`（别名 `/creat`）创建后直接把需求交给 apicode 编写；Hub 里点击「创建」按钮（`n`）填写名称 / 类型 / 模板后创建，回到聊天区继续制作
- **发布或自用**：`/publish [目录]` 选择「发布到插件市场」或「仅自己使用（安装到当前项目 / 全局）」；`apicode create ... --publish` 创建后直接提交 PR，`--local` / `--global` 创建后直接安装给自己使用

## v1.19.0 新增能力（插件市场 Hub 全屏新界面 · 贡献者 / 提交时间 / 简要内容）

- **独立全屏界面**：输入 `/hub` 或 `apicode -hub` 后进入独立全屏界面（备用屏），不再挤在聊天区；深色底 + 漂移点阵 + 动画 HUB 大字标题 + 橙色强调线，风格参考 lusion.co
- **贡献者 / 提交时间 / 简要内容**：列表每项显示贡献者、提交时间（如 `12 小时前`）与简介；详情面板通过 GitHub API 读取该条目最近一次提交（作者、时间、提交说明），失败时回退到索引的 `updatedAt`
- **操作**：↑↓ / j k 选择，Enter 打开操作菜单（安装到当前项目 / 安装到全局 / 卸载 / 完整详情），`s` 搜索，`t` 切换分类（全部 / 插件 / 技能），`r` 刷新，`i` 安装，`u` 卸载，`d` 详情，`q` 退出；宽屏（≥112 列）左右两栏同时显示列表与详情
- **兼容**：REPL 内自动挂起 / 恢复底部 UI；终端过小、无颜色或非 TTY 时自动退回原交互；`apicode hub --plain` 强制纯文本列表

## v1.18.0 新增能力（输出不再半途而废：自动续写不限次数 · max_tokens 更高 / 可设不限）

- **自动续写不限次数**：输出被 max_tokens 截断后默认一直自动续写，直到模型完整输出、任务完成才停；续写不占用 maxSteps 工具步数。需要限制时可用 `config.maxAutoContinue` 或环境变量 `APICODE_MAX_AUTO_CONTINUE`
- **单次输出上限更高**：模型表细分 DeepSeek（reasoner/r1 与 chat/v3/flash 最高 65536），Qwen / GLM / Moonshot / Kimi / Yi 提升到 32768；显式设置的 `maxOutputTokens`（含 `--max-tokens <n>`）不再被模型表截断
- **可设为不限**：`maxOutputTokens: "max"` / `-1` / `Infinity`、环境变量 `APICODE_MAX_OUTPUT_TOKENS=max`、或 `apicode -p --max-tokens max`，用尽上下文窗口余量（窗口 − 输入 − 安全余量 − 思考预算）
- **服务商上限自适应**：若服务商拒绝过大的 max_tokens（400），自动逐步调低（先降到模型表上限，再减半）并重试同一轮，无需手动改配置
- **截断提示改进**：工具调用参数被截断丢弃时，续写提示改为要求模型重新发起该调用或拆分成多次较小的调用（如分段写入文件）；上下文压缩请求的 max_tokens 也改为按模型窗口自适应

## v1.17.0 新增能力（AST 语义理解 · Windows 文件系统级隔离 · GitHub 插件市场 Hub）

- **AST / 语义级代码理解**（`src/code-index.js`，依赖 `typescript` 编译器 API）：JS / JSX / TS / TSX 用 `ts.createSourceFile` 解析真实语法树，提取定义（函数 / 类 / 方法 / 属性 / 变量 / 接口 / 类型 / 枚举 / 命名空间，带签名与导出标记）、引用（call / member / read / write / new / type / component / extends，带接收者与 local / import / member / global 归属）、调用边（`fn()`、`obj.fn()`、`this.fn()`、`new Cls()`、JSX 组件）与 ESM / CommonJS 导入导出；其他语言退化为结构化正则。索引按 mtime 增量缓存在 `~/.api-usage-tracker/cache/code-index/`
- **新工具**：`find_definition`（跳转到定义）、`find_references`（查找引用）、`file_outline`（文件大纲）、`call_graph`（入向 / 出向 / 双向调用图）；`repo_map` 的 JS/TS 符号也改用 AST 提取
- **Windows 文件系统级隔离**（`sandbox-appcontainer.ps1`，`win-appcontainer`）：shell 命令运行在 AppContainer 中，只能读写项目根与专用临时目录（按 AppContainer SID 授予 ACL），项目外文件（用户目录 / 其他项目）读写均被拒绝；默认无网络（`sandboxNetwork: true` 才授予 internetClient 能力），并叠加 Job Object 的进程数 / 内存限制；`sandboxFsIsolation: false` 可退回仅 Job Object（`win-job`）
- **GitHub 仓库内置插件市场**：`marketplace/` 目录（`index.json` + `plugins/<name>/` + `skills/<name>/` + README / CONTRIBUTING），社区开发者提交的插件只落在 `marketplace/` 下、不碰 agent 本体；`Marketplace` 工作流自动校验（`scripts/validate-marketplace.js`）并检查 PR 只改 `marketplace/`
- **Hub**：`apicode -hub` / `apicode hub` 进入交互式市场（浏览 / 搜索 / 下载 / 安装 / 卸载 / 上传），REPL 里 `/hub` 用底部选择面板完成同样操作；`apicode hub publish <目录>` 或 `/plugin publish <目录>` 通过 GitHub API 在 `marketplace/` 下提交文件、更新 `index.json` 并自动开 PR
- **插件管理**：`/plugin` 选择要加载（启用）的插件，状态持久化到 `~/.api-usage-tracker/plugins-state.json` 并热重载工具与 hooks；插件导出的 `commands` 接入斜杠命令（如示例插件 `/hello`）；支持 `/plugin enable|disable|install|remove|publish` 与 `apicode plugin enable|disable|publish`
- **离线自检**：`apicode bench` 增加到 17 项（新增 AST 索引、AppContainer 参数、marketplace 目录校验）

## v1.16.0 新增能力（补齐全部差距：路由 · 索引 · 沙箱 · 浏览器 · 语音 · 市场 · 基准）

- **自动模型路由**：配置 `routing: { enabled, simple, default, complex, rules: [{ pattern, model }], longChars }`，每轮按关键词 / 长度 / 工具轮次自动选择模型（仅作用于本次 run，结束后恢复用户选择的模型）
- **提示缓存优化**：OpenAI 官方端点自动附带稳定的 `prompt_cache_key`（system + 工具 + 项目根哈希）；DeepSeek / 通义等自动前缀缓存网关保证 system 消息位于首位且稳定
- **代码理解**：`repo_map` 仓库地图（符号 + import 依赖边 + 重要性排序 + 增量缓存）、`search_code` TF-IDF 语义检索；LSP 自动探测项目语言并选用已安装的默认服务器（`lsp.autoInstall: true` 可自动 `npm install -g`，或运行 `apicode lsp-install`）
- **Windows 系统级沙箱**：PowerShell 可用时以 Job Object 运行 shell 命令（进程数 / 单进程内存上限、关闭即终止整棵进程树），配合环境变量清洗与危险命令检查；`sandbox: auto|on` 自动启用
- **浏览器增强**：多标签页（`browser_tabs`）、网络请求捕获与拦截（`browser_network`：block / mock / wait）、按文本点击（`browser_click_text`）、滚动（`browser_scroll`）；截图 + `read_image` + `browser_click` 坐标可实现视觉定位点击
- **终端内联图片**：`src/term-image.js` 支持 iTerm2（OSC 1337）、Kitty 图形协议与 Sixel（img2sixel / chafa）；`config.inlineImages: true` 时 `read_image` 直接显示给用户；`apicode image <文件>` 可单独预览
- **语音与视频输入**：`transcribe_audio` 工具与 `apicode voice <文件>`（`config.audio: { baseUrl, apiKey, model, language }`）；麦克风录音支持 ffmpeg / sox / arecord
- **Notebook 执行**：`notebook_execute` 通过本机 jupyter（nbconvert）执行全部单元格并回写输出
- **新 hooks 事件**：`SessionStart`、`SessionEnd`、`PreCompact`（可取消压缩 / 追加摘要要求）、`SubagentStop`、`Notification`
- **持久化与记忆**：后台子 Agent 任务写入 `~/.api-usage-tracker/subagent-jobs/`，重启后仍可 `task_status` 查看（未完成的标记 interrupted）；长期记忆支持 TF-IDF 语义检索，并在用户消息含「记住 / 以后都 / 偏好」等措辞时自动写入项目记忆（去重，`autoMemory: false` 可关闭）
- **技能 / 插件市场**：`apicode skill list|search|install|remove`、`apicode plugin list|search|install|remove`，来源支持本地目录 / git 仓库 / npm 包（`--global` 安装到用户目录）；插件清单 `apicode-plugin.json` 可声明 tools 与 hooks
- **基准测试**：`apicode bench`（离线自检 14 项）、`apicode bench --live [--tasks file.json] [--json]`（真实模型评测），CI 增加离线 bench 步骤

##  与主流 Agent 的多维能力对比（v1.20.6）

按 17 个维度对当前版本与主流编码 Agent 做 0–10 分评估（总分满分 170）。分数为主观评估，用于看功能覆盖与差距方向，不是公开 benchmark 成绩。v1.20.5 为代码质量与测试工程加固，v1.20.6 新增语义向量索引与跨文件 import 关联，`代码理解与检索` 从 7 提升到 8，总分 117 → 118。

| 维度 | apicode 1.20.6 | Claude Code | Codex CLI | Cursor | Devin | OpenHands |
|---|---:|---:|---:|---:|---:|---:|
| 模型能力 / 模型与 Agent 联合调优 | 6 | 10 | 10 | 9 | 8 | 7 |
| 代码理解与检索（AST / 语义 / 大仓库） | **8** | 9 | 8 | 10 | 8 | 7 |
| 编辑体验与内联 diff 可见性 | 9 | 8 | 8 | 10 | 7 | 6 |
| 子 Agent / 任务编排（DAG、并行、worktree） | 10 | 8 | 7 | 6 | 7 | 6 |
| 后台任务 / 长任务自动续跑 | 10 | 7 | 8 | 5 | 10 | 8 |
| 自动 PR 修复 / CI 闭环 | 9 | 8 | 9 | 5 | 8 | 7 |
| 视觉回归 / 浏览器验证 | 8 | 5 | 4 | 5 | 7 | 6 |
| 插件 / 技能 / MCP 生态 | 6 | 9 | 8 | 7 | 5 | 6 |
| IDE / 桌面 / Web 集成 | 2 | 9 | 8 | 10 | 4 | 3 |
| 云端异步执行 / 远程沙箱 | 2 | 8 | 9 | 7 | 10 | 8 |
| 团队 / 企业能力（SSO、审计、计费） | 3 | 8 | 8 | 8 | 8 | 6 |
| 权限 / 沙箱安全 | 7 | 9 | 9 | 6 | 9 | 8 |
| 跨平台（Windows / macOS / Linux） | 7 | 9 | 9 | 9 | 8 | 8 |
| 界面与易用性（TUI / GUI） | 8 | 8 | 7 | 10 | 6 | 5 |
| 模型中立 / 成本灵活 | 10 | 3 | 3 | 5 | 4 | 8 |
| 成熟度 / 社区 / 公开评测 | 4 | 9 | 8 | 9 | 7 | 6 |
| 中文支持 / 本地化 | 9 | 8 | 7 | 8 | 7 | 6 |
| **总分（满分 170）** | **118** | **135** | **130** | **129** | **123** | **111** |

**v1.20.5 / v1.20.6 带来的提升（117 → 118）：**

- **代码理解与检索 7 → 8**：新增真正的语义向量索引（按函数 / 类 / 方法分块 → OpenAI 兼容 embeddings → Float32 base64 持久化增量缓存 → 余弦相似度检索），`search_code` 结果附带沿 import 依赖的跨文件「相关文件」，并新增 `vector_index` 索引管理工具；未配置 embedding 时自动回退 TF-IDF
- **工程保障（不加维度分）**：v1.20.5 加入编辑后自动 lint / format 检查、测试 / 构建失败摘要、只读 `code_review` 评审与质量规范；测试随仓库提交并在三平台 CI 运行

**v1.20.3 / v1.20.4 带来的提升（111 → 117）：**

- **编辑体验 8 → 9**：内联 diff 支持逐 hunk「接受 / 拒绝」并立即回退；修复工具块不渲染、点击热区错位导致 diff 与详情不可见的问题
- **子 Agent / 任务编排 9 → 10**：会话级调度器（并发上限、优先级队列、嵌套复用槽位防死锁）、子 Agent 独立任务清单与已读文件副本、后台任务进度 / tokens / 超时与完成通知自动合并
- **后台任务 / 长任务续跑 9 → 10**：渐进式自动压缩（70% 提醒 → 局部压缩 → 全文摘要）、语言自适应摘要、保留最近完整对话与任务 / 已改文件快照、摘要失败兜底丢弃最旧消息、超长工具结果头尾截断
- **自动 PR 修复 8 → 9**：`apicode pr-fix` 处理 PR 评审意见（行内评论与普通评论）
- **权限 / 沙箱安全 6 → 7、跨平台 6 → 7**：bwrap / sandbox-exec / AppContainer 实际可用性探测，`sandbox=on` 探测失败拒绝执行，`auto` 回退软沙箱，`apicode sandbox` 查看状态

**优势与短板：**

- 强项：模型中立（10）、子 Agent 编排与长任务续跑（10）、编辑与内联 diff（9）、PR 闭环（9）、中文支持（9）、代码理解与检索（8）
- 短板：IDE / 桌面 / Web 集成（2）、云端异步执行（2）、团队与企业能力（3）、成熟度与公开评测（4）
- 与 Claude Code / Codex CLI 的差距主要在模型联合调优、生态与企业功能、云端执行；功能面上 apicode 在编排、长任务、PR 闭环与模型中立上更全

##  配置

配置文件存储在 `~/.api-usage-tracker/config.json`（API Key 写入时自动用 AES-256-GCM 加密为 `enc:v1:...`，读取时透明解密；可用环境变量 `APICODE_CONFIG_KEY` 指定主密钥）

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

## 浏览器自动化与 Computer Use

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

##  安全特性

危险操作会提示确认：

```
⚠ 需要确认：write_file
│ 新建文件: /path/to/file.js
│ 内容(150 字符, 前 20 行):
│ const express = require('express');
│ ...

执行吗？(y=同意 / n=拒绝 / a=本次全部同意 / s=始终允许并记住): 
```

- **细粒度权限规则**（`config.json` 的 `permissions` 字段）：`allow` / `deny` / `ask` 三组规则，格式如 `run_shell(npm test*)`、`write_file(secret/*)`、`edit_file`、`mcp__github__*`；优先级 deny > allow > ask。自动模式下 deny 与 ask 仍然生效。
- **记住选择**：确认时按 `s`（始终允许）会把对应规则写回 `~/.api-usage-tracker/config.json`，下次同类操作不再询问。也可以用 `/allow` 系列命令（见帮助）或直接编辑配置。
- **路径边界校验**：默认禁止读写项目根目录以外的路径（`allowOutsideProject: true` 或权限规则 `allow:write_file(../*)` 可放行）。
- **强制先读后写**：修改已存在文件前必须先 `read_file`（新文件可直接写）；`requireReadBeforeWrite: false` 可关闭。
- **Hooks 系统**：在 `config.json` 的 `hooks`、`~/.api-usage-tracker/hooks.json` 或 `<项目>/.apicode/hooks.json` 配置 PreToolUse / PostToolUse / UserPromptSubmit / Stop 命令；退出码 2 或输出 `{"decision":"deny","reason":"..."}` 可拦截，`{"additionalContext":"..."}` 可向对话注入上下文。`--no-hooks` 或 `/hooks off` 可禁用。
- **npm provenance**：自动更新时校验 npm attestations 证明与 tarball 摘要，不一致则拒绝安装（`requireProvenance` 可强制要求）。
- **权限分级**：`--permission-mode default|acceptEdits|plan|bypassPermissions`（或配置 `permissionMode`）。`acceptEdits` 自动放行文件编辑、shell 仍需确认；`plan` 只读；`bypassPermissions` 等同自动模式。
- **沙箱执行**：`--sandbox off|soft|on|auto`（或配置 `sandbox`），`apicode sandbox` 可查看当前平台实际生效的沙箱类型。`soft` 拦截 `rm -rf /` 等危险命令并剥离含密钥的环境变量；`on` / `auto` 在 Linux 使用 bubblewrap（只读根文件系统、仅项目根与临时目录可写、独立 IPC/UTS/PID 命名空间、默认 `--unshare-net` 禁网）、macOS 使用 sandbox-exec（seatbelt 写白名单 + 默认 `(deny network*)`）、Windows 使用 AppContainer。启动时会实际探测 `bwrap` / `sandbox-exec` 是否可运行：`on` 探测失败拒绝执行，`auto` 回退 soft（`sandboxNetwork: true` 放开网络）。
- **内联 diff 评审**：AI 修改文件后，会话界面直接显示彩色 diff 与每个 hunk 的 `[接受]` `[拒绝]` 按钮——拒绝立即从文件回退该块并保留其余已接受改动，再点接受可恢复；所有写文件工具仍会先备份原文件，可用 `/rollback` 整体回滚。
- **密钥保护**：配置文件中的 API Key 以 AES-256-GCM（`enc:v1:`）加密存储；日志、trace、工具输出自动对 API Key / Token / Bearer 等做脱敏。
- **自定义工具限制**：子 Agent 可用 frontmatter `tools` 限定可用工具集；`apply_patch` / `notebook_edit` / `browser_click` / `browser_type` / `browser_eval` / `computer_*` 均需确认。
- **自动更新校验**：启动时自动更新会先从 npm registry 下载 tarball 并做 SRI（sha512/sha256/sha1）完整性校验，校验失败绝不安装；`APICODE_NO_AUTO_UPDATE=1` 可关闭。

## 开发与发布

- 仓库包含运行时代码（`bin/`、`src/`、`index.js`、类型声明、文档）与测试（`test/*.test.js`）；本地临时验证脚本（`test-*.js`、`_*.html`）仍被 `.gitignore` 忽略。
- `package.json` 的 `files` 白名单只打包运行时代码，`npm publish` 不会把测试文件打进 npm 包，但测试会随 Git 仓库提交并在 CI 运行。
- CI（`.github/workflows/ci.yml`）在 Ubuntu / macOS / Windows 上做语法检查、CLI 启动自检、离线 bench 与 `npm test`（Node 22 / 24，Windows 仅 Node 24）。
- 发布：`npm publish --otp=<6位验证码>`。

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

##  贡献

欢迎提交 Issue 和 Pull Request！详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

- 开发测试：`npm test`（Node 内置测试运行器，`test/*.test.js`）
- 提交前请确保 `npm test` 全部通过，且不要提交本地临时文件（`test-*.js`、`_*.html`）

##  许可证

MIT License - 详见 [LICENSE](LICENSE)

##  相关链接

- [GitHub 仓库](https://github.com/Elc-2077/apicode)
- [问题反馈](https://github.com/Elc-2077/apicode/issues)
- [更新日志](../CHANGELOG.md)
- [图像功能详细文档](../README-IMAGE-SUPPORT.md)


---


Made with ❤️ by [Elc-2077](https://github.com/Elc-2077) and [aoye666](https://github.com/aoye666)

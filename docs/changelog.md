## v1.25.14 咨询与任务验收

- 普通咨询和主观评价不再触发额外的验收追问。开发中插入提问后，可以继续原任务。
- 验收提示说明测试未启动、执行失败、未发现用例或测试后又改动文件等原因，并给出处理建议。支持识别 Windows 的 `npm.cmd test`。
- 命令工作目录超出项目范围时提示如何修正。确需在项目外执行时，交互终端可申请单次授权，默认拒绝。

## v1.25.13 终端与侧栏独立设置

- 取消 1.25.12 的双向同步。CLI 继续使用自己的配置，VS Code 单独记住侧栏的思考强度和运行模式。
- 新建对话、重新连接和切换模型不再读取终端的这两项偏好。自动执行只对当前侧栏对话生效，恢复历史仍默认只读。

## v1.25.12 侧栏附件与双向同步

- CLI 和侧栏的现有对话同步思考强度和运行模式。任务运行中不改变授权，侧栏开启自动执行仍须确认。
- 输入框支持粘贴和拖入图片、PDF 和 UTF-8 文本文件，可在发送前移除。图片显示缩略图和尺寸。
- 在顶部搜索历史对话，选择服务商和模型。侧栏复用 CLI 的流水灯字标、输入框扫光和忙碌指示符。

## v1.25.11 补齐更新说明

- 首次启动汇总前四版漏掉的变化。终端太小或无法显示彩色动画时，在会话里提示一次查看方法。
- 在 CLI 和 VS Code 侧栏输入 `/whats-new` 查看最近五版，也可以输入 `/whats-new 1.25.9` 只看指定版本。
- 在系统终端运行 `apicode whats-new` 即可离线查看，不需要 API 密钥。发布检查会核对当前版本的内置说明和中英文更新日志。

## v1.25.10 修复 Claude 长回复和请求中断

- 使用流式请求处理 Claude 长回复和上下文压缩，保留原有输出上限。兼容返回完整 JSON 的中转站。
- 修复 Claude 和 OpenAI Chat 的取消信号传递，流式工具参数不完整时停止执行。

## v1.25.9 新增强度和运行模式切换

- 在侧栏拖到 Ultra，或点击 ∞ 进入 Persistent。终端可用 `/think 6` 和 `/think 7`。两档优先请求模型的 max 强度，服务商拒绝时提示回退。
- Persistent 默认最多续写 10 次、提醒验收 4 次。显式限制优先，费用上限与工具审批仍然有效。
- 点选 `/mod` 切换逐项确认、自动执行和计划模式，开启自动执行需单独确认。

## v1.25.8 侧栏滑杆、模型选择和输入补全

- 拖动滑杆调整思考强度。点击模型名搜索服务商返回的模型。
- 用 `/` 查找命令和技能，`@` 补全文件。任务执行中可按回车排队或用 `/steer` 追加要求。

## v1.25.7 VS Code 侧栏对话

- 在侧栏引用选区、追问和确认改动。支持恢复历史对话。
- 缩小 Windows 沙箱授权范围，命令结果待核实时可用 `/progress` 查看详情。

## v1.25.6 分组工具、验收与扩展

- 工具按连续调用合并为 `run N shell…`。先展开名称，再展开参数、结果与可审阅补丁。
- 执行时保留需求、改动和验证依据，缺少测试证据时拦截成功声明。支持按仓库分层规划、重排和外部操作核对。
- 增量代码索引关联调用、别名和测试。新增多语言检索评测及四项目配对评测，分别记录离线回放和真实模型成绩。
- 新增 `browser_flow` 三视口登录与表单复测、VS Code 选区逐块审阅，以及随包插件和技能的离线安装、校验和升级。
- [使用方法与可复查结果](v1.25.6.md)

## v1.25.4 选择面板对齐修复

- `/think`、`/mod` 和 `/update` 的选项与进度条左对齐，鼠标点击区域随选项移动。
- 保留切换动画，修复切换结束后相邻选项仍有高亮的问题。

## v1.25.3 会话内更新

- `/update` 与 `/think` 共用选择面板，支持检查版本、立即更新、仅提醒和自动更新。
- 会话期间约每 15 分钟检查 npm latest。新版提示固定在会话统计旁，默认只提醒。
- 终端可执行 `apicode update` 手动安装，或用 `apicode autoupdate on|off|status` 管理自动安装。

## v1.25.2 统一会话恢复入口

在 `/history` 中选择中断任务，可查看进度、仅恢复会话或继续执行。移除独立的任务恢复快捷命令。

## v1.25.1 任务恢复、架构地图与页面检查

- 新增自动规划和动态调整，`/progress` 查看，`/history` 统一查看进度、恢复会话和继续执行。
- 新增 `/map`，增强中英文检索和接口、测试关联。
- `browser_review` 支持三种视口与可选截图，编辑后按布局反馈复查。
- 默认交互终端支持消息队列、`/steer` 和 `ask_user`。详见[使用指南](v1.25.1.md)。

## v1.25.0 同模型协作与任务验收

- 分命令验收、旧结果失效、失败自动纠错和非零退出码。新增离线及线上发布检查。
- `/context` 显示分项估算，可选项目参考索引与工具结果去重。
- 新增 Qwen、GLM、Kimi 适配，兼容重试不切换模型。
- 新增五种同模型角色、冲突提醒和 50 题源码任务评测。详见 [使用说明](v1.25.md)。

## v1.22.2 修复 Node 22 下的超时定时器提前退出

- **超时定时器保持 ref**：`doctor --ping` 的 `withTimeout`、流空闲超时与子 Agent 超时定时器此前被 `unref()`，在等待期间没有其他活动句柄时（Node 22 的 `node:test`、嵌入式 SDK 调用、不持句柄的挂起请求）事件循环会提前退出，导致超时不触发、等待中的 Promise 永远不落定（测试被取消）。现在保持 ref，由 `dispose()` / `clearTimeout` 正常清理；Node 22 / 24 CI 矩阵全部通过

## v1.22.1 依赖安全修复

- **axios 升级到 `^1.23.0`**：修复 GHSA-6746-99mh-37fc（原型污染导致 fetch signal 清理时出现未捕获异常，影响 1.7.6–1.20.0）；`npm audit` 0 漏洞

## v1.22.0 多 Agent 编排 · 编辑验证闭环 · SQLite 状态库 · 统一适配层

- **状态存储统一收口到 SQLite（WAL）**：新增 `src/state-store.js`，把会话、用量记录、后台子 Agent 任务、检查点元数据与各类键值状态统一写入 `<数据目录>/state.db`（`node:sqlite`，WAL + `busy_timeout` + `BEGIN IMMEDIATE` + 忙重试），多窗口并发写不再互相覆盖；Node 20/22 没有 `node:sqlite` 时自动退回原有 JSON 文件，旧 JSON 数据首次打开时自动导入
- **统一 ProviderAdapter**：新增 `src/provider-adapters.js`，把 OpenAI Chat / Anthropic / Responses 三套循环的共性（重试、超时、诊断打点、缓存断点、usage 归一化、工具批次执行）抽成标准适配层；`agent-runners.js` 精简为只保留各协议差异，三端行为不再各自漂移
- **写操作子 Agent 默认 git worktree 物理隔离**：`task` 新增 `isolation: "auto" | "worktree" | "none"`（配置 `subagentWorktree`）。只读调研共享工作区；涉及改文件的并行子 Agent 自动进入独立 worktree（分支 `apicode/wt-*`），自行提交干净 diff，主 Agent 用 `worktree` 工具 `list / diff / accept / discard` 统一验收合并，避免并行改炸同一文件
- **确定性工作流编排**：新增 `run_workflow` 工具与 `apicode workflow list|run <name> [--var k=v]`，用 `.apicode/workflows/*.json|js` 定义固定流水线（`command` / `prompt` / `fanout` / `foreach` / `aggregate` / `gate`），例如扇出并行审查 → 汇总去重 → 逐个修复（worktree 隔离）→ 全量测试闸门；确定性流程交给代码跑，不靠模型临场发挥
- **长任务结构化状态交接 + 客观验收闸门**：新增 `src/task-state.js`，把「原始目标、已改文件、已过 / 未过测试与构建、待办清单」写成结构化状态块，自动压缩与跨阶段时强制保留（不再全押在自由文本摘要上）；任务结束前验收闸门检查——最近测试 / 构建失败或改动后未重新验证时不允许宣布完成（先注入提醒要求修复并重跑，多次后最终回答附带未验证警告）。配置 `acceptanceGate: false` 可关闭
- **常驻 LSP 实时反馈**：新增 `src/lsp-session.js`，TS / Pyright / gopls / rust-analyzer 等语言服务器按项目常驻复用，每次 `edit_file` 后通过 `didChange` 增量拉取最新诊断直接附在工具返回值里，比每次冷启动 CLI lint 快一个数量级；无服务器时自动回退一次性诊断
- **跨文件影响面提示**：新增 `src/impact.js`，编辑改动导出函数 / 类 / 常量 / 接口签名时，用代码索引 `findReferences` 把其他文件的调用点精简附在编辑结果末尾（`【影响面】`），防改定义漏改调用方；配置 `autoImpact: false` 可关闭
- **按模型家族差异化调优 + 失败自纠偏**：新增 `src/model-family.js`，按模型名 / 协议识别 Claude / GPT / DeepSeek（其他模型走通用），在系统提示词里追加各自偏好的调优段落（固定在风格段落之前、不破坏 Prompt Cache）；失败自纠偏覆盖四类场景：工具参数不是合法 JSON 时不再用空参数误执行，而是回灌带家族习惯的纠偏结果；空响应 / 只返回思考、工具调用被截断丢弃时的续写提示按家族定制；相同参数的同一工具调用连续重复达到阈值（DeepSeek 2 次、Claude / GPT 3 次）时附 `【自纠偏】` 提醒防止无效循环。配置 `familyTuning` / `familyCorrection`（或 `APICODE_FAMILY_TUNING=0` / `APICODE_FAMILY_CORRECTION=0`）可关闭
- **分层自动验证闭环**：新增 `src/affected-tests.js` 与 `src/frontend-check.js`。单文件改动后按依赖映射只跑受影响的相关单测（`node --test` / `vitest` / `jest`，秒级反馈），结果记入任务状态；前端文件（html / jsx / tsx / vue / svelte / css 等）改动自动用无头浏览器打开页面扫描 Console 报错、未捕获异常与白屏；收尾再由 `run_build` / `run_tests` 跑全量。配置 `affectedTests: false` / `frontendCheck: false` / `frontendUrl` 可调整

## v1.21.0 透明诊断 · 工具按需懒加载 · 统一数据目录

- **透明诊断**：新增 `src/doctor.js`，命令行 `apicode doctor [--ping] [--json]` 与会话内 `/doctor [ping]`。Agent 记录最近 50 轮快照：请求模型 vs 实际返回模型（`match` / 别名 / 被替换）、思考档位与每轮 thinking tokens（兼容 Anthropic `output_tokens_details.thinking_tokens` 与 Responses `reasoning_tokens`）、缓存命中率、压缩次数；报告展示首轮固定 token 开销、沙箱 / MCP / 浏览器就绪状态。`--ping` 做一次极短探活测延迟，支持 OpenAI Chat、Anthropic、Responses 三种协议
- **工具按需懒加载**：默认工具档由 `core` 改为 `lazy` —— 首轮只暴露 Core-9 加末尾一个极轻量的 `search_tools`；模型按关键词 / 分组 / 工具名解锁 Git、浏览器、向量索引等扩展工具，解锁结果追加在工具列表末尾、不改写 system prompt 前缀（不打断 Prompt Cache），并遵守子 Agent `allowedTools` 白名单与 `permissions.deny`。`core` / `full` 档保持不变
- **统一数据目录**：新增 `src/paths.js`，所有硬编码的 `.api-usage-tracker` 路径统一走 `dataDir()` / `dataPath()` / `cacheDir()` / `configFile()`（每次现算，可用 `APICODE_HOME` 隔离测试）。优先级：`APICODE_HOME` → `~/.apicode`（已有内容）→ 兼容旧目录 `~/.api-usage-tracker` → 默认 `~/.apicode`。新增 `apicode migrate-home [--dry-run] [--force] [--keep-legacy] [--json]`：复制 → 校验 → 旧目录改名备份（`.api-usage-tracker.migrated-<时间戳>`）
- **README 与对比文档**：README 首页去掉「类似 Claude Code」定位，直接突出零黑盒不暗改降智、首轮超低 token 开销、全模型与中转站零摩擦、Windows 原生友好；`docs/comparison.md` 增加由 `scripts/bench-core.js` 生成的可复现实测数据（首轮输入 token、编辑命中率、费用与耗时）

## v1.20.10 安全与稳定性修复（沙箱 / 权限 / 提示词 / 编辑匹配）

- **Linux 沙箱默认断网**：修复 bwrap 包装时 `allowNetwork` 未传却放行网络的问题；现在只有显式开启才跳过 `--unshare-net`
- **权限规则**：命令类规则中的 `*` 现在可跨 `/` 匹配（`deny:run_shell(rm -rf*)` 能拦住 `rm -rf /tmp`，记住的 `run_shell(git status*)` 也能匹配带路径参数的命令）；`batch_edit` 的 `allow` 规则要求批次内每个文件都满足；`persistRule` 在配置读取 / 解析失败时不再覆盖原配置（避免清空 API Key）
- **Windows 危险命令识别**：修复 `del / rd` 正则误伤普通路径以及参数换序、大小写绕过的问题
- **系统提示词**：只提及当前实际启用的工具，默认 core 工具档不再引导模型调用未暴露的 `batch_edit / run_build / run_tests / code_review / ast_edit / web_search / remember / git_*`
- **循环保护**：`maxEmptyRetries` 默认 3、`maxAutoContinue` 默认 5，避免空响应 / 截断时无限重试消耗额度
- **OpenAI 兼容**：工具调用前的说明文字保留在助手消息 `content` 中，不再被清空
- **编辑匹配**：修复单行 `oldStr` 模糊匹配替换为多行时后续行缩进丢失，以及 `replaceLines` 传入空 `newText` 时插入空行而不是删除行的问题

## v1.20.9 修复任务清单面板遮挡对话内容

- **任务清单面板**：面板改为占用底部独立行，正文视口自动为它让出高度，不再覆盖最新对话内容；滚动上限、PgUp / PgDn 与可点击行映射都按扣除面板后的视口计算；点击面板区域不再穿透到下方被遮挡的思考过程 / 工具调用折叠行（此前会表现为点一下展开、再点一下收起）
- **CI**：macOS 测试 runner 固定为 `macos-15`，规避 `macos-latest` 队列长时间无法分配导致 job 被取消的问题

## v1.20.8 修复 `apicode update` 直接进入交互界面

- **`apicode update`**：修复执行更新检查后未退出、继续启动 REPL 的问题；检查失败时也会正确退出并给出错误信息

## v1.20.7 架构与体验精简（工具配置档 / 只提示更新 / 核心成功率基准）

- **清包袱、瘦依赖**：删除历史残留的旧界面文件（`repl-ui.js`、`repl-scroll-ui.js`、`repl-engine.js`、`splash.js`、`splash-voice.js`），移除未使用的 `blessed` / `blessed-contrib` / `commander` / `http-proxy` 依赖；终端界面统一使用 `terminal-kit`
- **默认工具做减法**：默认只向模型暴露 9 个核心工具（读 / 写 / 改 / 搜 / 终端 / 子任务）；浏览器、语音、电脑控制、Git、联网搜索等通过 `toolProfile: "full"` 或 `enabledTools` 按需启用，MCP / 插件工具始终可用
- **拆分大文件 + 渐进式 TS**：`tools-extra.js` 拆为 schema / 浏览器电脑控制 / 运行时三部分；新增 `tsconfig.json`（`allowJs` + `checkJs`，零构建步骤）与 `npm run typecheck`
- **核心成功率**：`edit_file` 统一走 `applyEdit`，修复 CRLF 文件匹配到却替换不到的问题，支持空白模糊匹配的逐行缩进对齐与标识符边界保护；Anthropic 缓存断点落在最后一个非 thinking 块；新增 `npm run bench`（19 个真实开源风格编辑用例 + 多轮缓存前缀稳定性）
- **开源信任**：启动时只检查并提示更新（`apicode update` 手动更新），不再后台静默下载安装
- **README 一屏**：精简为 47 行，配 15 秒演示 GIF（`docs/demo.gif`），详细文档全部在 `docs/`
- **安全与稳定性**：升级 `lodash` 至 4.18.1（`npm audit` 0 漏洞），新增 `.gitattributes` 统一 LF 行尾；修复 Windows AppContainer 沙箱并发初始化时 `icacls` 互相覆盖导致授权丢失的问题；CI 测试失败时以 annotation 输出失败用例摘要

# v1.13.0 新增能力（安全 / 会话 / 子 Agent / 协议 / 可观测性）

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
- **stream-json 格式文档**：见 [docs/stream-json.md](stream-json.md)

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

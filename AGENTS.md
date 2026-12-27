# AGENTS.md

api-code-cli（命令 `apicode`）：一个 Node.js 终端 CLI，从「AI API 用量追踪工具（apistat）」演进为「类 Claude Code 的 AI 编码助手 REPL」，同时保留用量统计与代理监控功能。npm 包名 `api-code-cli`，当前版本 1.25.14。

## 1.25.6 验收入口

- 任务证据、计划和恢复分别见 `src/task-evidence.js`、`src/task-plan.js`、`src/task-reliability.js`。修改模型循环后运行 `node --test test/task-contract.test.js test/task-reliability.test.js`。
- 终端工具组由 `src/tui/tool-runs.js` 渲染。`test/tool-runs.test.js` 检查两级点击、并发回包和长列表。
- `npm run test:browser` 与 `npm run test:vscode` 需要本机浏览器或编辑器。`npm run marketplace:check` 校验随附市场。离线检索和多项目评测见 `docs/v1.25.6.md`。

## 常用命令

- 发版时同步填写 `src/whats-new.js` 首条和中英文更新日志，再运行 `npm run release:check`。用 `node bin/cli.js whats-new` 离线查看。

- `npm start` 或 `node bin/cli.js` — 启动默认 REPL 对话模式（`apicode`）
- REPL 内斜杠命令：`/help`、`/clear`、`/model`、`/style`（回车后在面板里 ↑↓ 选风格，也可 `/style <id>`）、`/skills`（技能状态；`/skills <名称>` 直接加载、`/skills all` 重扫列前 40）、`/exit`、`/quit`
- `node bin/cli.js serve [--port N]` — 启动抓包代理服务器（`apicode serve`）
- `node bin/cli.js monitor` — 全屏监控仪表盘（`apicode monitor`）
- `/update` — 交互会话的版本检查、立即安装和更新偏好面板，与 `/think` 共用选择器。默认只提醒。
- `node bin/cli.js update` — 自更新（`npm install -g api-code-cli@latest`）
- 无构建步骤、无 TypeScript；测试使用 Node 内置 `node:test`（`test/*.test.js`，`npm test` 运行，随仓库提交并在 CI 运行）；项目自身未配置 lint，但 Agent 编辑后会检测并运行被编辑项目已配置的 eslint / prettier / ruff / flake8 / black / gofmt

<!-- apicode:reference CLI 入口、架构分层、模块目录与开发工具 -->
## 入口与命令分发（bin/）

- `bin/cli.js` — 主入口。按第一个参数分发：`update` / `serve` / `monitor` / `hub` / `lsp` / `mcp-serve` / `-p` 等，默认进入 REPL（`startREPL` 与 `/` 候选面板仍在此文件）；具体命令处理已拆到 `src/cli/*`
- `src/cli/setup.js` — API / 模型选择交互（`selectOrAddAPI`、`selectModelForExisting`、`pickModelInteractive` 等，`lastModelList` 缓存也在这里）
- `src/cli/actions.js` — 风格 / 模式 / 思考强度落盘与启动副作用（`applyStyleChoice`、`applyModeChoice`、`applyReasoningChoice`、`notifyStartupContext`、`bootMcpAsync`）
- `src/cli/commands.js` — 斜杠命令处理（`handleFixedCommand`、`handleScrollCommand`、`handleCommand`、`DOCK_SLASH_COMMANDS`、`buildDockChoiceItems`）
- `src/cli/dock.js` — 全屏 dock REPL（`startDockREPL`）
- `bin/cli-monitor.js` — 监控仪表盘（terminal-kit 全屏 UI），消费 `src/modules/*`；读 cc-switch 的 sqlite 库统一用 `sql.js`
- `bin/cli-agent.js` — 旧的独立 agent 入口（已被 REPL 内置工具取代）
- `bin/proxy-server.js` — 代理服务器独立入口

## 架构分层（src/）

1. **REPL / Agent 层（核心）**
   - `repl-agent-engine.js` — REPLAgentEngine：包装 Agent 工具循环 + 会话 token 统计，完成后写记录到 tracker
   - `agent.js` — Agent 类：构造、上下文管理、压缩、子 Agent、权限 / hooks / 记忆 / 成本统计；agentic loop 本身拆在下面两个模块里
   - `agent-prompt.js` — 系统提示词组装（`buildSystemPrompt` / `buildModePrompt`）、Anthropic 提示缓存（`applyAnthropicCache`）、`normalizeBaseUrl`、工具 schema 转换、`mapWithConcurrency`、`serializeConfirm`、`normalizePermissionMode`
   - `tool-profile.js` — 工具配置档（三档，默认 `lazy`）：`lazy` 首轮只暴露 Core-9（`CORE_TOOLS`：read_file / list_dir / glob / grep / write_file / edit_file / run_shell / task / todo_write）+ 末尾一个极轻量的 `search_tools`；模型调用 `search_tools`（query 关键词 / groups 分组名 / names 工具名 / list）后把工具名放进 `sessionState.unlockedTools`，`Agent._activeToolSchemas()` 每步把解锁的工具**追加在列表最末尾**（基础工具 → MCP/自定义 → 解锁工具），不改写 systemPrompt、不重建前缀，避免打断 Prompt Cache；解锁与暴露都遵守子 Agent `allowedTools` 白名单（白名单显式含 `search_tools` 时才启用解锁）和 `permissions.deny`。`core` = 只发 Core-9（无 search_tools）；`full` = 一次暴露全部内置工具（旧行为，不含 search_tools）；`enabledTools`（分组名或工具名，分组见 `TOOL_GROUPS`）、环境变量 `APICODE_TOOL_PROFILE` / `APICODE_ENABLED_TOOLS` 同理；MCP / 自定义插件工具不受限制。`Agent._toolAllowed(name)` 统一过滤；子 Agent 显式 `allowedTools` 是权威白名单，不再叠加档位限制。`src/doctor.js` 的 `/doctor`、`apicode doctor` 展示当前档位、已解锁工具与首轮固定 token 开销
   - `agent-runners.js` — 三套模型对话循环 `runOpenAI` / `runAnthropic` / `runResponses`，以函数形式导出并由 `agent.js` 挂到 `Agent.prototype`（`_runOpenAI` / `_runAnthropic` / `_runResponses`），方法体里的 `this` 仍是 Agent 实例
   - `tools-extra.js`（运行时 switch）/ `tools-extra-schemas.js`（`EXTRA_SCHEMAS` + `EXTRA_DANGEROUS`）/ `tools-extra-browser.js`（`browser_*` / `computer_*`）— 扩展工具拆成三个文件，减少单文件体积
   - `agent-tools.js` — 工具 schema（OpenAI function 格式，Anthropic 由 agent.js 转换）+ 执行器：read_file / write_file / edit_file / create_dir / list_dir / glob / grep / run_shell / read_image / load_skill
   - `skills.js` — 本机技能发现：扫项目与主目录下的 `.zcode|.agents|.claude/skills`，手写极简 frontmatter 解析（只认顶格 name/description，零 yaml 依赖），`buildSkillIndex` 生成进系统提示的技能索引，`matchSkills/countSkillMatches` 供 REPL 的 `/` 实时筛选面板，`findSkill/readSkillBody` 供 `load_skill` 工具与手动加载取正文
   - `styles.js` — Agent 表达风格注册表（`code` 默认、`neko` 猫娘）：每项只有 `blocks` 文案与 UI 前缀，`buildStylePrompt` 拼在 system prompt **最末尾**；默认风格返回空串以保证零差异
   - `term-width.js` / `skill-panel.js` — 面板的两块地基：前者按**终端显示列**量宽度（CJK 与「东亚模糊宽度」字符一律算 2 列，宁可估宽不可估窄），后者是候选面板的纯函数层（`buildItems` 挑条目、`buildLines` 出行文本、`fitsOneRowEach` 校验每行只占一行）。`bin/cli.js` 只管游标移动与按键分派。条目有三种 `type`：`cmd` / `skill` / `choice`（二级选择面板用，如 `/style`）；提示行固定为「第 N/M 项 · 窗口 a-b · …按键说明」，传 `hint` 只替换按键说明那一段，位置信息永远排在最前（窄终端截尾时先丢的是文案，不是位置）
   - `repl-fixed-ui.js` — 旧 REPL UI（主屏固定输入行，非 TTY 时仍走它）；旧的 `repl-ui.js`、`repl-scroll-ui.js`、`repl-engine.js` 已删除（终端界面只保留 `repl-fixed-ui.js` 与 `repl-dock-ui.js` 两套，UI 库统一为 `terminal-kit`）
   - `reasoning.js` / `file-drop.js` — 思考强度注册表（off/low/medium/high/xhigh/ultra/persistent）。`/think` 选择并写入 config.json 的 `reasoningEffort`。OpenAI 兼容协议优先为 Ultra 和 Persistent 请求 max，Anthropic 优先使用自适应思考，回退见 `src/request-compat.js`。Persistent 提高默认的截断续写与验收提醒次数。`normalizeDroppedText` 把拖入输入框的本地路径（引号 / PowerShell `& '...'` / `file://` URI）规范化为绝对路径（含空格加双引号），提交时生效
   - `modes.js` / `context-compact.js` / `agents-md.js` / `backups.js` / `paste-fold.js` / `mcp.js` — 第二轮新增能力：
     - `modes.js`：运行模式注册表（`default` / `auto` / `plan`）；`/mod` 复用 `/think` 的 `pickEffort(items, currentId, meta)` 浮层（`meta = {kind:'mode', title, subtitle, icon}`），渲染器 `drawEffort` 用 `e.kind==='mode'` 切到 `MODE_STOPS` 色带；非 default 模式状态栏出现可点击的 `mode` chip。执行策略在 `agent-tools.js` 的 `executeTool` 入口统一处理：`plan` 拒绝一切 DANGEROUS 与 `mcp__*`，`auto` 跳过 confirm，`default` 照常确认。选择持久化在 config.json 的 `mode` 字段（`applyModeChoice`，落点唯一）。
     - `context-compact.js`：token 估算（CJK≈1 字 1 token、其他≈4 字符 1 token）+ 默认阈值 **726000**（`config.compactThreshold` / `APICODE_COMPACT_AT` 可覆盖）；`REPLAgentEngine._maybeAutoCompact` 在 `sendMessage` 前检查，`Agent.compact()` 发一次非流式摘要请求并用「摘要 user + assistant 确认」替换历史（OpenAI 保留 system）；`/compact` 手动触发。压缩用量计入会话统计并写 tracker。
     - `agents-md.js`：启动时从 rootDir 逐级向上找 `AGENTS.md`（兼容 `AGENT.md`），由 `Agent` 构造时加载进 `buildSystemPrompt(model, skills, style, {mode, agentsMd})`；`setAgentsMd` 热更新。
     - `backups.js`：`BackupSession` 挂在 engine 上并传给 Agent/工具层 ctx；`write_file` / `edit_file` / `batch_edit` 修改已有文件前 `ensureBackup`（同一文件只备份首次，保证回到会话开始前的原始版本），新建文件记 `existed:false`；`/rollback` → `engine.rollback()` 恢复原文件并删除新建文件。备份目录 `~/.api-usage-tracker/backups/<id>/`。
     - `paste-fold.js`：`PasteStore` 记录占位符 → 完整文本队列；`REPLDockUI._insertPasted` 对超过 50 字的普通粘贴插入 `[Past text for N lines]`（拖入的文件路径不折叠），`_submitInput` 里 `expand` 还原全文后再提交。`_isCommandForm` 同时认「已知命令 + 空格 + 参数」（如 `/mod auto`）。
     - `mcp.js`：`McpManager` / `McpClient`（stdio JSON-RPC：initialize → notifications/initialized → tools/list / tools/call），配置合并顺序 `~/.api-usage-tracker/mcp.json` → config.json `mcpServers` → 项目 `.mcp.json` / `.apicode/mcp.json`；工具名 `mcp__<server>__<tool>`，在 `Agent` 每轮 `_mcpSchemas()` 动态拼进工具列表（OpenAI / Anthropic 两条路径都要带）；`skillUi.reloadMcp` + `/mcp` 命令查看状态。Windows 上非 `.exe` 命令经 shell 启动并自行加引号（避免 spawn 参数数组与 shell 混用的转义问题）。
   - `repl-dock-ui.js` + `src/tui/*` — TTY 下的新 REPL 界面（`bin/cli.js` 的 `startDockREPL` 使用）：**全屏备用屏** + 绝对定位行差分刷新，输入框固定在底部 5 行（上边框 / 输入行 / 下边框 / 会话统计条 / 状态栏；`DOCK_H=5`）。`src/tui/ansi.js` 是真彩 → 256 → 16 → 无色的降级与显示列工具（`visWidth` / `clipAnsi` / `wrapAnsi` / `paint` 用的 `colorLevel`；LEVEL=0 时行渲染必须不输出任何 `\x1b`）；`src/tui/input-model.js` 是按码点编辑的输入模型（emoji 不拆代理对）+ `inputView` 水平滚动窗口与列→光标映射；`src/tui/dock-renderer.js` 是**纯渲染**（`renderFrame(st)` → `{rows, hits}`，hits 是 1-based 可点击矩形，控制器拿它做鼠标命中测试）。会话统计条（`drawStatsRow`）固定在输入框下边框下方，显示本次会话累计的 token / 费用（灰色）以及可用更新（橙色），不写入对话正文、不随滚动；状态栏右侧只放忙碌 / 滚动 / 按键提示。页头里的 `输入 /help 查看命令` 放在细横线右侧同一行（终端过窄时才单独成行）。动效全是「时间 → 画面」的纯函数，`animate=false` 时输出静态终态。帧写入（`repl-dock-ui.js` 的 `_renderNow` 与 `splash-intro.js` 的 `playSplash`）统一用同步输出标记 `\x1b[?2026h` … `\x1b[?2026l` 包裹整帧，且不改写「先 `\x1b[2K` 擦成空白再重画」——行宽已等于 W 时直接覆盖（只有不足 W 列时才擦），避免开屏 / 衔接动画 / 鼠标悬停时闪烁；`_hoverAt` 只在悬停目标真的变化时标脏。`repl-dock-ui.js` 是控制器：`grabInput({mouse:'motion'})`，鼠标事件走 `term.on('mouse')`（SGR 名称 `MOUSE_LEFT_BUTTON_PRESSED` / `MOUSE_MOTION` / `MOUSE_WHEEL_UP` 等，data.x/y 为 1-based），按键走 `term.on('key')`；滚动量 `scroll>0` 表示回看更早内容（PgUp/滚轮上 = 增加）。Esc 收起候选面板会记 `dismissedText`，输入内容变化后自动重开。思考链（`streamReasoning`）在 transcript 里以 `{__reasoning:id}` 占位，默认折叠成一行可点击摘要（`reasoning-toggle` 命中区，点击 `toggleReasoning` 展开/收起），正文 / 工具 / `print` 输出时自动 `endReasoning` 收尾。`cleanup()` 必须幂等并恢复光标 / 离开备用屏 / `grabInput(false)`；`node test-dock-ui.js` 是本地验证脚本（不入包、不提交）
   - `boot-anim.js` — 开屏动画的**对外适配层**（`bin/cli.js` 的 `startREPL` 开头调用 `bootScreen`）。旧的长按确认 / 圆环扫描 / 语音开屏 `src/splash.js`、`src/splash-voice.js` 已删除；当前动画本体是 `src/splash-intro.js`（约 2 秒，见下文「字标 / 开屏 / 对话衔接」）。`glyphWidth()` / `clipG` / `clipLine` / `colors` / `shouldAnimate` 是对外契约，`src/ui-fx.js` 依赖它们。
   - `ui-fx.js` — 跳转页面的**居中排版 + 载入动画**（纯观感层，业务逻辑一律不碰）。`padWidth/centerLines` 按**显示列**算偏移，`withLoader/transition` 是 `\r` 原地重画的重画行。载入动画的主题是**550W 冷青扫描轨道**（`scanRail`）：亮色游标在 `▕░░░░░░░░▏` 刻度轨上来回扫，右侧跟文案 + 耗时 + 尾注。三条容易改错的点 —— ①游标走**三角波**而非取模（`head = t <= n-s ? t : period - t`），取模到端点会瞬间跳回起点，看着像卡帧；②不确定进度不画百分比（耗时不可知，停在 87% 的进度条是在说谎）；③窄终端靠 `fitLoader` **主动降级**而不是让 `clipFor` 一刀切——丢弃顺序是「尾注 → 耗时 → 轨道逐格缩短（下限 6 格）」，三样丢完才交给裁剪；裁剪会拦腰截断轨道，屏幕上出现半截进度条比不画更像故障。`fitLoader` 返回 `{cells, span, tail, showElapsed}`，**`showElapsed === false` 时必须连同 `elapsed` 文本一起不传**（否则宽度预算与实际帧不一致）。与 `boot-anim` 共用 `glyphWidth` 与 `shouldAnimate`（关闭开关只有一个：非 TTY / `--no-anim` / `APICODE_NO_ANIM=1`）。**排除项按用户要求写死**：`pickPreset`（选择供应商）与对话界面本身不居中、不加动画，别顺手"统一"了。
2. **用量追踪层**
   - `tracker.js` — JSON 记录存储（`~/.api-usage-tracker/records.json`），addRecord / getStats
   - `interceptor.js` — wrapOpenAI / wrapAnthropic / createTrackedFetch / setupAxiosInterceptor，供第三方以库的方式自动追踪（由根 `index.js` 导出）
   - `data-manager.js` — 多数据源检测（cc-switch 的 sqlite + 本地 records.json），用 sql.js 读库
3. **配置 / API 层**
   - `config.js` — API 配置存于 `~/.apicode/config.json`。所有数据路径统一走 `src/paths.js`（`dataDir()` / `dataPath()` / `cacheDir()` / `configFile()`，每次调用现算、不缓存常量）：优先级 `APICODE_HOME` 环境变量 → `~/.apicode` 已有内容 → 兼容旧目录 `~/.api-usage-tracker`（已存在则继续用）→ 默认 `~/.apicode`。**新代码不要再硬编码 `.api-usage-tracker` 或 `.apicode` 数据目录**；`apicode migrate-home [--dry-run] [--force] [--keep-legacy]` 负责复制 → 校验 → 旧目录改名备份（`.api-usage-tracker.migrated-<时间戳>`）
   - `doctor.js` — 透明诊断：`Agent` 构造时建 `createDiagnostics({ limit: 50 })`，`agent-runners.js` 三次请求（OpenAI / Anthropic / Responses）结束后调用 `this._recordTurnDiagnostics({ protocol, actualModel, usage, reasoningText, thinkingBudget, latencyMs })`；`collectReport` 汇总模型是否被换（`classifyModel`：match / alias（仅日期版本后缀）/ swapped / unknown）、思考 tokens（usage 优先，缺失时按思考文本估算）、缓存命中率、压缩次数、首轮固定开销（system + tools 分词计数）、工具档、沙箱 / MCP / 浏览器；`pingProbe` 做一次极短探活（OpenAI `max_tokens` 不被支持时改用 `max_completion_tokens` 重试）。入口：`src/cli-extras.js` 的 `runDoctorCli`（`apicode doctor [--ping] [--json]`）与 `src/cli/commands.js` 的 `/doctor [ping]`
   - `api.js` — 连接测试、GET /models 拉模型列表、余额查询
   - `presets.js` — 服务商预设（自动填 baseUrl）；`constants.js` — 平台/模型常量
4. **监控模块层** `src/modules/*` — 仪表盘各功能页：api-manage、group-manage、manual-log、query-status、settings、usage-stats、export-data
5. **代理层** `src/proxy/*` — HTTP/HTTPS 拦截代理记录 API 用量；`database.js` 用 **sql.js**（纯 JS）存 `~/.api-usage-tracker/apistat.db`。项目只依赖 `sql.js` 一套 SQLite 实现（`better-sqlite3` 已移除），`typescript` 仅在 `devDependencies`（`code-index.js` 的 AST 解析可选使用，缺失时回退正则解析）
### 分层与开发工具

- 四层划分：**core**（`agent.js` 纯循环 + `agent-prompt.js`） / **providers**（`agent-runners.js` + `providers.js` + `api.js`） / **tools**（`agent-tools.js` + `tools-extra*.js` + `tool-profile.js`） / **ui**（`src/cli/*` + `src/tui/*` + `repl-dock-ui.js` + `repl-fixed-ui.js` + `hub-ui*.js`）。
- 渐进式 TypeScript：`tsconfig.json` 开启 `allowJs` + `checkJs`（`noEmit`，零构建步骤），新拆出的纯逻辑模块写 `// @ts-check` + JSDoc；`npm run typecheck` 做类型检查（`types/node-shim.d.ts` 提供离线最小 Node 全局声明）。
- 核心成功率基准：`npm run bench` → `scripts/bench-core.js`，跑 `benchmarks/edit-cases.json`（19 个真实开源风格编辑用例）并模拟 6 轮对话统计缓存前缀稳定率 / 断点覆盖率。
- `docs/demo.gif` 由 `scripts/make-demo-gif.ps1`（PowerShell 逐帧渲染 PNG）+ `scripts/make-demo-gif.js`（纯 JS GIF89a/LZW 编码）生成，仅 Windows 生成时需要 PowerShell。

6. **插件市场 / Hub**
   - `marketplace.js` — 目录索引、下载、安装、卸载、插件加载（`loadPlugins` 只加载 `main` 位于插件目录内的模块）；`installFromCatalog` 下载后先做完整性 / 签名校验，再生成安装预览并调用 `opts.confirm(preview)`（返回 `false` / `{ok:false}` 即取消，不落盘）
   - `marketplace-integrity.js` — 零依赖完整性校验：逐文件 `integrity: { rel: "sha256-<base64>" }` 哈希白名单；可选 Ed25519 `signature: { alg, keyId, value }`（规范载荷 `apicode-marketplace-v1\n<type>\n<name>\n<version>\n<path>\n<rel>\t<integrity>` 排序拼接）；受信任公钥来自 `opts.trustedKeys` / `config.marketplaceTrustedKeys` / `APICODE_MARKETPLACE_TRUSTED_KEYS` / `~/.api-usage-tracker/trusted-keys.json`；发布端用 `APICODE_SIGNING_KEY` + `APICODE_SIGNING_KEY_ID` 签名
   - `hub.js` — GitHub Git Data API 发布（自动写入 `integrity` 与可选 `signature`）、CLI 子命令、交互循环、全屏入口；安装走预览确认（`--yes` 跳过确认，`--allow-unverified` 允许无哈希旧条目，`--require-signature` 要求签名，`--trusted-keys <file>`）
   - `hub-ui.js` + `hub-ui-render.js` — 全屏 Hub 界面：`hub-ui.js` 是交互控制器（`playHub`，含安装前 `confirm` 面板模式），`hub-ui-render.js` 是纯渲染层（`renderHub` 及各面板行构造），`hub-ui.js` 重新导出渲染层导出项保持兼容
   - `scripts/validate-marketplace.js` — CI 校验：条目必须有与磁盘内容一致的 `integrity`，带 `signature` 时必须能由 `marketplace/trusted-keys.json` 验证（`--require-signature` 强制要求签名）

## v1.12.0 新增模块（集成 / Agent / 安全 / 编辑 / 工程）

- **非交互与集成**
  - `print-mode.js`：`-p/--print` 解析（`parsePrintArgs`）、stdin 读取（`readStdin`）、配置解析（`resolvePrintConfig`）与执行（`runPrint`）；`--output-format text|json|stream-json`，退出码 0/1/2/130；`confirm` 默认拒绝危险操作（`--auto` 跳过）。
  - `sdk.js`：`createClient` / `query` / `run`；事件流 `text/reasoning/notice/tool_start/tool_result/result/error`；`client.fork()` 分叉。
  - `lsp-server.js`：`apicode lsp` 子命令；Content-Length 分帧 JSON-RPC；`workspace/executeCommand`（`apicode.ask/explain/fix`）与自定义 `apicode/run`。
- **工具扩展** `tools-extra.js`：`web_search` / `web_fetch`（`web-tools.js`）、`git_status/diff/log/blame/commit`（`git-tools.js`）、`task`（子 Agent）、`todo_write`、`remember` / `memory_search`（`memory.js`）、`ast_edit`（`ast-edit.js`，acorn）；`EXTRA_SCHEMAS` 并入 `TOOL_SCHEMAS`，`EXTRA_DANGEROUS` 含 `git_commit` / `ast_edit`。
- **语义向量索引** `vector-index.js`：按符号分块、调用 OpenAI 兼容 `/embeddings` 生成向量、Float32 base64 缓存到 `~/.api-usage-tracker/cache/vector-index/<rootHash>.json`、按 mtime+size 与块哈希增量更新；`search_code` 在有 embedding 配置时走向量余弦相似度并附带 import 相关文件，否则回退 `repo-map.js` 的 TF-IDF；`vector_index` 工具管理 status/build/clear。配置在 `config.embeddings`（或 `APICODE_EMBEDDINGS_*` 环境变量）。
- **Agent 能力**（`agent.js` / `repl-agent-engine.js`）：`DEFAULT_MAX_STEPS=100`（`config.maxSteps` / `APICODE_MAX_STEPS`，`Infinity` 不限）；`_runSubagent`（最大嵌套 2 层、token 计入父 Agent、共享 readFiles/todos/sessionState）；`compactPartial`（局部压缩）、`editLastUser` / `lastUserText`、`fork`、`refreshMemory`、`setPermissions` / `setHooks` / `getTodos`；引擎侧 `forkSession` / `editLastUser` / `getTrace` / `setLogLevel` / `enableOutsideProject` / `reloadHooks`。
- **成本与上下文**：`tokenizer.js`（gpt-tokenizer 真实 BPE，`countTokens`；缺失时退回字符估算）、`model-limits.js`（模型窗口表 + `computeMaxTokens`：cap 含思考预算，先扣预算再取可见输出）、`context-compact.js` 的 `partialCompactMessages`、`agent-prompt.js` 的 `applyAnthropicCache`（system / 最后一个工具 / 最后一条消息 `cache_control`）。
- **安全与权限**：`permissions.js`（规则 `[动作:]工具[(模式)]`，deny > allow > ask；`loadRules` 同时接受 `{permissions:{...}}` 与扁平 `{allow,deny,ask}`；路径目标含绝对路径、原始路径与项目相对路径；`batch_edit` 沿用 write_file/edit_file 规则；`rememberRule` / `persistRule` 写回 config.json）。`hooks.js`（PreToolUse / PostToolUse / UserPromptSubmit / Stop；配置项为扁平的 `{matcher, command}`；合并 config.hooks、`~/.api-usage-tracker/hooks.json`、`<root>/.apicode/hooks.json`）。`agent-tools.js` 执行顺序：MCP → PreToolUse → 路径边界（`isInsideRoot`，`allowOutside` 或 allow 规则可放行）→ 权限规则 → 先读后写（`readFiles` + `normPath`）→ plan 拒绝危险 → confirm（支持 `{approved, remember}` / `'remember'` / `'allow_always'`，remember 写规则并回调 `onRemember`）→ 执行 → PostToolUse。确认框四个按钮 `y/n/a/s`，`s` = 始终允许并记住。`updater.js`：`verifyIntegrity`（SRI sha1/256/384/512，timingSafeEqual）、`downloadVerifiedTarball`；`checkAndAutoUpdate` 除 `skipVerify` 外一律先下载校验再安装（即便注入了 `install`）。
- **编辑质量**：`edit-match.js`（`findExactOrFuzzy` / `countMatches` / `replaceLines`（1-based 闭区间，非法范围返回 null）/ `fuzzyRegExp`）；`edit_file` 与 `batch_edit` 均按 精确 → 空白模糊 → 按行号 回退；`read_image` 返回 JSON 字符串（image / media 块）。
- **多模态与通道**：`media.js`（`readMediaFile` / `toOpenAIPart` / `toAnthropicPart`）；`clipboard.js` 的 `readClipboardImage` / `parseClipboardImageOutput`（剪贴板图片 → 临时 PNG）；`providers.js`（`resolveProvider` 支持 azure / copilot / bedrock / vertex，`exchangeCopilotToken` 换短期 token）；`mcp.js` 的 `McpRemoteClient`（Streamable HTTP JSON / SSE 响应流、旧版 SSE 的 GET+POST endpoint）、`createSseParser`、`discoverOAuthMetadata` / `getOAuthToken`、sampling / roots / ping、resources / prompts 与合成工具 `list_resources / read_resource / list_prompts / get_prompt`。
- **可观测性** `logger.js`：级别 silent/error/warn/info/debug（`APICODE_LOG_LEVEL`），JSONL 写 `~/.api-usage-tracker/logs/apicode-YYYYMMDD.log`；`startTrace` / `startSpan` 记录模型与工具耗时，`APICODE_TRACE_FILE` 可追加 span。
- **界面**：dock 新增 `/todo /fork /retry /edit /memory /trace /log /paste`；`pasteClipboard` 图像回退（插入 `请用 read_image 查看这张剪贴板图片：<file>`）。
- **工程**：`test/*.test.js`（`node:test`，`npm test` = `node --test "test/*.test.js"`）；`.github/workflows/ci.yml`（Node 20/22/24 × Linux/Windows + 覆盖率）；Issue / PR 模板；`CONTRIBUTING.md`；`README.en.md`。
- **测试注意**：`runPrint` 在测试里要传 `stdinText`（否则会等 process.stdin 直到 EOF）；Agent 的 OpenAI 分支 `messages[0]` 是 system 消息，下标从 1 起算。

<!-- /apicode:reference -->

## 编辑时需要知道的规则与坑

- **全部 CommonJS**（require/module.exports），chalk 用 v4（CJS 兼容）；不要引入 ESM 语法
- **baseUrl 规范化因协议而异**：OpenAI 兼容 → 必须以 `/v1` 结尾（SDK 再拼 `/chat/completions`）；Anthropic → 必须去掉 `/v1`（SDK 自己拼 `/v1/messages`）。见 `agent-prompt.js` / `ai-client.js` 的 `normalizeBaseUrl`
- **危险工具操作**（含 write_file / edit_file / batch_edit / ast_edit / git_commit / create_dir / run_shell 等）必须经过 confirm 回调由用户 y/n/a/s 把关；agent-tools 默认做路径边界校验（限制在 rootDir 内，allowOutsideProject 或 allow 规则可放行），路径按 rootDir（process.cwd()）解析
- **技能索引进 system prompt**（`skills.js` 生成 → `agent.js` 的 `buildSystemPrompt(model, skills)`）：按 10K 字符预算自适应降级（描述 24 字 → 12 字 → 只列名字；本机 330 个技能 ≈ +3K token/请求，而 agentic loop 每一步都重发 system prompt，成本要按步数估）。`Agent.setSkills()` 热刷新会改写 OpenAI 分支的 `messages[0].content`；Anthropic 分支 system 每次请求现取、天然生效；`switchModel` 重建 Agent 时必须继续带 `config.skills`。读正文前一律先过 `skills.js` 的 `isSkillRecordSafe(skill)`（`readSkillBody` 内自检 + `queueSkill` / `load_skill` 调用点各一道）：只允许读「当下真实的技能根 / `<技能目录>` / 固定文件名 `SKILL.md`」，文件名不对、`../` 逃逸、`root` 谎报、手搓对象一律拒读——新链路会 `readFileSync(skill.file)`，不加这道边界就退化成任意文件读取（提交前扫描已报过，别撤）。`load_skill` 是只读工具、**不进** DANGEROUS；技能自带脚本一律由模型经 `run_shell` 在技能目录内跑（有意不设专用脚本执行器，避免重复实现与二次确认）。技能目录常是符号链接 / Windows junction，判定要用 `fs.statSync`（跟随链接）而不是 Dirent 的 `isDirectory()`。`src/cli/commands.js` 的 `/skills` 走 `ui.print` / `ui.showInfo`（内部自动重绘输入行），不要往 `handleScrollCommand` / `handleCommand` 那两段死代码加 case。
- **技能手动加载走「队列 → 随下一条消息发出」**：`repl-agent-engine.js` 的 `queueSkill()` 把正文放进 `pendingSkills`，`_composeMessage()` 在 `sendMessage` 时拼成 `【已加载技能：X】…\n\n【用户消息】\n<原文>` 发出去并移入 `loadedSkillNames`（无队列时原样返回，老行为不变）；`clearSession()` 同时清空两者。**别改成直接往 `agent.messages` 塞 user 消息**：Anthropic 分支历史上连续同角色消息与「用户还没说话就出现 user 块」都会改变对话形状。技能正文入历史后每轮重发，卸载手段只有 `/clear`。
- **Agent 风格（`styles.js` + `/style`）只允许动表达层**：`buildSystemPrompt` 的拼接顺序固定为 base → 技能索引 → 风格段（风格在最后，近因最强）；默认 `code` 的 `blocks` 必须保持为空数组，让 `buildStylePrompt('code') === ''`，否则「未启用功能时的提示词」就不再逐字节一致（已有断言）。运行时切换走 `Agent.setStyle()` → `_syncSystemPrompt()`（与 `setSkills` 共用同一套：重建 prompt 并在 OpenAI 分支改写 `messages[0]`）；`engine.switchModel()` 重建 Agent 时必须继续带 `config.style`。新风格的文案**不得**削弱 base prompt 的纪律（危险操作确认、如实回答模型名、报错原样呈现），也不要写 `${...}` 这类占位符——blocks 是普通字符串，会被原样塞进提示词。UI 侧 `uiPrefix` 只加在 `showInfo`；`showError` 与危险确认文案保持原样，风格标签只出现在统计栏（纯 `console.log`，不影响面板游标记账）。选择持久化在 `config.json` 顶层 `style` 字段，`loadConfig/saveConfig` 整对象读写可直接复用；无效值必须回落 `DEFAULT_STYLE` 而不是报错。**落点只有一处**：面板确认（`acceptPanelItem` 的 `choice` 分支）与 `/style <id>` 都调用 `src/cli/actions.js` 的 `applyStyleChoice(id, engine, ui, config)`（`setStyle` + `setUiStyle` + `config.style` + `saveConfig`，保存失败只降级提示），不要再复制第二份。
- **REPL 的 `/` 候选面板（`bin/cli.js` 的 `panel` / `renderPanel` / `refreshPanel`）**：terminal-kit 装的是 **3.x**，**没有** `eraseLineThenEnd`、`moveCursor`、`cursorLocation` 这些 1.x 名字——可用的是 `eraseLine()`(ESC[2K)、`eraseDisplayBelow()`(ESC[0J)、`eraseLineAfter()`(ESC[0K)、`up(n)/down(n)`（**只接正数**）、`move(dx,dy)`（带符号）、`column(n)`、`deleteLine(n)`。面板画在输入行下方、不永久占行，做法是逐行 `term('\n') → column(1) → term(行文本) → styleReset()`（**styleReset 必须在换行前**，否则屏底新造的行继承背景色），画完 `term.up(rows) + column(1)` 回输入行；重绘靠 `column(1) + eraseLine + eraseDisplayBelow` 一次清掉「输入行及其下方」（下方只可能是面板）。因此：**绝不能用 `getCursorLocation()` 定行号**（异步、200ms 超时、Windows 有 6 处兜底会跳到底行），每行必须按 `term.width - 1` 自己截断（终端物理换行会把行数记账打乱），非 TTY（`process.stdout.isTTY` 为假，termconfig 退化成空串/空格）直接不画，`resize` 时收起面板。按键按 `name` 白名单分派（`UP/DOWN/TAB/SHIFT_TAB/ENTER/ESCAPE`）；`data.isControl` 在 terminal-kit 里**从未被赋值**，`bin/cli.js` 现有的 `if (data.isCharacter && !data.isControl)` 是死条件，别继续依赖。`singleColumnMenu` 不适合做实时过滤（无输入过滤、字符键被吞、没有 `setItems`、逐键重建会在屏底反复造行），它只留给 `/model` 这类静态列表。
- **面板防漂移的铁律**：`term.up(n)` 的前提是「记账行数 == 真实下移行数」，而只要有一行触到右边界物理换行，真实行数就会比记账多，表现为**每按一次 ↑↓ 多出一行、上面留下旧的 `> ` 残渣**（已踩过：按 `String.length` 裁中文描述，100 列的终端里一行实际吃掉 155 列）。所以任何往面板里画的文本都必须经 `term-width.dispWidth/clipW` 按**显示列**裁剪，行预算取 `term.width - 4`，出图前用 `skillPanel.fitsOneRowEach(lines, term.width)` 校验；不通过就**整块不画（fail-closed）**，绝不能画歪。改 `skill-panel.js` 后请跑一遍行宽断言（纯函数、无需 TTY；已覆盖 12–400 列 × 6–50 行 × 12 组查询 × 三种选中位 → 35 万余行零超宽）。
- **面板是「完整列表 + 滚动窗口」，不是「屏上那几条」**：`panel.items` 存全部匹配项（`skillPanel.buildItems`，命令全部 + 技能上限 `maxItems=400`），`panel.sel` 是绝对选中下标、`panel.win` 是可见窗口起点，`buildLines` 依据 `{selected, winStart, rows}` 切片渲染。可见正文行数 = `skillPanel.panelRowBudget(term.height) - 1`（减掉提示行）。按键：`↑↓` 逐条（越界即滚动窗口 = 翻页）、`PgUp/PgDn` 整页、`Home/End` 首尾、`Tab/Enter` 接受、`Esc` 收起；`moveSel/jumpSel` 负责把 sel 保持在 [win, win+rows) 内。**别再退回「只取前 N 条 + hi 取模」**——那样几百个技能永远选不到后面的（已踩过）。查询词变化时 `refreshPanel` 会把 `sel=0 / win=0` 复位。
- **max_tokens 为 32000，不做自动续写**（v1.2.1 行为）：截断时提示用户输入「继续」接续；会话历史跨轮保留。改动这块前先看 `repl-agent-engine.js` / `agent.js` 里的截断处理
- **面板有两种模式（`panel.mode`）**：`'slash'` = 输入 `/` 的实时搜索；`'pick'` = 命令回车后的二级选择（目前只有 `/style` 无参数）。两种模式**共用**同一套 `renderPanel / moveSel / jumpSel` 与 `up(n)` 记账，所以打开二级面板只能经注入的 `skillUi.pickStyle()` → `beginPick(items, hint)`（它先 `hidePanel()` 复位、再立条目），**绝不能直接给 `panel.items` 赋值**。不变式：`hidePanel()` 把 mode 复位成 `'slash'` 并清 `hint`，`refreshPanel()`（搜索路径）也强制复位，`renderPanel()` 的两条 fail-closed/异常分支同样复位——所以 mode 与 items 永远不会互相打架。`beginPick` 在非 TTY、条目为空、或行宽放不下（被 fail-closed 清空）时返回 `false`，`handleFixedCommand` 的 `/style` 据此退回原来的静态列表文案。pick 模式按键：数字 `1-9` 直接选中该项，其余字符先收起面板再按普通输入走；`Enter`/`Tab` 走 `acceptPanelItem`（按 `item.type === 'choice'` 分派）；`Esc` 收起并回报「仍使用 X」（`wasPick` 要在 `hidePanel()` 之前取）。别把二级面板写成 `singleColumnMenu`：它自带阻塞、要临时摘掉 REPL 的 keyHandler，只有 `/model` 那种长静态列表值得（见下一条）。
- **terminal-kit 按键监听**：弹出菜单时要临时 `term.removeListener('key', keyHandler)`，结束后 `term.grabInput({ mouse: false })` 再装回，否则菜单和 REPL 抢按键（参考 `src/cli/setup.js` 的 `pickModelInteractive`）
- **`/exit` 是软返回，`/quit` 才是退进程**：`/exit` 只复位界面（清输入行、收候选面板），会话上下文、`pendingSkills`、待发送队列、token 统计一律不动，用户接着聊；`/quit` / `Ctrl+C` 才 `process.exit(0)`。`/exit` 的分支里**绝不能有 `process.exit`**。
- **`handleFixedCommand` 够不到 REPL 的私有状态**：它在 `src/cli/commands.js` 里是模块级函数，而 `inputBuffer` / `panel` / `hidePanel` 都定义在 `bin/cli.js` 的 `startREPL` 闭包内（`node --check` 只验语法，查不出这类越界引用）。要动这些状态必须像 `report` / `pickStyle` 那样经 `skillUi` 参数注入回调——`/exit` 用的是注入的 `softExit`，调用前先 `typeof … === 'function'` 兜底。
- UI 文案、代码注释、系统提示词全部为中文；README 部分内容已过时（其自述「以文件里面的为准」），改动行为后应同步更新 README
- 用户数据目录默认 `~/.apicode/`（records.json / config.json / apistat.db 等；老用户已有 `~/.api-usage-tracker/` 时兼容沿用），经 `src/paths.js` 解析，已在 .gitignore 排除，勿提交
- read_image 返回 base64 图像内容，走 OpenAI / Anthropic 的视觉消息格式（见 `agent-runners.js` 中的消息构造）

- **新增工具的规则**：任何会写文件或执行外部动作的工具都要加入 `agent-tools.js` 的 `DANGEROUS`（或 `mcp__` 前缀走同一套模式判断），补 `previewFor` 预览；`plan` 模式对所有危险工具一律拒绝，不要绕过 `executeTool` 入口的判断。写文件前必须调 `backup(p)` 登记原始版本。`/rollback` 回滚后备份条目清空。
- **`src/tui/dock-renderer.js` 的 `clipPlain` 返回 `{text, width}` 对象**，不是字符串（`ansi.js` 里如此）；在 `paint` / `centerLabel` 等拼接处要取 `.text`，否则彩色级别 0 的纯文本终端会出现 `[object Object]`。
- **`node test-round2.js`** 是第二轮功能的本地验证脚本（不入包、不提交），覆盖 modes / 压缩 726K / AGENTS.md / 备份回滚 / batch_edit / run_build / run_tests / MCP 假 stdio 服务 / 模式浮层与粘贴折叠。

- **字标 / 开屏 / 对话衔接（第三轮）**（旧的 `boot-anim.js` / `ui-fx.js` 条目里关于 `splash.js` 15 秒动画与 `scanRail` 载入动画的描述已过时，以本条为准）：
  - `src/wordmark.js`：**大字彩色流水灯字标**，所有出现 APICODE 的地方共用（开屏、对话衔接、对话页头、输入框上边框、`ui-fx.brandLines`、固定 UI / 旧全屏 UI / `cli-agent` 横幅）。5 行块状字形（横向 9 列宽、2 列粗笔画，`I` 7 列，整词宽 67 列）+ 循环色环 `FLOW_STOPS` 横向流动 + 灯珠高光；`headerSegRows/headerRows` 在终端 ≥ 70 列（`bigFits`：67 + `▌ ` 2 + 1 边距）时输出带 `▌ ` 竖条的 5 行大字，否则退回单行 `▌ APICODE  v版本`；`flowSegs/flowAnsi` 是单行流水灯（`dock-renderer.js` 的 `drawTopBorder`）；`bigSegRows/bigAnsi` 供开屏与页头；`bigHalfSegRows(text,{top})` 是**半行分辨率**版本（`top` 可取 .5 步进，用 `▀`（fg 上半行 + bg 下半行）/`▄`/`█` 组合），开屏升起与对话衔接滑动都用它，整数顶边时与 `bigSegRows` 逐格一致。颜色是「列坐标/span − t×speed」的纯函数，`animate=false` 冻结在 t=0；颜色按 8 级量化（`quantizeHex`）防止 `ansi.js` 的 `fgSeq` 缓存无限增长；`colorLevel()<=0` 只输出纯文本字形。新增 APICODE 展示位一律走本模块，不要另写 Logo。
  - `src/splash-intro.js`：开屏动画（lusion.co 风格，约 2 秒，备用屏内播放，不往主屏 / 对话记录写任何一帧）。`renderSplash(t, W, H, o)` 是纯函数（大字流水灯字标缓动升起 + 强调色细线从中心展开 + `AI 对话 CLI · v版本` 淡入 + 结尾淡出），`playSplash()` 负责时钟、任意键跳过、Ctrl+C 退出与异常静默降级。开关 `animAllowed()`（`--no-anim` / `--no-splash` / `APICODE_NO_ANIM=1` / `APICODE_NO_SPLASH=1`）且终端 ≥ 80×24；时长 `--splash-duration` / `APICODE_SPLASH_DURATION`（0.3–15s，默认 2.0）。`boot-anim.js` 的 `bootScreen()` 在 TTY + `shouldAnimate()` + ≥80×24 时委托 `playSplash()`，否则输出一行 `APICode v<版本> · AI 对话 CLI`（`test-render.js` 断言这行降级文本）；`bin/cli.js` 的 `startREPL` 开头调用 `bootScreen`。
  - **对话衔接**：`REPLDockUI.init()` 在 `animate` 时设 `this.intro`（`INTRO_MS` 1400ms，任意键跳过且不吞键；动画期间 `_setFrameRate(INTRO_FRAME_MS=16)` 提到约 60fps，结束/跳过后 `_endIntro()` 降回 33ms 并强制重算页头字标）；`dock-renderer.js` 的 `applyIntro()`：开头 16% 用 `fadeAnsiRow` 从背景淡入（接住开屏淡出），10%–90% 缓入缓出，大字用 `bigHalfSegRows` 以半行为步长从屏幕中央滑到第 0 行（信息行随行、横向收到左侧），底部输入框从下方滑入；`p→1` 时与正常帧逐格（字符 + 颜色）一致，动画期间 `hits` 清空。`_renderNow` 的 `st.t0 = this._t0`，保证衔接帧与页头字标流水灯颜色相位一致。页头字标在 transcript 里是 `{ __wordmark:true, version }` 占位块，`_syncWrapped` 按 `WORDMARK_MS`（60ms）分桶重算流水灯颜色。旧的 `src/splash.js` / `src/splash-voice.js` 已删除。本地验证脚本 `node test-wordmark.js`（不入包、不提交）。

## 动手前建议先读

- `PLAN.md` — REPL 改造的完整设计文档（架构图、分层、状态栏设计）
- `src/repl-agent-engine.js` + `src/agent.js` — 理解一次对话从输入到统计落盘的完整链路

<!-- apicode:reference v1.13 历史模块清单 -->
## v1.13.0 新增模块（差距补齐）

- 安全：`src/sandbox.js`（bwrap / sandbox-exec / 危险命令）、`src/secrets.js`（脱敏 + AES-256-GCM 配置加密）、`src/updater.js#verifyProvenance`
- 会话：`src/sessions.js`（find / latest / export / import）、`src/checkpoints.js`（步骤快照 / rollback / worktree）、`src/context-compact.js`（按模型窗口自适应阈值）
- 子 Agent 与扩展：`src/subagents.js`（.apicode/agents/*.md）、`src/commands.js`（.apicode/commands/*.md）、`src/custom-tools.js`（.apicode/tools/*.js）、`src/mcp-server.js`（`apicode mcp-serve`）
- 编辑与协议：`src/diff.js`（unified diff / apply_patch）、`src/lsp-client.js`（诊断回灌）、`src/responses-api.js`（Responses API）、`src/retry.js`（429/5xx 退避 + Retry-After）
- 可观测性与输出：`src/cost.js`（预算 / 明细）、`src/otel.js`（OTLP 导出）、`src/json-schema.js`（结构化输出校验）、`src/tui/markdown.js`（高亮 / diff / OSC 8）
- 类型：`index.d.ts`、`sdk.d.ts`；测试：`test/v113-core.test.js`、`test/v113-integration.test.js`
<!-- /apicode:reference -->

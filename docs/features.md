# 上下文压缩（726K 自动压缩 + /compact）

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

## 默认工具配置档（lazy / core / full）

- **默认 lazy 档：Core-9 + `search_tools`**：`read_file`、`list_dir`、`glob`、`grep`、`write_file`、`edit_file`、`run_shell`、`task`、`todo_write` 这 9 个核心工具，外加末尾一个极轻量的 `search_tools`，首轮固定开销约 1,989 tokens（旧版全量约 9,466，省 79%），减少提示词体积并避免稀释模型注意力。
- **扩展工具按需解锁**：模型需要 Git、浏览器、向量索引、质量检查、子 Agent 编排等扩展能力时，先调用 `search_tools`（`query` 关键词 / `groups` 分组名 / `names` 工具名 / `list` 查看目录）解锁，解锁的工具追加在工具列表末尾并在本会话内持续可用，不改写系统提示、不打断 Prompt Cache；遵守子 Agent 白名单与 `permissions.deny`。
- **切换档位**：在 `~/.apicode/config.json` 设置 `"toolProfile": "core"`（只发 Core-9，无 `search_tools`）、`"lazy"`（默认）或 `"full"`（一次暴露全部内置工具）；也可用 `"enabledTools": ["git", "web", "browser", "computer", "media", "code", "quality", "batch", "subagents", "memory"]` 按组 / 按工具名直接启用；环境变量 `APICODE_TOOL_PROFILE` / `APICODE_ENABLED_TOOLS` 同理。
- **MCP 与自定义插件始终可用**：通过 MCP 或 `.apicode/tools/*.js` 加载的工具不受工具档限制。
- **子 Agent 显式工具集优先**：`.apicode/agents/*.md` 的 `tools` 或 `task.allowedTools` 是权威白名单，不再叠加 core 档限制。

## 长任务稳定性与自动更新

- **工具调用折叠**：工具调用和思考链一样默认折叠为一行摘要（`▸ 工具调用 · read_file · 点击展开`），点击摘要可展开/收起参数与结果；并行工具调用各自独立显示执行状态。
- **并行执行**：模型同一轮返回多个工具调用时并行执行；危险操作确认框自动排队，一次只弹一个，选「本次全部同意」后后续确认直接通过；工具结果按原始调用顺序回传给模型。
- **不设轮数上限**：工具循环轮数和并行工具数量默认都不设上限，会一直等到模型给出最终回答，或用户按 Esc 中断。需要限制时可用环境变量 `APICODE_MAX_STEPS`（轮数）和 `APICODE_MAX_PARALLEL_TOOLS`（并行工具数）。
- **不再静默中断**：模型只返回思考内容（`reasoning_content`）不再当作最终回答，会自动继续请求；空响应自动重试（默认不设次数上限）；达到显式设置的轮数上限时会给出可见提示。
- **输出截断自动续写**：`finish_reason=length` / `stop_reason=max_tokens` 时自动续写（最多 3 次）并拼接正文；截断发生在工具调用参数上会丢弃不完整调用并继续。
- **流式超时**：模型流式响应 120 秒无数据会自动中止并报错，不会永远卡在「思考中」。
- **run_shell 异步执行**：命令运行期间界面不冻结，Esc 可中断并结束整个进程树；超时会返回明确原因。
- **只提示、不静默安装的更新检查**：启动后异步检查最新版本，发现新版本只提示「运行 `apicode update` 手动更新」，不会在后台下载或安装任何东西；默认 24 小时检查一次，`config.json` 的 `autoUpdate: false` 或 `APICODE_NO_AUTO_UPDATE=1` 可关闭检查。`apicode update` 会下载 tarball、校验 SRI / provenance 后再安装；只有显式设置 `autoUpdateInstall: true` 才允许后台自动安装。

## 开屏动画与对话衔接（参考 lusion.co）

- **开屏动画**：TTY 下启动 `apicode` 时在**备用屏**内播放约 2 秒的开屏 —— 大字 `APICODE` 彩色流水灯字标从下方缓动升起、色带持续横向流动，下方强调色细线从中心展开并淡入 `AI 对话 CLI · v版本`，结尾整体淡出后归还主屏。任意键立即跳过，Ctrl+C 退出；不往主屏或对话记录里写任何一帧。
- **开关与时长**：非 TTY、`--no-anim`、`APICODE_NO_ANIM=1`、`--no-splash`、`APICODE_NO_SPLASH=1` 不播放；终端小于 80×24 或颜色等级 0 时降级为一行 `APICode v<版本> · AI 对话 CLI`。时长用 `--splash-duration <秒>` 或 `APICODE_SPLASH_DURATION` 调整（0.3–15 秒，默认 2.0）。
- **对话衔接**：进入全屏对话界面（`REPLDockUI.init()`）时播放约 1.4 秒的衔接动画（动画期间帧率提高到约 60fps）：大字流水灯字标连同页头信息从屏幕中央以**半行分辨率**平滑滑到页头位置并淡入，底部输入框从屏幕下方滑入，颜色相位与开屏结束时的色带无缝衔接；任意按键立即跳过且不吞按键。`--no-anim` / `APICODE_NO_ANIM=1` 下不播放，直接显示静态彩色大字页头。
- **防闪烁渲染**：开屏、衔接动画与对话界面的每一帧都选用**同步输出**（`\x1b[?2026h` … `\x1b[?2026l`）包裹，支持该特性的终端会把整帧的多行改写合并成一次刷新；整行重绘时行宽已等于终端宽度就直接覆盖，不再先清空整行再重画（仅内容不足一行宽时才清行）。鼠标在底部状态栏上移动时，只有悬停目标真的变化才会触发重绘。
- **更新内容页（v1.15.0）**：版本变化后的第一次启动，开屏动画结束会紧接着在备用屏播放 lusion 风格的「WHAT'S NEW」页 —— 大字流水灯 `APICODE` 字标、从中心展开的强调线、`v版本 WHAT'S NEW · 更新内容` 徽标、逐条从右侧缓入的版本亮点（标签配色：橙 / 青 / 紫 / 绿 / 黄）以及底部进度条；默认停留 6 秒，任意键跳过，Ctrl+C 退出。每个版本只展示一次（记录在 `~/.api-usage-tracker/whats-new-state.json`）；`--no-whats-new`、`APICODE_NO_WHATS_NEW=1` 可关闭，`--whats-new-duration <秒>` 或 `APICODE_WHATS_NEW_DURATION` 调整时长；`/whats-new` 可随时查看纯文本版。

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

# api-code-cli

**AI 编码助手 CLI** - 类似 Claude Code 的命令行工具，支持读写文件、搜索代码、执行命令、读取图像。当前版本 **v1.9.0**。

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
-  **多 API 支持**: OpenAI、Anthropic Claude、DeepSeek 等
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
| `list_dir` | 列出目录内容 | ❌ |
| `glob` | 通配符搜索文件 | ❌ |
| `grep` | 正则搜索文件内容 | ❌ |
| `run_shell` | 执行 shell 命令 | ✅ |
| `read_image` 🆕 | 读取和分析图像 | ❌ |
| `load_skill` 🆕 | 按名称读取本机技能（SKILL.md）完整指令 | ❌ |

## 📝 命令

```bash
# 启动交互式编程助手
apicode

# 更新到最新版本
apicode update

# 启动代理服务器（可选）
apicode serve

# 在对话模式中的命令
/exit    # 返回对话界面（只收拾界面，会话不重置，可继续聊）
/clear   # 清空对话上下文（也会清掉已加载的技能）
/style   # 切换表达风格（回车后 ↑↓ 选择；也可 /style code、/style neko）
/think   # 思考强度浮层（off / low / medium / high / xhigh，←/→ 调节、Enter 确认）
/history # 历史对话（回车弹列表打开并恢复；/history <编号或ID前缀> 直接打开；/history back 返回上一个会话）
/attach  # 从剪贴板挂入文件（资源管理器 Ctrl+C 复制文件后执行；输入框里也可直接按 Ctrl+V）
/skills  # 技能状态（/skills <名称> 直接加载、/skills all 重扫并列前 40 个）
/quit    # 退出 apicode（同 Ctrl+C）

# 拖拽文件到输入框：终端会粘贴文件路径，自动规范化为绝对路径；提交后 AI 直接读取代码

# 输入 / 即可打开实时搜索面板（↑↓ 选择，PgUp/PgDn 翻页，回车加载）
```

> `/exit` 与 `/quit` 的区别：`/exit` 是**软返回** —— 只把输入行和候选面板收拾干净，回到对话界面；会话上下文、已加载技能、待发送队列、token 统计全部原样保留，接着聊即可。真正结束进程用 `/quit` 或 `Ctrl+C`。

## 长任务稳定性与自动更新

- **工具调用折叠**：工具调用和思考链一样默认折叠为一行摘要（`▸ 工具调用 · read_file · 点击展开`），点击摘要可展开/收起参数与结果；并行工具调用各自独立显示执行状态。
- **并行执行**：模型同一轮返回多个工具调用时并行执行；危险操作确认框自动排队，一次只弹一个，选「本次全部同意」后后续确认直接通过；工具结果按原始调用顺序回传给模型。
- **不设轮数上限**：工具循环轮数和并行工具数量默认都不设上限，会一直等到模型给出最终回答，或用户按 Esc 中断。需要限制时可用环境变量 `APICODE_MAX_STEPS`（轮数）和 `APICODE_MAX_PARALLEL_TOOLS`（并行工具数）。
- **不再静默中断**：模型只返回思考内容（`reasoning_content`）不再当作最终回答，会自动继续请求；空响应自动重试（默认不设次数上限）；达到显式设置的轮数上限时会给出可见提示。
- **输出截断自动续写**：`finish_reason=length` / `stop_reason=max_tokens` 时自动续写（最多 3 次）并拼接正文；截断发生在工具调用参数上会丢弃不完整调用并继续。
- **流式超时**：模型流式响应 120 秒无数据会自动中止并报错，不会永远卡在「思考中」。
- **run_shell 异步执行**：命令运行期间界面不冻结，Esc 可中断并结束整个进程树；超时会返回明确原因。
- **自动检查更新与自动下载**：启动后异步检查最新版本，发现新版本后台自动执行 `npm install -g api-code-cli@latest`，完成后提示重启生效；默认 24 小时检查一次。

## 开屏动画

启动 `apicode` 时会播一段 15 秒的开机序列，配色和终端本身一致 —— 黑底（#0C0C0C）+ 浅灰文字 + 橙色指示点，不另起一层白底，看起来就是同一块终端里多画了几笔几何图形。依次是七个阶段：系统初始化 → 访问授权（`授予访问权限` 按钮）→ 身份资料确认 → 接收访问需求 → 权限读取（多层圆环扫描：外层圆弧逐段描边后持续旋转，中层亮环反向慢转，内层两道细弧最慢，橙色节点依次点亮）→ 品牌欢迎界面 → 进入主界面。整段只属于观感层，播不播都不影响后续流程。

- **长按确认**：`授予访问权限` 和 `确认身份` 两处会停住，必须按住 `Enter`（或 `Space`）约 0.9 秒，蓄力槽填满才继续。按住期间动画冻结在原处，松手蓄力回落；这段等待**不计入** 15 秒总时长。只点一下不会放行。
- **跳过**：动画期间按 `S` / `Q` / `Esc` 立即淡出（约 0.3s），`Ctrl+C` 直接退进程。
- **关闭**：`apicode --no-anim`，或环境变量 `APICODE_NO_ANIM=1`。非 TTY（管道、CI、重定向到文件）、或终端小于 80×30 时，自动降级为一行 `APICode v<版本> · AI 对话 CLI`，不会往管道里灌色块。
- **时长**：默认 15 秒（1.3.x 的 13.5 秒按比例整体放慢，阶段顺序与占比不变；长按等待不占这 15 秒）。`--splash-fast` 或 `APICODE_SPLASH_FAST=1` 压到 30%（约 4.5 秒）；要更精确就用 `--splash-duration <秒>` 或 `APICODE_SPLASH_DURATION=<秒>`（优先级最高）。改各阶段的先后与占比在 `src/splash.js` 的 `TOTAL` 与 `STAGE_AT`，圆环的转速、描边起止、退出时序在 `RING`，长按时长与松手判定在 `HOLD_MS` / `HOLD_GAP_MS` / `HOLD_DECAY`。
- **实现**：`src/splash.js` 是动画本体 —— 画面是时间 `T` 的纯函数 `render(T, W, H)`，七个阶段由同一个虚拟时钟推导，不存在互相打架的定时器；圆弧用盲文点阵（U+2800–U+28FF，每格 2×4 点）按极坐标绘制，一帧帧差分刷新。`src/boot-anim.js` 只是适配层：接 `bootScreen()`、统一时长口径、保留 `glyphWidth` / `colors` / `shouldAnimate` 给 `src/ui-fx.js` 复用。整段在备用屏里播放，结束归还主屏，不会在主界面留下行。
- 宽度测量用的是 `boot-anim.js` 的 `glyphWidth()`，**不用** `src/term-width.js` 的 `dispWidth`（后者对装饰字形取保守值，会把框线算成两倍宽，原因写在文件头注释里）。已在 80×30 ~ 200×60 共 7 种终端尺寸、385 帧上验证零超宽行。

## 跳转页面：居中 + 载入动画

除**选择供应商**（`pickPreset`，保持原样贴左）和**对话界面**本身以外，所有跳转页面（选择 API 配置 / 删除配置 / 选择模型 / 添加配置向导）都做了两件事，实现在 `src/ui-fx.js`：

- **居中**：按**显示列**计算偏移，不用 `String.length` —— 中文与全角字符占 2 列，用字符数居中会整体偏右。列表按**最宽一行**整体平移（逐行各自居中会把编号打散成锯齿）；提示行 `请选择 (…)` 用同一个补白，光标才会落在列表左边界下方。
- **载入动画**：会等待的步骤（拉 `GET /models`、验活、跳转本身）都套了一层**冷青扫描轨道** —— 一段亮色游标在 `▕░░░░░░░░▏` 这样的刻度轨上来回扫，右侧跟着状态文案、耗时秒数与尾注（如 `GET /models`）。为什么不是百分比：这些请求的耗时事先不可知，画一根会停在 87% 的进度条是在说谎；来回扫描是**不确定进度**的通用视觉语言。游标走的是**三角波**而非取模（取模到端点会瞬间跳回起点，看着像卡帧）。整行原地重画，结束后把那一行擦干净再往下走，失败时也先擦干净才抛错。`apicode --no-anim` / `APICODE_NO_ANIM=1` / 非 TTY 一律不出动画。
- **窄终端兜底**：按可用宽度**主动降级**，而不是被裁成半截 —— 先丢尾注、再丢耗时秒数、再把轨道逐格缩短（下限 6 格），三样都丢完还放不下才交给裁剪兜底（截断会拦腰砍断轨道，屏幕上出现半截进度条比不画更像故障）。终端比内容还窄时自动放弃居中、退回贴左排版，并把每行按显示列裁剪（越界即物理折行，会把整屏排版打乱）；绝不会因为「居中」而多折出一行。已在 20/24/30/38/40/44/48/52/56/64/80/100/120/200 列下验证零超宽行。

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

##  配置

配置文件存储在 `~/.apicode/config.json`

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

##  安全特性

危险操作会提示确认：

```
⚠ 需要确认：write_file
│ 新建文件: /path/to/file.js
│ 内容(150 字符, 前 20 行):
│ const express = require('express');
│ ...

执行吗？(y=同意 / n=拒绝 / a=本次全部同意): 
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

##  贡献

欢迎提交 Issue 和 Pull Request！

##  许可证

MIT License - 详见 [LICENSE](LICENSE)

##  相关链接

- [GitHub 仓库](https://github.com/Elc-2077/apicode)
- [问题反馈](https://github.com/Elc-2077/apicode/issues)
- [更新日志](../CHANGELOG.md)
- [图像功能详细文档](../README-IMAGE-SUPPORT.md)


---


Made with ❤️ by [Elc-2077](https://github.com/Elc-2077) and [aoye666](https://github.com/aoye666)

/**
 * 「更新内容」开屏页（lusion.co 风格）：每次版本变化后，在开屏动画结束之后播放一次。
 *
 *   - 备用屏内播放（ESC[?1049h），不污染主屏与对话记录
 *   - 大字流水灯标题 WHAT'S NEW + 版本号 + 从中心展开的强调线
 *   - 各版本亮点按卡片分组，逐条从右侧缓入、颜色渐显（强调色 / 青 / 紫 / 黄）
 *   - 底部进度条，任意键跳过，Ctrl+C 退出；播放（或跳过）后把当前版本写入状态文件
 *
 * 状态文件：Apicode 数据目录下的 whats-new-state.json，兼容旧目录。
 * 关闭：--no-whats-new / APICODE_NO_WHATS_NEW=1 / APICODE_NO_ANIM=1 / APICODE_NO_SPLASH=1
 */

const fs = require('fs');
const path = require('path');
const ansi = require('./tui/ansi');
const wordmark = require('./wordmark');

const BG = '#0b0c10';
const PANEL = '#11131a';
const ACCENT = '#ff6a2b';
const CYAN = '#5ce1e6';
const MAGENTA = '#c05cff';
const GREEN = '#3ddc97';
const YELLOW = '#ffd166';
const TEXT = '#e9e7e2';
const DIM = '#7a8394';
const FAINT = '#4a5263';
const MIN_W = 80;
const MIN_H = 24;
const DUR_DEFAULT = 6.0;
const FPS = 30;

const TAG_COLORS = [ACCENT, CYAN, MAGENTA, GREEN, YELLOW];

/** 更新日志：最新的在前。改版与重大更新都记录在这里。 */
const CHANGELOG = [
  {
    version: '1.25.14',
    title: '咨询与任务验收',
    items: [
      { tag: '咨询', text: '普通提问不再触发验收追问，插入咨询后仍可继续原任务' },
      { tag: '验收', text: '说明测试未启动、失败或结果过期的原因，并提示如何补验' },
      { tag: '权限', text: '工作目录越界时提示如何修正，交互终端可申请单次授权' }
    ]
  },
  {
    version: '1.25.13',
    title: '终端与侧栏独立设置',
    items: [
      { tag: '独立', text: 'CLI 和 VS Code 侧栏分别保存 /think 和 /mod，互不影响' },
      { tag: '升级', text: '安装 1.25.13 的 VSIX 并重新加载窗口，侧栏不再沿用终端偏好' },
      { tag: '权限', text: '侧栏自动执行只对当前对话生效，恢复历史默认只读' }
    ]
  },
  {
    version: '1.25.12',
    title: '侧栏文件粘贴与双向同步',
    items: [
      { tag: '同步', text: 'CLI 和侧栏实时同步 /think 和 /mod，运行中的任务下一轮生效' },
      { tag: '附件', text: '在 VS Code 输入框粘贴或拖入图片、PDF 和文本文件' },
      { tag: '侧栏', text: '顶部可搜索历史、切换服务商，字标与输入框沿用 CLI 动效' }
    ]
  },
  {
    version: '1.25.11',
    title: '补齐最近四版的更新说明',
    items: [
      { tag: '查看', text: '会话中输入 /whats-new，或在终端运行 apicode whats-new' },
      { tag: '回看', text: '按版本查看，例如 /whats-new 1.25.9' }
    ],
    // 旧版曾将错误的内容记为已读。本次升级也让这些用户看到遗漏的重点。
    recap: ['1.25.10', '1.25.9', '1.25.8', '1.25.7']
  },
  {
    version: '1.25.10',
    title: '修复 Claude 长回复和请求中断',
    items: [
      { tag: '长回复', text: 'Claude 长回复和上下文压缩改用流式请求，保留设置的输出上限' },
      { tag: '停止', text: '修复 Claude 和 OpenAI Chat 的中断信号，丢弃不完整的流式工具参数' }
    ]
  },
  {
    version: '1.25.9',
    title: '新增 Ultra、∞ Persistent 和可点击的 /mod',
    items: [
      { tag: '强度', text: '拖动滑杆到 Ultra，点击或拖到 ∞ 进入 Persistent。CLI 可用 /think 6 和 /think 7' },
      { tag: '续写', text: 'Persistent 默认最多续写 10 次，仍受费用和审批限制。高档位可能消耗更多额度' },
      { tag: '模式', text: '在侧栏点击 /mod 切换逐项确认、自动执行或计划模式，自动执行需确认' }
    ]
  },
  {
    version: '1.25.8',
    title: '侧栏支持拖动思考滑杆、选模型和排队',
    items: [
      { tag: '模型', text: '点击模型名搜索服务商的模型，输入 /think 调整思考强度' },
      { tag: '输入', text: '用 / 搜索命令和技能，@ 引用文件。执行中按回车排队，/steer 追加要求' }
    ]
  },
  {
    version: '1.25.7',
    title: 'VS Code 新增侧栏对话和选区引用',
    items: [
      { tag: '侧栏', text: '点击 Apicode 图标打开对话，引用选区、继续追问并逐项确认改动' },
      { tag: '执行', text: '收紧 Windows 沙箱授权范围，命令结果待核实时用 /progress 查看详情' }
    ]
  },
  {
    version: '1.25.6',
    title: '分组工具与任务验收',
    items: [
      { tag: '工具', text: '点击 run N shell… 查看每个工具，再点名称展开参数、结果和补丁' },
      { tag: '执行', text: '/progress 查看需求证据，/steer 调整依赖，/resolve 核对中断的操作' },
      { tag: '验证', text: '跨文件调用与测试检索，三视口登录和表单复测，多项目隐藏用例评测' },
      { tag: '扩展', text: 'VS Code 选区逐块审阅，随包插件与技能支持离线校验、升级和停用' }
    ]
  },
  {
    version: '1.25.4',
    title: '选择面板对齐修复',
    items: [
      { tag: '布局', text: '/think、/mod 和 /update 的选项与进度条左对齐，点击区域同步调整' },
      { tag: '高亮', text: '保留切换动画，切换结束后相邻选项不再残留高亮' }
    ]
  },
  {
    version: '1.25.3',
    title: '会话内更新',
    items: [
      { tag: '更新', text: '/update 打开版本面板，方向键选择，Enter 确认' },
      { tag: '提醒', text: '会话统计旁用橙色显示新版，默认仅提醒，可选择空闲时自动安装' }
    ]
  },
  {
    version: '1.25.2',
    title: '统一会话恢复入口',
    items: [
      { tag: '历史', text: '/history 查看会话和任务状态，选择中断任务即可继续执行' },
      { tag: '进度', text: '也可只查看进度或仅恢复会话，等待下一条输入' }
    ]
  },
  {
    version: '1.25.1',
    title: '长任务恢复与页面检查',
    items: [
      { tag: '计划', text: '/progress 查看计划和待验证项，/history 继续中断任务' },
      { tag: '地图', text: '/map 登录 查找入口、依赖、接口和相关测试' },
      { tag: '布局', text: '编辑页面后检查三个视口，定位溢出并在修复后复测' },
      { tag: '交互', text: '执行时回车排队，/steer 追加到当前任务，支持编号回答' }
    ]
  },
  {
    version: '1.25.0',
    title: '同模型协作与任务验收',
    items: [
      { tag: '验收', text: '分别跟踪构建和测试，未通过时 CLI 返回非零状态' },
      { tag: '上下文', text: '/context 查看工具、项目规范和对话开销，自动去重长工具结果' },
      { tag: '协作', text: '/agents 查看五种角色，按当前模型分工，bench --repo 离线回放 50 个任务' }
    ]
  },
  {
    version: '1.22.2',
    title: '修复 Node 22 下的超时定时器提前退出',
    items: [
      { tag: '超时定时器', text: 'doctor --ping 的 withTimeout、流空闲超时与子 Agent 超时定时器不再 unref：等待期间没有其他活动句柄时事件循环不再提前退出，超时能正常触发，Node 22 / 24 CI 全绿' }
    ]
  },
  {
    version: '1.22.1',
    title: '依赖安全修复',
    items: [
      { tag: 'axios 安全升级', text: 'axios 升级到 ^1.23.0，修复 GHSA-6746-99mh-37fc（原型污染导致 fetch signal 清理时的未捕获异常）；npm audit 0 漏洞' }
    ]
  },
  {
    version: '1.22.0',
    title: '多 Agent 编排 · 编辑验证闭环 · SQLite 状态库 · 统一适配层',
    items: [
      { tag: 'SQLite 状态库', text: '会话 / 用量记录 / 后台任务 / 检查点元数据统一进一个 SQLite（WAL + 忙重试），多窗口并发写不再互相覆盖；没有 node:sqlite 的 Node 20/22 自动退回 JSON，旧数据首次打开自动导入' },
      { tag: '统一适配层', text: '新增 ProviderAdapter：把 OpenAI / Anthropic / Responses 三套循环的重试、超时、诊断打点、缓存断点、usage 归一化与工具批次抽成标准适配层，三端行为不再漂移' },
      { tag: 'worktree 隔离', text: '写操作子 Agent 默认进独立 git worktree 分支，各自提交干净 diff，主 Agent 用 worktree 工具 list / diff / accept / discard 统一验收合并，只读调研共享工作区' },
      { tag: '确定性工作流', text: 'run_workflow 工具与 apicode workflow：用轻量配置定义 command / prompt / fanout / foreach / aggregate / gate 固定流水线，确定性流程交给代码跑' },
      { tag: '验收闸门', text: '结构化任务状态块记录原始目标、已改文件、测试结果与待办，压缩时强制保留；任务结束前验收闸门拦截失败或未验证的改动，先提醒修复，多次后附警告' },
      { tag: '常驻 LSP', text: 'TS / Pyright / gopls / rust-analyzer 后台常驻复用，每次 edit_file 后增量拉取最新诊断附在工具返回值里，比冷启动 CLI lint 快一个数量级' },
      { tag: '影响面 + 分层验证', text: '改了导出符号自动附上跨文件调用点；改完只跑受影响单测（node --test / vitest / jest），前端改动自动无头浏览器扫 Console 报错与白屏' },
      { tag: '模型家族调优', text: '按 Claude / GPT / DeepSeek 差异化调优系统提示词；失败自纠偏升级——工具参数不是合法 JSON 不再用空参数误执行，空响应 / 只思考 / 截断丢弃给出家族定制提示，相同参数连续重复调用附【自纠偏】提醒防死循环' }
    ]
  },
  {
    version: '1.21.0',
    title: '透明诊断 · 工具按需懒加载 · 统一数据目录',
    items: [
      { tag: '透明诊断', text: '新增 apicode doctor 与会话内 /doctor：核对请求模型 vs 实际返回模型（抓中转偷换）、思考档位与每轮 thinking tokens、缓存命中率、已压缩次数、首轮固定开销、沙箱 / MCP / 浏览器就绪状态；--ping 做一次极短探活测延迟，兼容 OpenAI / Anthropic / Responses 三种协议' },
      { tag: '按需懒加载', text: '默认工具档改为 lazy：首轮只暴露 Core-9 + 一个极轻量的 search_tools，需要 Git、浏览器、向量索引等扩展工具时由模型按关键词或分组解锁，解锁的工具追加在列表末尾、不改写系统提示前缀，不打断 Prompt Cache，并遵守子 Agent 白名单与 permissions.deny；首轮固定开销比 full 档省 79%' },
      { tag: '统一数据目录', text: '新增 src/paths.js 统一管理数据目录：优先 APICODE_HOME，新用户默认 ~/.apicode，老用户已有 ~/.api-usage-tracker 时继续兼容；apicode migrate-home 一键安全迁移（复制 → 校验 → 旧目录改名备份，支持 --dry-run / --force / --keep-legacy）' },
      { tag: '文档与基准', text: 'README 首页重新定位（零黑盒、首轮超低 token 开销、全模型与中转站零摩擦、Windows 原生友好）；docs/comparison.md 补充可复现的实测对比：首轮输入 token、编辑命中率、费用与耗时' }
    ]
  },
  {
    version: '1.20.10',
    title: '安全与稳定性修复 · 沙箱 / 权限 / 提示词 / 编辑匹配',
    items: [
      { tag: '沙箱安全', text: 'Linux bwrap 沙箱默认断网（仅显式允许网络时才放行）；修复 Windows 危险命令正则误伤普通路径和参数换序 / 大小写绕过' },
      { tag: '权限规则', text: '命令规则中的 * 可跨 / 匹配，deny 不再被路径绕过；batch_edit 的 allow 需覆盖批次内所有文件；写入记住的规则时配置读取失败不再覆盖原配置' },
      { tag: '模型稳定性', text: '系统提示只提及实际启用的工具；空响应重试默认 3 次、截断续写默认 5 次；OpenAI 模式保留工具调用前的说明文字' },
      { tag: '编辑匹配', text: '修复单行替换为多行时的缩进丢失，以及按行替换传入空文本时插入空行而不是删除行的问题' }
    ]
  },
  {
    version: '1.20.9',
    title: '修复任务清单面板遮挡对话内容',
    items: [
      { tag: '界面修复', text: '任务清单面板改为占用底部独立行，正文视口自动让出高度，不再盖住最新对话；滚动与翻页按剩余视口计算，点击面板区域也不再穿透触发下方思考过程 / 工具调用折叠行的展开与收起' }
    ]
  },
  {
    version: '1.20.8',
    title: '修复 apicode update 直接打开交互界面',
    items: [
      { tag: '更新命令', text: '修复 apicode update 在检查更新后未退出、直接进入 REPL 交互界面的问题；现在会输出检查结果后正常退出，更新失败时也会给出错误提示并退出' }
    ]
  },
  {
    version: '1.20.7',
    title: '架构与体验精简 · 默认核心工具档 · 更准的编辑与更省心的更新',
    items: [
      { tag: '瘦依赖', text: '删除历史残留的旧界面文件，移除 blessed / blessed-contrib / commander / http-proxy 等未使用依赖，终端界面统一使用 terminal-kit；升级 lodash 修复安全漏洞' },
      { tag: '工具档', text: '默认只向模型暴露 9 个核心工具（读 / 写 / 改 / 搜 / 终端 / 子任务）；浏览器、语音、电脑控制、Git、联网搜索等通过 toolProfile: "full" 或 enabledTools 按需启用，MCP 与插件工具始终可用' },
      { tag: '编辑准确率', text: 'edit_file / batch_edit 统一走 applyEdit：修复 CRLF 文件匹配到却替换不到，模糊匹配逐行对齐缩进并保护标识符边界，支持按行号回退；Anthropic 提示缓存断点落在最后一个非 thinking 块' },
      { tag: '只提示更新', text: '启动时只检查并提示新版本（apicode update 手动更新），不再后台静默下载安装；apicode update 仍会校验哈希并自动安装' },
      { tag: '稳定性', text: '修复 Windows AppContainer 沙箱并发初始化时授权互相覆盖的问题；新增 npm run bench（19 个真实开源风格编辑用例）与 npm run typecheck；README 精简为一屏并配 15 秒演示 GIF' }
    ]
  },
  {
    version: '1.20.6',
    title: '大仓库语义向量索引 · 真正的 embeddings 检索与跨文件理解',
    items: [
      { tag: '语义向量', text: '新增语义向量索引（src/vector-index.js）：按函数/类/方法符号边界把源码切成带行号的块（超大符号按行窗口重叠切分），调用 OpenAI 兼容的 /embeddings 接口生成向量（默认 text-embedding-3-small，可用 config.embeddings 或 APICODE_EMBEDDINGS_* 自定义端点 / 模型 / 维度）' },
      { tag: '增量缓存', text: '向量与块元数据以 Float32 base64 紧凑持久化到 ~/.api-usage-tracker/cache/vector-index/，按文件 mtime + size 与块内容哈希增量复用：无改动零请求、改动文件只重嵌变化的块；单次最多嵌入 600 块（可调），大仓库分批构建，剩余块下次自动继续' },
      { tag: '跨文件理解', text: 'search_code 接入向量检索：余弦相似度取 Top-K 代码块并按文件聚合，结果直接给出文件行号范围、符号名以及沿 import 依赖关系的「相关文件」（谁引用它 / 它引用谁）；可用 mode=vector/keyword 切换，refresh 强制重建' },
      { tag: '回退策略', text: '未配置 embedding 或接口不可用时自动回退原有 TF-IDF 检索并给出提示，离线环境不受影响；Anthropic 主 API 的 key 不会自动用于 embeddings（需在 config.embeddings 单独配置）' },
      { tag: '索引管理', text: '新增 vector_index 工具：status 查看模型 / 维度 / 块数量与配置，build 增量或全量建立索引（可传 max_chunks 分批），clear 清空缓存' }
    ]
  },
  {
    version: '1.20.5',
    title: '代码完成能力与工程质量保障升级 · 测试随仓库提交',
    items: [
      { tag: '自动检查', text: '编辑文件后自动运行项目已配置的 lint / format 检查（eslint / prettier / ruff / flake8 / black / gofmt，优先使用本地 node_modules/.bin），发现问题立即回灌给模型修复；未安装工具时静默跳过，config.autoLint=false 可关闭' },
      { tag: '自动检查', text: '新增 config.autoFormat：设为 true 时编辑后自动调用项目格式化工具写回（默认关闭，只做 --check 只读检查）；检查结果同时显示在工具调用结果里' },
      { tag: '失败摘要', text: 'run_tests / run_build 失败时自动提取【失败摘要】（node:test ✖、Jest FAIL / ●、pytest FAILED / ERROR、Go --- FAIL、Mocha、Cargo 以及 Error / 断言 / TypeScript 错误行），放在完整输出之前，模型先看摘要定位再修复' },
      { tag: '代码评审', text: '新增 code_review 工具：自动收集 git diff 与改动文件，先静态扫描冲突标记 / debugger / console.log / print 调试输出，再启动只读子 Agent（仅限 read_file / grep / git_diff 等只读工具）评审正确性、边界条件、安全与可维护性，不修改任何文件' },
      { tag: '质量规范', text: '系统提示新增最小改动原则、完成后自检清单（未使用 import / 变量、调试输出、遗留 TODO、冲突标记、临时文件与硬编码密钥）、编辑后自动检查说明与大改动前 code_review 评审要求' },
      { tag: '测试工程', text: 'test/*.test.js 随仓库提交，GitHub Actions CI 在 Linux / macOS / Windows 上新增 npm test 步骤，每次提交都会运行全部测试' }
    ]
  },
  {
    version: '1.20.4',
    title: '上下文管理与压缩加强 · 子 Agent 调度成熟度提升 · 会话界面修复',
    items: [
      { tag: '上下文压缩', text: '自动压缩改为渐进式：用量达到阈值 70% 时提醒一次（可用 /compact 或 /compact partial）；达到阈值先做局部压缩（零模型调用，只清理较早的大工具输出），仍超阈值再做完整摘要压缩' },
      { tag: '上下文压缩', text: '完整摘要保留最近一段完整对话（从普通用户消息开始的安全尾部，默认 4 条，config.compactKeepRecent 可调），并附上任务清单与本次已修改文件的状态快照；英文对话自动使用英文摘要指令与摘要包装' },
      { tag: '上下文压缩', text: '摘要器不可用或失败时自动兜底（compactFallback：丢弃最旧的对话消息，保留 system 与最近对话），不再直接按超长上下文发送；单个工具结果超过 60000 字符时保留头尾、中间截断（config.toolResultMaxChars 可调）' },
      { tag: '子 Agent 调度', text: '新增会话级任务调度器：子 Agent（含 parallel_tasks / orchestrate / 后台任务）受全局并发上限约束（默认 4，config.subagentConcurrency 或 APICODE_SUBAGENT_CONCURRENCY 可调），超出自动按优先级（task.priority）排队；嵌套子任务复用当前槽位，不会死锁' },
      { tag: '子 Agent 调度', text: '后台子 Agent 新增进度（已调用工具次数 / 最近工具）、tokens 统计与超时（task.timeout_sec / config.subagentTimeoutSec，超时状态标记为 timeout）；完成后写入通知队列，主循环下一步自动把结果交给模型，不必反复轮询 task_status' },
      { tag: '子 Agent 调度', text: 'parallel_tasks 支持单任务重试（retries）与超时（timeout_sec），汇总头部显示成功 / 失败数量并截断过长结果；子 Agent 使用独立的任务清单与已读文件副本，不再串改父 Agent 的 todo_write；task_status 展示进度、tokens 与调度器运行 / 排队情况' },
      { tag: '界面修复', text: '修复会话界面任务清单面板显示成彩色 [object Object] 的问题；修复工具调用块未进入折行缓存导致思考链 / 工具详情无法点击展开的问题；任务清单热区不再拦截正文折叠行的鼠标点击' }
    ]
  },
  {
    version: '1.20.3',
    title: '跨平台沙箱加固 · PR 评审意见处理 · 内联 diff 逐块接受/拒绝',
    items: [
      { tag: '跨平台沙箱', text: 'Linux bubblewrap 加固：只读根文件系统、仅项目根与临时目录可写、独立 IPC/UTS/PID 命名空间，默认 --unshare-net 禁网（sandboxNetwork 可放开）' },
      { tag: '跨平台沙箱', text: 'macOS sandbox-exec 的 seatbelt 配置默认 (deny network*)，写白名单覆盖项目根、/private/tmp、/private/var/folders 及自定义临时目录' },
      { tag: '跨平台沙箱', text: '新增 bwrap / sandbox-exec 实际可用性探测（user namespace 被禁用或策略禁用时自动识别并给出原因）；sandbox=on 探测失败拒绝执行，auto 回退软沙箱；新增 apicode sandbox 命令查看当前平台沙箱状态（--json）' },
      { tag: 'PR 评审', text: 'apicode pr-fix 现在同时处理 PR 评审意见：读取 reviews、行内 review comments 与普通评论（过滤机器人），检查全绿但有未处理意见时也会调用 Agent 逐条修复' },
      { tag: 'PR 评审', text: '新增 --reply 修复推送后逐条回复评审（行内评论走 replies 接口，其余合并回复）；--no-reviews 可关闭评审处理；--dry-run 展示待处理评审意见' },
      { tag: '内联 diff 评审', text: '会话界面的每个 diff hunk 带 [接受] [拒绝] 按钮：点击「拒绝」立即从文件回退该块（保留其余已接受改动），再点「接受」恢复；文件头实时显示有效增删行数与已拒绝块数' }
    ]
  },
  {
    version: '1.20.2',
    title: '会话界面内联 diff · AI 修改代码实时可见',
    items: [
      { tag: '内联 diff', text: 'AI 修改文件时，会话界面的工具块直接显示彩色 diff：删行红色、增行绿色、@@ 青色、上下文灰色，文件头带 +N -N 统计，无需点击展开；超过 80 行自动折叠' },
      { tag: '覆盖范围', text: 'edit_file / write_file（新建 / 覆盖）/ batch_edit / apply_patch / ast_edit / notebook_edit 均记录改动前后 diff；一次改动多个文件时每个文件单独一段' },
      { tag: '兼容', text: '并行工具调用各自记录 diff 互不干扰；普通终端模式与 apicode -p 非交互模式同样打印彩色 diff' }
    ]
  },
  {
    version: '1.20.1',
    title: '复杂任务编排 · 自动 PR 修复闭环 · 视觉回归验证',
    items: [
      { tag: '任务编排', text: '新增 orchestrate 工具：用 DAG 描述多步骤任务（depends_on 声明依赖），按拓扑层级并行执行、失败自动重试、上游结果自动注入下游提示词，支持 on_failure 继续/停止与独立 git worktree 隔离' },
      { tag: '任务编排', text: '编排过程实时持久化到 .apicode/orchestrations/<id>.json，结束后输出逐步状态、尝试次数、失败原因与各步骤结论；子 Agent 新增 cwd 参数可在指定目录（如 worktree）中工作' },
      { tag: 'PR 修复', text: '新增 apicode pr-fix [PR编号]：读取 PR 的 check-runs 与 commit status，等待检查完成；有失败时汇总失败日志与 PR 改动文件，调用 Agent 修复 → 自动提交推送 → 复查，直到全部通过或达到 --max-rounds' },
      { tag: 'PR 修复', text: '支持 --dry-run 仅查看失败与将发送的修复指令、--json 输出结构化结果、--repo / --token / --wait-seconds / --poll-ms / --no-push；未指定 PR 时按当前分支查找打开的 PR' },
      { tag: '视觉回归', text: '新增 visual_check / visual_approve 工具与 apicode visual <test|approve|list>：无头浏览器截图与 .apicode/visual/ 基线逐像素对比，输出差异像素比例、差异区域 bbox 与高亮 diff 图；首次运行自动创建基线，--update 更新，approve 批准最近截图' },
      { tag: '视觉回归', text: '内置纯 JS PNG 解码/编码（zlib，无额外依赖），支持阈值（--threshold 比例 / --pixel-threshold 单像素色差）与整页截图（--full-page），结果保存基线、最新截图与差异图便于排查' }
    ]
  },
  {
    version: '1.20.0',
    title: 'Hub 支持鼠标点击与底部按钮 · 发布面板可选择要发布的文件',
    items: [
      { tag: '鼠标', text: 'Hub 全屏界面开启 SGR 鼠标上报：单击条目选中、双击打开操作菜单、点击菜单项直接执行、滚轮滚动列表；底部新增可点击按钮栏（搜索 / 分类 / 刷新 / 安装 / 发布 / 退出）' },
      { tag: '发布', text: '按 p 或点击「发布」进入发布面板：自动扫描本地可发布的插件 / 技能目录（当前目录、子目录、marketplace/ 与 examples/），点击目录切换，点击文件（或空格）勾选要上传的文件，支持全选 / 全不选 / 反选' },
      { tag: '发布', text: '点击「发布所选」或 Enter 提交 PR；hubPublish 只上传勾选的文件并校验必需文件（插件需 apicode-plugin.json 与入口文件，技能需 SKILL.md），成功后自动刷新市场索引' },
      { tag: '兼容', text: '退出全屏时恢复 REPL 的鼠标上报；键盘操作仍全部可用（←→ 切换目录、空格勾选、a 全选、n 全不选、i 反选）' },
      { tag: '创建插件', text: '新增 apicode create [名称] [描述] 与对话里的 /create（别名 /creat）：生成插件 / 技能骨架（工具+命令 / 仅命令 / Hook 模板），/create 创建后直接把需求交给 apicode 在聊天区编写' },
      { tag: '创建插件', text: 'Hub 新增「创建」按钮（n）：输入名称与描述、点击选择插件/技能与模板，点击「创建」后回到聊天区继续制作' },
      { tag: '发布/自用', text: '/publish [目录] 选择发布到插件市场或安装给自己使用（当前项目 / 全局）；apicode create 支持 --publish / --local / --global，创建的插件可随时发布或自用' }
    ]
  },
  {
    version: '1.19.0',
    title: '插件市场 Hub 全屏新界面 · 贡献者 / 提交时间 / 简要内容',
    items: [
      { tag: '界面', text: '/hub 与 apicode -hub 进入独立全屏界面（备用屏，不再挤在聊天区或底部面板），深色背景 + 动态点阵 + HUB 大字动画标题 + 橙色强调线，风格参考 lusion.co' },
      { tag: '信息', text: '每个条目展示贡献者、提交时间（相对时间 + 精确时间）与简要内容；详情实时读取 GitHub 最新提交（作者 / 时间 / 提交说明），失败时回退到索引里的 updatedAt' },
      { tag: '交互', text: '↑↓ / j k 选择 · Enter 操作菜单（安装到当前项目 / 全局 / 卸载 / 完整详情）· s 搜索 · t 分类过滤 · r 刷新 · i 安装 · u 卸载 · d 详情 · q 退出；宽屏两栏同时显示列表与详情' },
      { tag: '兼容', text: 'REPL 内进入全屏时自动挂起并恢复底部 UI（suspend / resume）；终端过小、无颜色或非 TTY 时自动退回原交互方式；apicode hub --plain 强制纯文本' }
    ]
  },
  {
    version: '1.18.0',
    title: '输出不再半途而废：自动续写不限次数 · max_tokens 更高 / 可设为不限',
    items: [
      { tag: '输出', text: '被 max_tokens 截断后的自动续写默认不限次数（config.maxAutoContinue / APICODE_MAX_AUTO_CONTINUE 可设有限值），并且不占用 maxSteps 工具步数，直到模型完整输出、任务完成才停' },
      { tag: '输出', text: '单次输出上限更高：DeepSeek 细分（reasoner/r1 与 chat/v3/flash 最高 65536），Qwen / GLM / Kimi 等提升到 32768；显式 maxOutputTokens 不再被模型表截断' },
      { tag: '输出', text: '可设为不限：config.maxOutputTokens = "max" / -1 / Infinity，或环境变量 APICODE_MAX_OUTPUT_TOKENS=max，或 apicode -p --max-tokens max，用尽上下文窗口余量' },
      { tag: '兼容', text: '服务商若拒绝过大的 max_tokens（400），自动逐步调低（先降到模型表上限，再减半）并重试同一轮，无需手动改配置' },
      { tag: '续写', text: '工具调用参数被截断丢弃时，续写提示改为要求模型重新发起该调用或拆分成多次较小的调用（如分段写入文件）' },
      { tag: '修复', text: '上下文压缩请求的 max_tokens 由写死的 4096 改为按模型窗口自适应，避免长对话摘要被截断' }
    ]
  },
  {
    version: '1.17.0',
    title: 'AST 语义代码理解 · Windows 文件系统级隔离 · GitHub 插件市场 Hub',
    items: [
      { tag: '代码理解', text: 'AST 语义索引（TypeScript 编译器解析 JS/JSX/TS/TSX）：find_definition 跳转定义 · find_references 查找引用（区分调用/成员/读/写/new/类型/组件）· file_outline 文件大纲 · call_graph 调用图（入向/出向/双向）' },
      { tag: '代码理解', text: 'repo_map 的 JS/TS 符号改用 AST 提取；其他语言保留结构化正则；索引按 mtime 增量缓存到 ~/.api-usage-tracker/cache/code-index' },
      { tag: '安全', text: 'Windows AppContainer 沙箱（win-appcontainer）：文件系统级隔离——子进程只能读写项目根与专用临时目录，默认无网络（config.sandboxNetwork 可放开），并叠加 Job Object 进程/内存限制' },
      { tag: '插件市场', text: '仓库内置 marketplace/ 目录（index.json + plugins/ + skills/）：社区开发者提交插件只落在 marketplace/，不碰 agent 本体；CI 自动校验并检查 PR 只改 marketplace/' },
      { tag: '插件市场', text: 'apicode -hub / apicode hub 交互式 Hub：浏览 / 搜索 / 下载 / 安装 / 卸载 / 发布；/hub 在 REPL 里用底部选择面板浏览安装' },
      { tag: '插件管理', text: '/plugin 选择启用哪些插件（持久化到 plugins-state.json，热重载工具与 hooks）· 插件导出的 commands 接入斜杠命令 · apicode hub publish / plugin publish 通过 GitHub API 自动开 PR 上架' }
    ]
  },
  {
    version: '1.16.0',
    title: '补齐全部差距：路由 · 索引 · 沙箱 · 浏览器 · 语音 · 市场 · 基准',
    items: [
      { tag: '模型', text: '自动模型路由（routing：简单 / 默认 / 复杂 / 正则规则四档）· OpenAI prompt_cache_key 与 DeepSeek 等前缀缓存优化' },
      { tag: '代码理解', text: 'repo_map 仓库地图（符号 + 依赖边 + 缓存）· search_code 语义检索 · LSP 自动探测与自动安装（apicode lsp-install）' },
      { tag: '安全', text: 'Windows 系统级沙箱（PowerShell Job Object：进程数 / 内存上限 + 进程树终止）' },
      { tag: '浏览器', text: '多标签页 · 网络请求监控与拦截（block / mock）· 按文本点击 · 页面滚动' },
      { tag: '多模态', text: '终端内联图片（iTerm2 / Kitty / Sixel）· transcribe_audio 音频转写 · notebook_execute 执行 Notebook' },
      { tag: '扩展', text: '技能 / 插件市场（apicode skill / plugin install，支持本地目录 / git / npm）· 新 hooks 事件（SessionStart / SessionEnd / PreCompact / SubagentStop / Notification）' },
      { tag: '记忆与持久化', text: '记忆 TF-IDF 语义检索 + 自动记忆 · 后台子 Agent 任务跨重启持久化' },
      { tag: '质量', text: 'apicode bench 离线自检 / 在线评测 · CI 增加 bench 步骤' }
    ]
  },
  {
    version: '1.15.0',
    title: '更新内容开屏页 · 启动修复',
    items: [
      { tag: '开屏', text: '每次版本更新后在开屏动画之后播放 lusion 风格更新内容页，任意键跳过，每个版本只展示一次' },
      { tag: '命令', text: '新增 /whats-new 随时查看当前版本与历史更新内容' },
      { tag: '修复', text: '修复 vim 指示器导致输入行渲染时 inp 未初始化的启动报错' },
      { tag: '工程', text: 'CI 矩阵调整为 Node 22 / 24（Windows 仅 Node 24），stream-json 文档补齐' }
    ]
  },
  {
    version: '1.14.0',
    title: '浏览器 · 桌面 · 视频 · 符号索引 · TUI 增强',
    items: [
      { tag: '浏览器', text: 'browser_open / snapshot / click / type / screenshot / eval，CDP 驱动本机 Chrome / Edge' },
      { tag: '桌面', text: 'computer_screenshot / click / type / key，跨平台 Computer Use' },
      { tag: '多模态', text: 'video_frames 调用 ffmpeg 抽帧；search_symbols 多语言符号索引' },
      { tag: 'TUI', text: '@ 文件补全 · 常驻任务清单面板 · vim 模式（/vim）· Ctrl+J 多行输入' },
      { tag: '协议', text: '推理续传（reasoning_content / thinking 块）· GitHub Action PR 评审' }
    ]
  },
  {
    version: '1.13.0',
    title: '安全隔离 · 会话恢复 · 子 Agent · 可观测性',
    items: [
      { tag: '安全', text: 'bubblewrap / seatbelt 沙箱 · API Key 加密 · 日志脱敏 · npm provenance · 权限分级' },
      { tag: '会话', text: '-p --resume / --continue · 会话导出导入 · 步骤检查点 /rollback · git worktree' },
      { tag: '子 Agent', text: '.apicode/agents/*.md 类型化定义 · 后台任务与取消 · parallel_tasks 并行编排' },
      { tag: '编辑', text: 'LSP 诊断回灌 · 确认框 diff 预览 · apply_patch · notebook_edit' },
      { tag: '协议与成本', text: 'OpenAI Responses API · 429/5xx 退避 · --max-cost 预算 · OTLP 导出 · /cost' }
    ]
  },
  {
    version: '1.12.0',
    title: '27 项体验升级',
    items: [
      { tag: '界面改版', text: 'lusion 风格开屏动画与对话衔接 · 固定底部输入框的全屏 TUI' },
      { tag: '交互', text: '工具调用折叠 · 思考链展开 · 剪贴板图片 · 拖拽文件 · 并行工具调用' },
      { tag: '能力', text: 'MCP 外部工具 · Skills 技能 · 长期记忆 · /fork /retry /edit · 提示缓存' }
    ]
  },
  {
    version: '改版',
    title: '界面与体验重做',
    items: [
      { tag: '开屏', text: '大字彩色流水灯字标 + 备用屏无闪烁衔接' },
      { tag: '对话区', text: '固定底部输入区 · 可点击状态栏 chips · 候选面板平滑高亮' },
      { tag: '细节', text: 'token 统计改为灰色字体 · 修复鼠标移动时的区域闪烁' }
    ]
  }
];

function stateFile() {
  return require('./paths').dataPath('whats-new-state.json');
}

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf-8')) || {}; } catch (e) { return {}; }
}

function markShown(version) {
  try {
    const dir = path.dirname(stateFile());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ lastVersion: String(version || ''), shownAt: Date.now() }, null, 2));
  } catch (e) { /* 写状态失败不影响启动 */ }
}

/** 是否应该显示更新内容：版本与上次展示的不同（首次安装也展示一次） */
function shouldShow(version, opts = {}) {
  if (!version || !entryFor(version)) return false;
  if (process.env.APICODE_NO_WHATS_NEW === '1' || process.env.APICODE_NO_ANIM === '1' || process.env.APICODE_NO_SPLASH === '1') return false;
  const argv = process.argv.slice(2);
  if (argv.includes('--no-whats-new') || argv.includes('--no-anim') || argv.includes('--no-animation') || argv.includes('--no-splash')) return false;
  if (opts.force) return true;
  const st = opts.state || readState();
  return String(st.lastVersion || '') !== String(version);
}

/** 缺少对应版本时不能借用别的版本，尤其不能把旧版说明记为本版已读。 */
function entryFor(version) {
  return CHANGELOG.find(e => e.version === String(version || ''));
}

function screenEntries(version) {
  const current = entryFor(version);
  if (!current) return [];
  if (!current.recap) return [current];
  const items = current.recap.map(entryFor).filter(Boolean).map(e => ({tag: e.version, text: e.title}));
  return [current, { title: '近期变化', items }];
}

/** 默认列出本版及之前四版，指定版本时只显示对应内容。 */
function formatPlain(version, requested = '') {
  const target = String(requested).trim().replace(/^v(?=\d)/i, '');
  const current = entryFor(target || version);
  if (!current) return '未找到该版本的更新说明。运行 apicode whats-new 查看最近更新。';
  const start = CHANGELOG.indexOf(current);
  const list = target ? [current] : CHANGELOG.slice(start, start + 5);
  const lines = ['apicode v' + current.version + ' · 更新内容', ''];
  for (const e of list) {
    lines.push('v' + e.version + ' — ' + e.title);
    for (const it of e.items) lines.push('  [' + it.tag + '] ' + it.text);
    lines.push('');
  }
  return lines.join('\n');
}

// 小窗口或无颜色终端无法播放动画。简短提示单独记一次，保留在大窗口看完整开屏的机会。
function notifyIfNeeded(version, ui) {
  const state = readState();
  if (state.noticeVersion === version || !shouldShow(version, {state})) return;
  ui.showInfo('v' + version + ' · ' + entryFor(version).title + ' · 输入 /whats-new 查看详情');
  try {
    fs.mkdirSync(path.dirname(stateFile()), {recursive:true});
    fs.writeFileSync(stateFile(), JSON.stringify({...state, noticeVersion:version}, null, 2));
  } catch (e) { /* 状态目录不可写不影响使用 */ }
}

function resolveDuration(opts = {}) {
  const ok = (n) => Number.isFinite(n) && n >= 0.5 && n <= 30;
  if (ok(Number(opts.duration))) return Number(opts.duration);
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--whats-new-duration' && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      if (ok(n)) return n;
    } else if (argv[i].startsWith('--whats-new-duration=')) {
      const n = Number(argv[i].split('=')[1]);
      if (ok(n)) return n;
    }
  }
  const env = Number(process.env.APICODE_WHATS_NEW_DURATION);
  if (ok(env)) return env;
  return DUR_DEFAULT;
}

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const easeOutCubic = (x) => 1 - Math.pow(1 - clamp01(x), 3);
const easeOutExpo = (x) => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp01(x)));
const easeInOutCubic = (x) => {
  x = clamp01(x);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};

function paintRow(segs, W, bg) {
  if (ansi.colorLevel() <= 0) {
    let s = '';
    for (const x of segs) if (x && x.t) s += x.t;
    s = ansi.clipPlain(s, W).text;
    return s + ' '.repeat(Math.max(0, W - ansi.visWidth(s)));
  }
  let out = ansi.bgSeq(bg);
  let used = 0;
  for (const x of segs) {
    if (!x || !x.t) continue;
    const remain = W - used;
    if (remain <= 0) break;
    const t = ansi.visWidth(x.t) > remain ? ansi.clipAnsi(x.t, remain) : x.t;
    if (x.fg) {
      out += ansi.RESET + ansi.bgSeq(x.bg || bg) + ansi.fgSeq(x.fg) + (x.bold ? '\x1b[1m' : '') + t;
    } else {
      out += t;
    }
    used += ansi.visWidth(t);
  }
  if (used < W) out += ' '.repeat(W - used);
  out += ansi.RESET;
  return out;
}

function padSegs(segs, W) {
  const w = segs.reduce((total, part) => total + ansi.visWidth(part.t || ''), 0);
  const left = Math.max(0, Math.floor((W - w) / 2));
  const right = Math.max(0, W - w - left);
  return (left ? [{ t: ' '.repeat(left) }] : []).concat(segs, right ? [{ t: ' '.repeat(right) }] : []);
}

/** 把更新条目排版成逻辑行（不含动画），返回 [{segs:[...], kind}] */
function layoutLines(entries, W) {
  const maxW = Math.max(20, Math.min(96, W - 6));
  const lines = [];
  for (const e of entries) {
    const heading = e.version ? 'v' + e.version : e.title;
    const segs = [{ t: heading, fg: ACCENT, bold: true }];
    if (e.version) segs.push({ t: '  ' + e.title, fg: TEXT, bold: true });
    lines.push({kind: 'head', segs});
    let ci = 0;
    const widestTag = Math.max(...e.items.map(it => ansi.visWidth(it.tag)));
    for (const it of e.items) {
      const col = TAG_COLORS[ci++ % TAG_COLORS.length];
      const tag = ' ' + it.tag + ' '.repeat(1 + widestTag - ansi.visWidth(it.tag));
      const tagW = ansi.visWidth(tag);
      const prefixW = 2 + tagW + 2;
      const text = String(it.text || '');
      const room = Math.max(10, maxW - prefixW);
      // 按显示宽度折行
      const parts = [];
      let cur = '';
      let cw = 0;
      for (const ch of text) {
        const w = ansi.visWidth(ch);
        if (cw + w > room && cur) { parts.push(cur); cur = ''; cw = 0; }
        cur += ch; cw += w;
      }
      if (cur) parts.push(cur);
      for (let k = 0; k < parts.length; k++) {
        const segs = [];
        if (k === 0) segs.push({ t: '  ' }, { t: tag, fg: BG, bg: col, bold: true }, { t: '  ' });
        else segs.push({ t: ' '.repeat(prefixW) });
        segs.push({ t: parts[k], fg: TEXT });
        lines.push({ kind: 'item', color: col, segs });
      }
    }
    lines.push({ kind: 'gap', segs: [] });
  }
  return lines;
}

/**
 * 更新内容页纯函数：返回 H 行、每行恰好 W 列的 ANSI 字符串数组。
 * @param {number} t 秒
 * @param {number} W 列
 * @param {number} H 行
 * @param {{duration?:number, version?:string, entries?:Array}} [o]
 */
function renderWhatsNew(t, W, H, o = {}) {
  W = Math.max(1, W | 0);
  H = Math.max(1, H | 0);
  // 短时长也应能读到条目，避免进场动画长于整页停留时间。
  const duration = resolveDuration(o);
  const dur = Math.max(3, duration);
  const time = clamp01((Number(t) || 0) / duration) * dur;
  const bg = o.bg || BG;
  const rows = new Array(H).fill(null).map(() => paintRow([{ t: ' '.repeat(W) }], W, bg));
  const fadeOut = 1 - easeInOutCubic(clamp01((time - (dur - 0.5)) / 0.5));
  const fadeIn = easeOutCubic(clamp01(time / 0.4));
  const alpha = fadeIn * fadeOut;
  if (alpha <= 0.01) return rows;

  // 背景：缓慢漂移的细网格光点（lusion 式微动背景）
  if (ansi.colorLevel() > 0 && W >= 60 && H >= 16) {
    const dot = '·';
    for (let gy = 2; gy < H - 1; gy += 3) {
      let line = '';
      const shift = Math.floor(time * 3) % 6;
      for (let gx = 0; gx < W; gx++) {
        const cx = gx + shift;
        const lit = ((cx * 7 + gy * 13) % 41 === 0) || ((cx * 3 + gy * 5) % 67 === 0);
        line += lit ? dot : ' ';
      }
      const c = ansi.mixHex(bg, '#2a3040', 0.55 * alpha);
      rows[gy] = paintRow([{ t: line, fg: c }], W, bg);
    }
  }

  const title = 'APICODE';
  const version = o.version ? String(o.version) : '';
  const big = wordmark.bigFits(W, title) && H >= 16;
  const riseF = (1 - easeOutExpo(clamp01(time / 0.55))) * 3;
  const headerTop = Math.max(1, Math.round(Math.min(4, H * 0.06) + riseF));
  let y = headerTop;
  if (big) {
    const half = wordmark.bigHalfSegRows(title, {
      top: Math.round(headerTop * 2) / 2, t: time, animate: true, fade: alpha, bg, accent: ACCENT
    });
    for (let r = 0; r < half.rows.length; r++) {
      const yy = half.start + r;
      if (yy < 0 || yy >= H) continue;
      rows[yy] = paintRow(padSegs(half.rows[r], W), W, bg);
    }
    y = headerTop + wordmark.BIG_H + 1;
  } else {
    const segs = wordmark.flowSegs(title, { t: time, animate: true, fade: alpha, bg, bold: true, span: 12, speed: 0.8 });
    if (y >= 0 && y < H) rows[y] = paintRow(padSegs(segs, W), W, bg);
    y += 2;
  }

  // 强调线：从中心向两侧展开
  const lineP = easeOutExpo(clamp01((time - 0.2) / 0.55));
  const lineW = Math.round(lineP * Math.min(54, Math.max(8, W - 12)));
  if (lineW > 0 && y < H && fadeOut > 0.02) {
    rows[y] = paintRow(padSegs([{ t: '─'.repeat(lineW), fg: ansi.mixHex(bg, ACCENT, 0.85 * fadeOut) }], W), W, bg);
  }
  y += 1;

  // 版本徽标
  const verA = easeOutCubic(clamp01((time - 0.35) / 0.4)) * fadeOut;
  if (verA > 0.02 && y < H) {
    const vText = ' v' + version + ' ';
    const segs = [{ t: vText, fg: BG, bg: ansi.mixHex(bg, ACCENT, verA), bold: true }];
    segs.push({ t: "   WHAT'S NEW · 更新内容", fg: ansi.mixHex(bg, DIM, verA) });
    if (o.subtitle) segs.push({ t: '   ' + o.subtitle, fg: ansi.mixHex(bg, FAINT, verA) });
    rows[y] = paintRow(padSegs(segs, W), W, bg);
  }
  y += 2;

  // 条目区域：逐行从右侧缓入 + 颜色渐显
  const entries = Array.isArray(o.entries) && o.entries.length ? o.entries : screenEntries(version);
  const lines = layoutLines(entries, W);
  const avail = H - y - 2;
  const shown = lines.slice(0, Math.max(0, avail));
  const startAt = 0.6;
  const stagger = Math.min(0.085, Math.max(0.03, (dur - 2.2) / Math.max(1, shown.length)));
  const leftPad = Math.max(2, Math.floor((W - Math.min(96, W - 6)) / 2));
  for (let i = 0; i < shown.length; i++) {
    const ln = shown[i];
    const yy = y + i;
    if (yy < 0 || yy >= H) continue;
    if (ln.kind === 'gap') continue;
    const p = easeOutCubic(clamp01((time - (startAt + i * stagger)) / 0.45));
    if (p <= 0.01) continue;
    const slide = Math.round((1 - p) * 10);
    const segs = [{ t: ' '.repeat(leftPad + slide) }];
    for (const s of ln.segs) {
      if (!s.t) continue;
      if (s.bg) segs.push({ t: s.t, fg: ansi.mixHex(bg, s.fg || BG, p * fadeOut), bg: ansi.mixHex(bg, s.bg, p * fadeOut), bold: !!s.bold });
      else segs.push({ t: s.t, fg: s.fg ? ansi.mixHex(bg, s.fg, p * fadeOut) : undefined, bold: !!s.bold });
    }
    rows[yy] = paintRow(segs, W, bg);
  }

  // 底部：进度条 + 提示
  const hintY = H - 2;
  if (hintY >= 0 && hintY < H) {
    const hint = '  任意键跳过 · /whats-new 随时回看';
    const barW = Math.min(40, Math.max(10, W - ansi.visWidth(hint) - 4));
    const filled = Math.round(clamp01(time / dur) * barW);
    const bar = '━'.repeat(filled) + '─'.repeat(Math.max(0, barW - filled));
    const segs = [
      { t: bar, fg: ansi.mixHex(bg, ACCENT, 0.9 * fadeOut) },
      { t: hint, fg: ansi.mixHex(bg, DIM, fadeOut) }
    ];
    rows[hintY] = paintRow(padSegs(segs, W), W, bg);
  }
  return rows;
}

/**
 * 播放更新内容页（备用屏）。不满足条件时 resolve(false)。
 * @param {{version?:string, out?:object, inp?:object, duration?:number, fps?:number, entries?:Array}} [opts]
 * @returns {Promise<boolean>}
 */
function playWhatsNew(opts = {}) {
  const out = opts.out || process.stdout;
  const inp = opts.inp || process.stdin;
  const dur = resolveDuration(opts);
  const cols = Number(out.columns) || 0;
  const rowsN = Number(out.rows) || 0;
  if (!out.isTTY || ansi.colorLevel() <= 0 || cols < MIN_W || rowsN < MIN_H) return Promise.resolve(false);
  return new Promise((resolve) => {
    let W = cols, H = rowsN;
    let done = false, timer = null, skip = false, lastRows = null;
    const startedAt = Date.now();
    const write = (s) => {
      if (out.destroyed || out.writableEnded) return false;
      try { out.write(s); return true; } catch (e) { return false; }
    };
    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      try { inp.removeListener('data', onKey); } catch (e) { /* ignore */ }
      try { if (inp.isTTY && typeof inp.setRawMode === 'function') inp.setRawMode(false); } catch (e) { /* ignore */ }
      try { inp.pause && inp.pause(); } catch (e) { /* ignore */ }
      process.removeListener('exit', cleanup);
      write('\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l');
    };
    const finish = (played = true) => { cleanup(); resolve(played); };
    const onKey = (buf) => {
      const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
      if (s.includes('\x03')) { cleanup(); process.exit(130); }
      skip = true;
    };
    const frame = () => {
      if (done) return;
      if (out.columns !== W || out.rows !== H) { W = out.columns; H = out.rows; lastRows = null; }
      if (!(W >= MIN_W && H >= MIN_H)) return finish(false);
      const elapsed = (Date.now() - startedAt) / 1000;
      if (skip || elapsed >= dur) return finish();
      let rows;
      try { rows = renderWhatsNew(elapsed, W, H, { duration: dur, version: opts.version, entries: opts.entries, subtitle: opts.subtitle }); }
      catch (e) { return finish(false); }
      if (rows.length !== H) return finish(false);
      let buf = '';
      if (!lastRows || lastRows.length !== H) buf += '\x1b[0m\x1b[2J';
      for (let r = 0; r < H; r++) {
        if (lastRows && lastRows[r] === rows[r]) continue;
        const needErase = ansi.visWidth(rows[r]) < W ? '\x1b[2K' : '';
        buf += `\x1b[${r + 1};1H${needErase}${rows[r]}`;
      }
      if (buf && !write(ansi.SYNC_ON + buf + ansi.SYNC_OFF)) return finish(false);
      lastRows = rows;
    };
    if (!write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[0m\x1b[2J')) return resolve(false);
    process.on('exit', cleanup);
    try {
      if (inp.isTTY && typeof inp.setRawMode === 'function') inp.setRawMode(true);
      if (typeof inp.resume === 'function') inp.resume();
      inp.on('data', onKey);
    } catch (e) { /* ignore */ }
    timer = setInterval(frame, Math.round(1000 / (opts.fps || FPS)));
    frame();
  });
}

/**
 * 启动钩子：版本有变化时播放更新内容页，并记录已展示版本。
 * 非 TTY / 终端过小 / 显式关闭 → 不播放、不记录。
 * @returns {Promise<boolean>}
 */
async function maybePlay(opts = {}) {
  const version = opts.version || '';
  if (!shouldShow(version, opts)) return false;
  const out = opts.out || process.stdout;
  const inp = opts.inp || process.stdin;
  const cols = Number(out.columns) || 0;
  const rowsN = Number(out.rows) || 0;
  if (!out.isTTY || ansi.colorLevel() <= 0 || cols < MIN_W || rowsN < MIN_H) return false;
  let played = false;
  try { played = await playWhatsNew({ version, out, inp, duration: opts.duration }); } catch (e) { played = false; }
  if (played) markShown(version);
  return played;
}

module.exports = {
  BG, ACCENT, CHANGELOG, MIN_W, MIN_H,
  stateFile, readState, markShown, shouldShow, entryFor, formatPlain, notifyIfNeeded,
  resolveDuration, renderWhatsNew, playWhatsNew, maybePlay
};

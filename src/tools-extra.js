/**
 * 扩展工具集（从 agent-tools.js 拆出，保持主文件聚焦核心文件工具）：
 *   - web_search / web_fetch        联网搜索与网页抓取
 *   - git_status / git_diff / git_log / git_blame / git_commit   Git 操作
 *   - task                           子 Agent（独立上下文，可并行）
 *   - todo_write                     任务清单
 *   - remember / memory_search       跨会话长期记忆
 *   - ast_edit                       AST 级结构化修改（JS/JSX）
 */

const fs = require('fs');
const path = require('path');
const { webSearch, webFetch, formatSearchResult, formatFetchResult } = require('./web-tools');
const git = require('./git-tools');
const { appendMemory, searchMemories } = require('./memory');
const astEdit = require('./ast-edit');
const { ensureBackup } = require('./backups');
const { applyUnifiedDiff, unifiedDiff } = require('./diff');
const { collectDiagnostics } = require('./lsp-client');
const video = require('./video');
const symbolIndex = require('./symbol-index');
const codeIndex = require('./code-index');
const browser = require('./browser');
const computer = require('./computer');
const repoMap = require('./repo-map');
const vectorIndex = require('./vector-index');
const notebook = require('./notebook');
const voice = require('./voice');
const orchestrator = require('./orchestrator');
const visual = require('./visual-regression');
const { createWorktree } = require('./checkpoints');

const EXTRA_SCHEMAS = [
  {
    name: 'web_search',
    description: '搜索网页，返回标题、链接与摘要。用于查询最新文档、报错信息、API 用法等实时信息。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        limit: { type: 'integer', description: '返回结果数量（默认 8，最多 20）' }
      },
      required: ['query']
    }
  },
  {
    name: 'web_fetch',
    description: '抓取一个网页（http/https）并返回标题与纯文本正文（HTML 自动转纯文本，最多约 30000 字符）。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '网页地址' },
        max_chars: { type: 'integer', description: '正文最大字符数（可选）' }
      },
      required: ['url']
    }
  },
  {
    name: 'git_status',
    description: '查看当前 Git 仓库状态（分支与已修改/未跟踪文件）。',
    parameters: { type: 'object', properties: { cwd: { type: 'string', description: '仓库目录（默认项目根目录）' } }, required: [] }
  },
  {
    name: 'git_diff',
    description: '查看 Git 差异（默认工作区未暂存改动；staged=true 看已暂存；ref 可指定提交/分支；path 限定文件）。',
    parameters: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: '是否查看已暂存（--cached）的差异' },
        ref: { type: 'string', description: '对比的提交 / 分支（可选）' },
        path: { type: 'string', description: '限定文件或目录（可选）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: []
    }
  },
  {
    name: 'git_log',
    description: '查看 Git 提交历史（短哈希、日期、作者、标题）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多条数（默认 15）' },
        ref: { type: 'string', description: '分支 / 提交（可选）' },
        path: { type: 'string', description: '限定文件或目录（可选）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: []
    }
  },
  {
    name: 'git_blame',
    description: '查看文件每一行的最后修改提交与作者（可指定起止行）。',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '文件路径' },
        start_line: { type: 'integer', description: '起始行（1 起，可选）' },
        end_line: { type: 'integer', description: '结束行（可选）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: ['file']
    }
  },
  {
    name: 'git_commit',
    description: '暂存全部改动（git add -A）并提交。危险操作，执行前需用户确认。',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '提交信息' },
        add_all: { type: 'boolean', description: '是否先 git add -A（默认 true）' },
        cwd: { type: 'string', description: '仓库目录（可选）' }
      },
      required: ['message']
    }
  },
  {
    name: 'task',
    description: '启动一个子 Agent 处理独立的子任务：拥有全新的上下文（看不到当前对话），只能看到你给的 prompt，完成后只返回最终结论。适合大范围调研、并行探索多个模块、互不依赖的子任务。description 是一句话概括（用于界面显示），prompt 要写清目标、范围、已知信息与期望输出。',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '子任务的一句话描述' },
        prompt: { type: 'string', description: '交给子 Agent 的完整任务说明' },
        subagent_type: { type: 'string', description: '类型化子 Agent 名称（对应 .apicode/agents/<name>.md，可选）' },
        background: { type: 'boolean', description: '是否后台运行（默认 false，同步等待结果）' },
        cwd: { type: 'string', description: '子 Agent 的工作目录（可选，如独立 worktree 路径）' },
        timeout_sec: { type: 'number', description: '超时秒数（可选，超时自动中止该子 Agent）' },
        priority: { type: 'number', description: '调度优先级（可选，数值越大越先执行；受全局并发上限约束）' }
      },
      required: ['description', 'prompt']
    }
  },
  {
    name: 'parallel_tasks',
    description: '并行启动多个子 Agent 处理互不依赖的子任务（受调度器并发上限约束，超出自动排队），全部完成后汇总各自结论；支持单任务重试与超时。适合「计划 → 并行扇出 → 汇总」的编排场景。',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: '子任务列表',
          items: {
            type: 'object',
            properties: {
              description: { type: 'string', description: '子任务的一句话描述' },
              prompt: { type: 'string', description: '交给子 Agent 的完整任务说明' },
              subagent_type: { type: 'string', description: '类型化子 Agent 名称（可选）' },
              retries: { type: 'number', description: '失败后重试次数（可选，默认 0）' },
              timeout_sec: { type: 'number', description: '超时秒数（可选）' }
            },
            required: ['description', 'prompt']
          }
        }
      },
      required: ['tasks']
    }
  },
  {
    name: 'task_status',
    description: '查询后台子 Agent（task 工具 background=true 启动）的运行状态与结果；不传 id 时列出全部。',
    parameters: { type: 'object', properties: { id: { type: 'string', description: '后台任务 id（可选）' } }, required: [] }
  },
  {
    name: 'task_cancel',
    description: '取消一个正在运行的后台子 Agent。',
    parameters: { type: 'object', properties: { id: { type: 'string', description: '后台任务 id' } }, required: ['id'] }
  },
  {
    name: 'code_review',
    description: '对当前改动做只读代码评审：收集 git diff 与改动文件，先做静态扫描（冲突标记、调试输出），再启动只读子 Agent 检查正确性、边界条件、错误处理、安全隐患与可维护性。大改动或涉及公共模块时在汇报前调用；不会修改任何文件。',
    parameters: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: '要评审的文件列表（可选，默认取 git 改动文件）' },
        focus: { type: 'string', description: '额外关注点（可选，如「并发安全」「性能」）' },
        base: { type: 'string', description: '对比的 git 提交 / 分支（可选）' },
        timeout_sec: { type: 'number', description: '评审子 Agent 超时秒数（可选）' }
      },
      required: []
    }
  },
  {
    name: 'apply_patch',
    description: '把标准 unified diff 补丁（--- / +++ / @@ 格式）应用到指定文件。适合多处小改动一次落盘。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
        patch: { type: 'string', description: 'unified diff 文本（可包含 @@ 块，不含文件名时使用 path）' }
      },
      required: ['path', 'patch']
    }
  },
  {
    name: 'notebook_edit',
    description: '编辑 Jupyter Notebook（.ipynb）的单元格：mode=replace 替换源码、insert_after 在指定单元格后插入、append 追加到末尾、delete 删除。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '.ipynb 文件路径' },
        cell: { type: 'integer', description: '单元格下标（从 0 开始；append 可省略）' },
        mode: { type: 'string', enum: ['replace', 'insert_after', 'append', 'delete'], description: '操作类型（默认 replace）' },
        source: { type: 'string', description: '新源码（replace / insert_after / append 必填）' },
        cell_type: { type: 'string', enum: ['code', 'markdown', 'raw'], description: '新单元格类型（默认 code）' }
      },
      required: ['path']
    }
  },
  {
    name: 'diagnostics',
    description: '对指定文件运行 LSP 诊断（语法/类型错误），返回错误与警告列表。需要 config.json 配置 lsp.servers。',
    parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径' } }, required: ['path'] }
  },
  {
    name: 'video_frames',
    description: '用本机 ffmpeg 从视频文件（mp4/mov/webm/mkv/avi）按时间均匀抽取多帧图片（默认 6 帧），返回帧路径列表；随后用 read_image 逐帧查看。视频无法直接输入给模型时用这个工具。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '视频文件路径' },
        count: { type: 'integer', description: '抽帧数量（1-24，默认 6）' },
        timestamps: { type: 'array', items: { type: 'number' }, description: '指定时间点（秒）列表（可选，提供时忽略 count）' },
        format: { type: 'string', enum: ['jpg', 'png'], description: '输出格式（默认 jpg）' }
      },
      required: ['path']
    }
  },
  {
    name: 'search_symbols',
    description: '在项目源码中按名称搜索符号（函数 / 类 / 方法 / 接口 / 变量），返回 文件:行号 与声明摘要。比全文 grep 更快定位定义，支持 JS/TS/Python/Go/Rust/Java/C#/Ruby/PHP/C/C++/Swift。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '符号名关键字（不区分大小写，支持部分匹配）' },
        kind: { type: 'string', enum: ['function', 'class', 'method', 'variable', 'type'], description: '符号种类过滤（可选）' },
        path: { type: 'string', description: '限定搜索的子目录或文件（可选）' },
        lang: { type: 'string', description: '限定语言：js / ts / py / go / rs / java / csharp / ruby / php / c / cpp / swift（可选）' },
        exact: { type: 'boolean', description: '只返回名称完全匹配的符号（可选）' },
        limit: { type: 'integer', description: '最多返回条数（默认 50）' }
      },
      required: ['query']
    }
  },
  {
    name: 'repo_map',
    description: '生成仓库结构地图：按重要性列出源码文件及其主要符号、被引用次数与规模（带缓存，二次构建只扫变更文件）。适合在大型仓库里先了解全局结构。',
    parameters: {
      type: 'object',
      properties: {
        focus: { type: 'string', description: '关注的关键字（空格分隔，匹配文件名或符号名，相关文件排前）' },
        max_chars: { type: 'integer', description: '输出最大字符数（默认 6000）' },
        refresh: { type: 'boolean', description: '忽略缓存重新扫描（默认 false）' }
      },
      required: []
    }
  },
  {
    name: 'search_code',
    description: '代码语义检索：配置了 embedding 时使用真正的语义向量索引（按函数/类分块 + 余弦相似度 + import 关联的跨文件相关文件），未配置时自动回退 TF-IDF 词袋检索。适合找「某个功能在哪里实现」「哪些文件需要一起改」。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要查找的功能/概念/关键字（自然语言即可）' },
        limit: { type: 'integer', description: '最多返回文件数（默认 8，最多 30）' },
        mode: { type: 'string', enum: ['auto', 'vector', 'keyword'], description: 'auto（默认）：有向量索引用向量，否则/TF-IDF 补充；vector：只用语义向量；keyword：只用 TF-IDF 关键字' },
        refresh: { type: 'boolean', description: '忽略已有向量缓存，重新建立/更新索引（默认 false，自动增量更新）' }
      },
      required: ['query']
    }
  },
  {
    name: 'vector_index',
    description: '管理仓库的语义向量索引：action=status 查看索引状态（模型、文件/块数量、待索引数）；action=build 建立或增量更新索引（把符号分块送去 embeddings 接口）；action=clear 清空该仓库的向量缓存。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'build', 'clear'], description: '操作类型（默认 status）' },
        max_chunks: { type: 'integer', description: '本次最多新嵌入的块数（默认 600，大仓库可分批构建）' },
        refresh: { type: 'boolean', description: 'build 时忽略已有缓存全部重建（默认 false 增量）' }
      },
      required: []
    }
  },
  {
    name: 'file_outline',
    description: 'AST 级文件大纲：列出文件的导入、导出与符号层级（类 → 方法/属性、函数、类型、常量），带行号与签名。JS/JSX/TS/TSX 用 TypeScript 编译器 AST 解析，其他语言用结构化正则。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（相对项目根或绝对路径）' },
        locals: { type: 'boolean', description: '是否包含函数内局部变量（默认 false）' }
      },
      required: ['path']
    }
  },
  {
    name: 'find_definition',
    description: '语义级「跳转到定义」：按符号名查找所有定义位置（函数 / 类 / 方法 / 接口 / 类型 / 变量），返回 文件:行号、容器、导出标记与签名。基于 AST 索引（带缓存）。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '符号名（默认精确匹配）' },
        kind: { type: 'string', enum: ['function', 'class', 'method', 'property', 'variable', 'type', 'namespace'], description: '限定符号种类（可选）' },
        exact: { type: 'boolean', description: '是否精确匹配（默认 true；false 时按子串匹配）' },
        limit: { type: 'integer', description: '最多返回条数（默认 40）' }
      },
      required: ['name']
    }
  },
  {
    name: 'find_references',
    description: '语义级「查找引用」：跨文件查找某个符号的全部引用，并区分调用 / 成员访问（obj.name）/ 读取 / 写入 / new / 类型 / JSX 组件，附带接收者与代码片段。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '符号名（精确匹配）' },
        kind: { type: 'string', enum: ['call', 'member', 'read', 'write', 'new', 'type', 'component', 'extends'], description: '只保留某种引用类型（可选）' },
        skip_members: { type: 'boolean', description: '跳过 obj.name 形式的成员引用（默认 false）' },
        limit: { type: 'integer', description: '最多返回条数（默认 80，最多 500）' }
      },
      required: ['name']
    }
  },
  {
    name: 'call_graph',
    description: 'AST 调用图：查看某个函数/方法调用了哪些函数（out）、被哪些函数调用（in）或双向（both），可指定深度（1-4）。基于 AST 调用表达式（fn()、obj.fn()、this.fn()、new Cls()、JSX 组件）。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '函数或方法名' },
        direction: { type: 'string', enum: ['out', 'in', 'both'], description: '方向：out 调用了谁（默认）/ in 被谁调用 / both' },
        depth: { type: 'integer', description: '展开深度 1-4（默认 2）' },
        limit: { type: 'integer', description: '最多边数（默认 120）' }
      },
      required: ['name']
    }
  },
  {
    name: 'notebook_execute',
    description: '执行 Jupyter Notebook（.ipynb）的全部单元格并把输出写回文件，返回各单元格的 stdout/stderr/错误摘要。需要本机已安装 jupyter（pip install nbconvert ipykernel）。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '.ipynb 文件路径' },
        timeout: { type: 'integer', description: '单个单元格执行超时秒数（默认 120）' },
        kernel: { type: 'string', description: '内核名（可选，默认 notebook 元数据中的内核）' }
      },
      required: ['path']
    }
  },
  {
    name: 'transcribe_audio',
    description: '把音频文件（mp3/wav/m4a/webm/ogg 等）转写为文本（调用 OpenAI 兼容 /audio/transcriptions，如 whisper-1）。用于语音输入或会议/访谈录音整理。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '音频文件路径' },
        language: { type: 'string', description: '语言代码（如 zh / en，可选）' },
        prompt: { type: 'string', description: '提示词，引导专有名词/术语写法（可选）' }
      },
      required: ['path']
    }
  },
  {
    name: 'browser_open',
    description: '用无头浏览器（Chrome/Edge/Chromium）打开网页并返回标题与 URL。后续可用 browser_snapshot / browser_click / browser_type / browser_screenshot 操作页面。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '网页地址（可省略 https://）' },
        wait_ms: { type: 'integer', description: '加载完成后额外等待毫秒数（默认 250）' }
      },
      required: ['url']
    }
  },
  {
    name: 'browser_snapshot',
    description: '获取当前页面快照：标题、URL、可见正文文本，以及带编号的可交互元素（链接/按钮/输入框等）。用编号调用 browser_click / browser_type。',
    parameters: { type: 'object', properties: { max_text: { type: 'integer', description: '正文最大字符数（默认 6000）' } }, required: [] }
  },
  {
    name: 'browser_click',
    description: '点击页面元素：可传快照编号（index）、CSS 选择器（selector）或坐标（x/y）。',
    parameters: { type: 'object', properties: { index: { type: 'integer', description: '快照中的元素编号' }, selector: { type: 'string', description: 'CSS 选择器' }, x: { type: 'number', description: '页面坐标 x' }, y: { type: 'number', description: '页面坐标 y' } }, required: [] }
  },
  {
    name: 'browser_type',
    description: '在当前焦点元素或指定元素中输入文本（index / selector）；submit=true 时输入后按 Enter。',
    parameters: { type: 'object', properties: { text: { type: 'string', description: '要输入的文本' }, index: { type: 'integer', description: '快照中的元素编号（可选）' }, selector: { type: 'string', description: 'CSS 选择器（可选）' }, clear: { type: 'boolean', description: '输入前清空原内容' }, submit: { type: 'boolean', description: '输入后按 Enter 提交' } }, required: ['text'] }
  },
  {
    name: 'browser_screenshot',
    description: '截取当前页面为 PNG 图片并返回文件路径，可用 read_image 查看。',
    parameters: { type: 'object', properties: { path: { type: 'string', description: '保存路径（可选，默认临时目录）' }, full_page: { type: 'boolean', description: '是否截取整页（默认仅视口）' } }, required: [] }
  },
  {
    name: 'browser_eval',
    description: '在当前页面执行 JavaScript 表达式并返回结果（用于提取数据或触发页面逻辑）。',
    parameters: { type: 'object', properties: { expression: { type: 'string', description: 'JavaScript 表达式' } }, required: ['expression'] }
  },
  {
    name: 'browser_close',
    description: '关闭浏览器并清理临时用户目录。',
    parameters: { type: 'object', properties: {}, required: [] }
  },
  {
    name: 'browser_click_text',
    description: '按页面可见文本（按钮/链接文字，或 aria-label / placeholder / title）查找并点击元素。比记编号更稳，适合点击「登录」「提交」等。危险操作，需确认。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要点击元素的可见文本' },
        exact: { type: 'boolean', description: '是否要求文本完全相等（默认 false，包含即可）' }
      },
      required: ['text']
    }
  },
  {
    name: 'browser_tabs',
    description: '管理浏览器多标签页：action=list 列出、new 新建并切换（可带 url）、switch 切换（id 或下标）、close 关闭（id 可选，默认当前）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'switch', 'close'], description: '操作类型（默认 list）' },
        url: { type: 'string', description: 'new 时打开的地址（可选）' },
        id: { type: 'string', description: 'switch / close 的标签页 id 或下标' }
      },
      required: []
    }
  },
  {
    name: 'browser_network',
    description: '浏览器网络监控与请求拦截：action=list 查看捕获的请求（可按 filter 子串 / type / status 过滤）、enable 开始捕获、disable 停止、clear 清空、wait 等待匹配 pattern 的响应、route 设置拦截规则（block 拦截 / mock 返回模拟响应，rules 数组）、clear_routes 清除规则。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'enable', 'disable', 'clear', 'wait', 'route', 'clear_routes'], description: '操作类型（默认 list）' },
        filter: { type: 'string', description: 'list 时按 URL 子串过滤（可选）' },
        type: { type: 'string', description: 'list 时按资源类型过滤：XHR / Fetch / Document / Script / Image 等（可选）' },
        status: { type: 'integer', description: 'list 时按状态码过滤（可选）' },
        limit: { type: 'integer', description: 'list 最多条数（默认 100）' },
        pattern: { type: 'string', description: 'wait 时等待的 URL 子串或正则（可选）' },
        timeout_ms: { type: 'integer', description: 'wait 超时毫秒（默认 15000）' },
        rules: {
          type: 'array',
          description: 'route 时的拦截规则',
          items: {
            type: 'object',
            properties: {
              urlPattern: { type: 'string', description: 'URL 子串（或配合 regex=true 作正则）' },
              regex: { type: 'boolean', description: 'urlPattern 是否按正则匹配' },
              action: { type: 'string', enum: ['block', 'mock', 'continue'], description: 'block 拦截 / mock 返回模拟响应 / continue 放行' },
              status: { type: 'integer', description: 'mock 的状态码（默认 200）' },
              body: { type: 'string', description: 'mock 的响应体' },
              contentType: { type: 'string', description: 'mock 的 Content-Type（默认 application/json）' },
              headers: { type: 'object', description: 'mock 的额外响应头（可选）' }
            },
            required: ['urlPattern']
          }
        }
      },
      required: []
    }
  },
  {
    name: 'browser_scroll',
    description: '滚动当前页面：delta 正数向下、负数向上（像素）；不传则向下滚动约一屏。返回滚动后的位置。',
    parameters: { type: 'object', properties: { delta: { type: 'integer', description: '滚动像素（可选）' } }, required: [] }
  },
  {
    name: 'computer_screenshot',
    description: '截取当前桌面屏幕为 PNG 图片并返回路径（Computer Use），可用 read_image 查看；可传 x/y/width/height 截取区域。',
    parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, width: { type: 'integer' }, height: { type: 'integer' } }, required: [] }
  },
  {
    name: 'computer_click',
    description: '在桌面坐标 (x, y) 处移动/点击鼠标（Computer Use）。action=move / click / double_click / scroll（配合 amount 正数向上、负数向下）。',
    parameters: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, action: { type: 'string', enum: ['move', 'click', 'double_click', 'scroll'] }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, amount: { type: 'integer', description: '滚动格数（可选）' } }, required: ['x', 'y'] }
  },
  {
    name: 'computer_type',
    description: '向当前焦点窗口输入文本（Computer Use）。',
    parameters: { type: 'object', properties: { text: { type: 'string', description: '要输入的文本' } }, required: ['text'] }
  },
  {
    name: 'computer_key',
    description: '向当前焦点窗口发送按键或组合键，如 enter / tab / esc / ctrl+c / alt+tab / ctrl+shift+s（Computer Use）。',
    parameters: { type: 'object', properties: { key: { type: 'string', description: '按键或组合键' } }, required: ['key'] }
  },
  {
    name: 'todo_write',
    description: '创建或更新当前会话的任务清单（待办列表）。复杂任务开始前先列清单，执行中随时更新每一项状态，完成后再检查一遍。',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整任务清单（覆盖旧清单）',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '任务内容（祈使句）' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '状态' },
              activeForm: { type: 'string', description: '进行中的描述（可选）' }
            },
            required: ['content', 'status']
          }
        }
      },
      required: ['todos']
    }
  },
  {
    name: 'remember',
    description: '把一条值得跨会话保留的信息（用户偏好、项目约定、重要结论）写入长期记忆，下次启动自动注入上下文。scope=project 写入当前项目的 .apicode/memory.md；scope=global 写入全局记忆（所有项目共享）。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记住的内容（简洁、自包含）' },
        scope: { type: 'string', enum: ['project', 'global'], description: '记忆范围（默认 project）' }
      },
      required: ['text']
    }
  },
  {
    name: 'memory_search',
    description: '在项目记忆与全局记忆中按关键字检索已保存的长期记忆。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键字（留空返回最近的记忆）' },
        limit: { type: 'integer', description: '最多条数（默认 20）' }
      },
      required: []
    }
  },
  {
    name: 'ast_edit',
    description: 'AST 级结构化修改 JavaScript 文件：按符号名（函数 / 类 / 方法 / 变量）精确定位并整体替换、前后插入或删除，不会误伤注释和字符串里的同名文本。op=list 先列出符号；op=replace 替换符号声明（new_text 为完整新声明）；op=insert_after / insert_before 插入代码（text）；op=delete 删除声明。危险操作，需确认。TypeScript 类型语法不支持，请改用 edit_file。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        op: { type: 'string', enum: ['list', 'replace', 'insert_after', 'insert_before', 'delete'], description: '操作类型（默认 list）' },
        symbol: { type: 'string', description: '符号名（函数名 / 类名 / 方法名 / 变量名）' },
        kind: { type: 'string', description: '符号种类过滤：function / class / method / field / variable（可选）' },
        parent: { type: 'string', description: '所属类名（查找方法时可选）' },
        index: { type: 'integer', description: '同名符号的第几个（从 0 起，可选）' },
        new_text: { type: 'string', description: 'replace 时的完整新声明代码' },
        text: { type: 'string', description: 'insert_after / insert_before 时插入的代码' }
      },
      required: ['path']
    }
  },
  {
    name: 'orchestrate',
    description: '复杂任务编排（DAG）：把大任务拆成带依赖关系的多个步骤，按拓扑层级并行执行、失败自动重试、上游结果自动注入下游，可选独立 git worktree 隔离。比 parallel_tasks 更适合有先后依赖的多阶段任务。',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '总目标（会作为背景注入每个步骤）' },
        concurrency: { type: 'integer', description: '最大并行步骤数（默认 3）' },
        retries: { type: 'integer', description: '每个步骤失败后的重试次数（默认 0）' },
        steps: {
          type: 'array',
          description: '步骤列表；depends_on 指向其他步骤的 id，无依赖的步骤会并行执行',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '步骤 id（可选，默认 s1、s2…）' },
              name: { type: 'string', description: '步骤名（可选）' },
              description: { type: 'string', description: '步骤的一句话描述' },
              prompt: { type: 'string', description: '交给子 Agent 的任务说明' },
              depends_on: { type: 'array', items: { type: 'string' }, description: '依赖的步骤 id 列表（可选）' },
              subagent_type: { type: 'string', description: '类型化子 Agent 名称（可选）' },
              worktree: { type: 'boolean', description: '是否在独立 git worktree 中执行（可选）' },
              retries: { type: 'integer', description: '该步骤单独的重试次数（可选）' },
              on_failure: { type: 'string', enum: ['stop', 'continue'], description: '失败时停止整个编排（默认）还是继续执行其他分支' }
            },
            required: ['prompt']
          }
        }
      },
      required: ['steps']
    }
  },
  {
    name: 'visual_check',
    description: '视觉回归验证：用无头浏览器打开页面（url 或本地 file）截图，与 .apicode/visual/ 下的基线逐像素对比，返回差异比例、差异区域与 diff 图路径。首次运行会创建基线；update=true 时直接更新基线。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '基线名称（如 home / login-page）' },
        url: { type: 'string', description: '要截图的页面 URL 或本地 HTML 路径（省略时对当前浏览器页面截图）' },
        selector: { type: 'string', description: '可选：把该 CSS 选择器对应的元素滚动到视口' },
        full_page: { type: 'boolean', description: '是否截取整页（默认仅视口）' },
        threshold: { type: 'number', description: '允许的差异像素比例阈值（默认 0.001，即 0.1%）' },
        pixel_threshold: { type: 'integer', description: '单像素颜色差异超过该值才算不同（0-255，默认 16）' },
        update: { type: 'boolean', description: 'true 时用本次截图更新基线' }
      },
      required: ['name']
    }
  },
  {
    name: 'visual_approve',
    description: '批准最近一次 visual_check 的截图作为新的视觉回归基线（消除差异）。',
    parameters: { type: 'object', properties: { name: { type: 'string', description: '基线名称' } }, required: ['name'] }
  }
];

let _codeIndexCache = { rootDir: '', at: 0, index: null };
/** 同一轮里多次调用 AST 工具时复用索引（1.5 秒内不重复扫描；文件变更靠 mtime 缓存兜底） */
function getCodeIndex(ctx, rootDir) {
  const now = Date.now();
  if (_codeIndexCache.index && _codeIndexCache.rootDir === rootDir && now - _codeIndexCache.at < 1500) return _codeIndexCache.index;
  const index = codeIndex.buildCodeIndex(rootDir, { cacheDir: ctx && ctx.cacheDir });
  _codeIndexCache = { rootDir, at: now, index };
  return index;
}

const EXTRA_DANGEROUS = new Set(['git_commit', 'ast_edit', 'apply_patch', 'notebook_edit', 'notebook_execute', 'browser_click', 'browser_click_text', 'browser_type', 'browser_eval', 'browser_network', 'computer_click', 'computer_type', 'computer_key']);

function formatTodos(todos) {
  if (!todos.length) return '(任务清单为空)';
  const mark = { pending: '[ ]', in_progress: '[>]', completed: '[x]' };
  const done = todos.filter(t => t.status === 'completed').length;
  return `任务清单（${done}/${todos.length} 完成）：\n` + todos.map((t, i) => `  ${i + 1}. ${mark[t.status] || '[ ]'} ${t.content}${t.status === 'in_progress' && t.activeForm ? '（' + t.activeForm + '）' : ''}`).join('\n');
}

function normalizeTodos(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw) continue;
    const content = String(raw.content == null ? '' : raw.content).trim();
    if (!content) continue;
    let status = String(raw.status || 'pending').toLowerCase();
    if (!['pending', 'in_progress', 'completed'].includes(status)) status = 'pending';
    const t = { content, status };
    if (raw.activeForm) t.activeForm = String(raw.activeForm);
    out.push(t);
  }
  return out;
}

/**
 * 执行扩展工具。返回 string；不是扩展工具时返回 null。
 */
async function runExtraTool(name, args, ctx = {}) {
  args = args && typeof args === 'object' ? args : {};
  const rootDir = ctx.rootDir || process.cwd();
  const resolve = (p) => path.resolve(rootDir, p || '.');

  switch (name) {
    case 'web_search': {
      const r = await webSearch(args.query, { limit: args.limit });
      return formatSearchResult(r);
    }
    case 'web_fetch': {
      const r = await webFetch(args.url, { maxChars: args.max_chars });
      return formatFetchResult(r);
    }
    case 'git_status': {
      const r = await git.gitStatus(args.cwd ? resolve(args.cwd) : rootDir);
      return r.ok ? r.text : `❌ git status 失败：${r.error}`;
    }
    case 'git_diff': {
      const r = await git.gitDiff(args.cwd ? resolve(args.cwd) : rootDir, { staged: args.staged, ref: args.ref, path: args.path });
      if (!r.ok) return `❌ git diff 失败：${r.error}`;
      const max = 30000;
      return r.text.length > max ? r.text.slice(0, max) + `\n... [diff 过长，已截断，共 ${r.text.length} 字符]` : r.text;
    }
    case 'git_log': {
      const r = await git.gitLog(args.cwd ? resolve(args.cwd) : rootDir, { limit: args.limit, ref: args.ref, path: args.path });
      return r.ok ? r.text : `❌ git log 失败：${r.error}`;
    }
    case 'git_blame': {
      const r = await git.gitBlame(args.cwd ? resolve(args.cwd) : rootDir, { file: args.file, startLine: args.start_line, endLine: args.end_line });
      if (!r.ok) return `❌ git blame 失败：${r.error}`;
      const max = 30000;
      return r.text.length > max ? r.text.slice(0, max) + `\n... [已截断]` : r.text;
    }
    case 'git_commit': {
      const r = await git.gitCommit(args.cwd ? resolve(args.cwd) : rootDir, { message: args.message, addAll: args.add_all !== false });
      return r.ok ? `✅ 已提交：\n${r.text}` : `❌ git commit 失败：${r.error}`;
    }
    case 'task': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（task 工具不可用）。';
      try {
        const taskReq = { description: args.description || '子任务', prompt: String(args.prompt || '') };
        if (args.subagent_type) taskReq.subagent_type = args.subagent_type;
        if (args.background === true) taskReq.background = true;
        if (args.cwd) taskReq.cwd = String(args.cwd);
        if (Number(args.timeout_sec) > 0) taskReq.timeout_sec = Number(args.timeout_sec);
        if (Number.isFinite(Number(args.priority))) taskReq.priority = Number(args.priority);
        const out = await ctx.runSubagent(taskReq);
        return out == null ? '（子 Agent 未返回内容）' : String(out);
      } catch (e) {
        return `❌ 子 Agent 执行失败：${e && e.message ? e.message : e}`;
      }
    }
    case 'parallel_tasks': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（parallel_tasks 工具不可用）。';
      const list = Array.isArray(args.tasks) ? args.tasks : [];
      if (!list.length) return '❌ tasks 不能为空。';
      const perTaskMax = Number(args.max_result_chars) > 0 ? Math.floor(Number(args.max_result_chars)) : 4000;
      const clipResult = (s) => {
        const str = String(s == null ? '' : s);
        return str.length > perTaskMax ? str.slice(0, perTaskMax) + `\n... [子任务结果过长已截断，原长 ${str.length} 字符]` : str;
      };
      const outcomes = await Promise.all(list.map(async (t, i) => {
        const desc = (t && t.description) || `子任务 ${i + 1}`;
        const retries = Math.max(0, Math.min(5, Number.isFinite(Number(t && t.retries)) ? Math.floor(Number(t.retries)) : 0));
        const req = { description: desc, prompt: String((t && t.prompt) || ''), subagent_type: t && t.subagent_type };
        if (Number(t && t.timeout_sec) > 0) req.timeout_sec = Number(t.timeout_sec);
        let lastErr = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
          try {
            const out = await ctx.runSubagent(req);
            return { i, desc, ok: true, text: clipResult(out == null ? '（未返回内容）' : out), attempts: attempt + 1 };
          } catch (e) {
            lastErr = e;
          }
        }
        return { i, desc, ok: false, text: `❌ 失败：${lastErr && lastErr.message ? lastErr.message : lastErr}`, attempts: retries + 1 };
      }));
      const okCount = outcomes.filter(o => o.ok).length;
      const failCount = outcomes.length - okCount;
      const blocks = outcomes.map(o => `### ${o.i + 1}. ${o.desc}${o.ok ? (o.attempts > 1 ? `（第 ${o.attempts} 次尝试成功）` : '') : ' ❌'}\n${o.text}`);
      const head = failCount
        ? `并行子 Agent 全部完成（${list.length} 个，成功 ${okCount} / 失败 ${failCount}）：`
        : `并行子 Agent 全部完成（${list.length} 个）：`;
      return `${head}\n\n` + blocks.join('\n\n');
    }
    case 'task_status': {
      const jobs = ctx.subagentJobs;
      if (!jobs || typeof jobs.values !== 'function') return '没有后台子 Agent 任务。';
      const fmt = (j) => {
        const bits = [`${j.id} [${j.status}] ${j.description}（启动于 ${new Date(j.startedAt).toISOString()}）`];
        if (j.status === 'running' && j.progress) {
          bits.push(`进度：已调用工具 ${j.progress.toolCalls || 0} 次，最近：${j.progress.lastTool || '（无）'}`);
        }
        if (j.tokens && (j.tokens.total || j.tokens.input || j.tokens.output)) bits.push(`tokens：in ${j.tokens.input || 0} / out ${j.tokens.output || 0}`);
        if (j.timeoutSec) bits.push(`超时：${j.timeoutSec}s`);
        if (j.error) bits.push(`错误：${j.error}`);
        return bits.join(' · ') + (j.result ? '\n' + String(j.result).slice(0, 4000) : '');
      };
      const sched = typeof ctx.schedulerStats === 'function' ? ctx.schedulerStats() : null;
      const schedLine = sched ? `调度器：运行 ${sched.running}/${sched.limit} · 排队 ${sched.queued}${sched.queuedLabels && sched.queuedLabels.length ? '（' + sched.queuedLabels.join('、') + '）' : ''} · 已完成 ${sched.completed}` : '';
      if (args.id) {
        const j = jobs.get(String(args.id));
        return j ? fmt(j) : `未找到后台任务：${args.id}`;
      }
      const all = Array.from(jobs.values());
      if (!all.length) return '没有后台子 Agent 任务。';
      return (schedLine ? schedLine + '\n\n' : '') + all.map(fmt).join('\n\n');
    }
    case 'task_cancel': {
      if (typeof ctx.cancelSubagent !== 'function') return '❌ 当前环境不支持取消后台子 Agent。';
      return ctx.cancelSubagent(String(args.id || ''));
    }
    case 'apply_patch': {
      const p = resolve(args.path);
      let old;
      try { old = fs.readFileSync(p, 'utf-8'); } catch (e) { return `❌ 读取文件失败：${e.message}`; }
      const r = applyUnifiedDiff(old, args.patch);
      if (!r.ok) return `❌ 补丁应用失败：${r.error}（文件未改动）`;
      if (r.content === old.replace(/\r\n/g, '\n')) return '（补丁无实际改动）';
      if (ctx.checkpoints && typeof ctx.checkpoints.snapshotFile === 'function') { try { ctx.checkpoints.snapshotFile(p); } catch (e) { /* ignore */ } }
      if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
      fs.writeFileSync(p, r.content, 'utf-8');
      if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
      if (Array.isArray(ctx._diffs)) { try { const d = unifiedDiff(old.replace(/\r\n/g, '\n'), r.content, { label: path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p), maxLines: 400 }); if (d) ctx._diffs.push({ path: path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p), diff: d, absPath: p, oldText: old.replace(/\r\n/g, '\n'), newText: r.content }); } catch (e) { /* ignore */ } }
      return `✅ 已应用补丁到 ${p}（原文件已备份，/rollback 可回滚）\n${unifiedDiff(old, r.content, { label: path.basename(p), maxLines: 80 })}`;
    }
    case 'notebook_edit': {
      const p = resolve(args.path);
      const oldRaw = (() => { try { return fs.readFileSync(p, 'utf-8'); } catch (e) { return ''; } })();
      let nb;
      try { nb = JSON.parse(oldRaw); } catch (e) { return `❌ 读取或解析 Notebook 失败：${e.message}`; }
      if (!Array.isArray(nb.cells)) nb.cells = [];
      const mode = String(args.mode || 'replace');
      const toSource = (text) => { const lines = String(text == null ? '' : text).split('\n'); return lines.map((l, i) => i < lines.length - 1 ? l + '\n' : l); };
      const idx = Number.isInteger(args.cell) ? args.cell : -1;
      const needIdx = mode === 'replace' || mode === 'insert_after' || mode === 'delete';
      if (needIdx && (idx < 0 || idx >= nb.cells.length)) return `❌ 单元格下标越界：${args.cell}（共 ${nb.cells.length} 个单元格）`;
      let summary = '';
      if (mode === 'delete') {
        nb.cells.splice(idx, 1);
        summary = `已删除单元格 #${idx}（剩余 ${nb.cells.length} 个）`;
      } else {
        if (args.source === undefined) return '❌ 缺少 source 参数。';
        const src = toSource(args.source);
        const newCell = (type) => ({ cell_type: type || args.cell_type || 'code', metadata: {}, source: src, ...(String(type || args.cell_type || 'code') === 'code' ? { outputs: [], execution_count: null } : {}) });
        if (mode === 'replace') { nb.cells[idx].source = src; summary = `已替换单元格 #${idx} 的源码`; }
        else if (mode === 'insert_after') { nb.cells.splice(idx + 1, 0, newCell()); summary = `已在单元格 #${idx} 后插入新单元格（共 ${nb.cells.length} 个）`; }
        else if (mode === 'append') { nb.cells.push(newCell()); summary = `已追加新单元格（共 ${nb.cells.length} 个）`; }
        else return `❌ 未知 mode：${mode}`;
      }
      if (ctx.checkpoints && typeof ctx.checkpoints.snapshotFile === 'function') { try { ctx.checkpoints.snapshotFile(p); } catch (e) { /* ignore */ } }
      if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
      const nbText = JSON.stringify(nb, null, 1) + '\n';
      fs.writeFileSync(p, nbText, 'utf-8');
      if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
      if (Array.isArray(ctx._diffs)) { try { const label = path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p); const d = unifiedDiff(oldRaw.replace(/\r\n/g, '\n'), nbText, { label, maxLines: 400 }); if (d) ctx._diffs.push({ path: label, diff: d, absPath: p, oldText: oldRaw.replace(/\r\n/g, '\n'), newText: nbText }); } catch (e) { /* ignore */ } }
      return `✅ ${summary}（原文件已备份，/rollback 可回滚）`;
    }
    case 'diagnostics': {
      const p = resolve(args.path);
      if (typeof ctx.runDiagnostics === 'function') return await ctx.runDiagnostics(p);
      const cfg = ctx.lspConfig || (ctx.config && ctx.config.lsp) || {};
      const r = await collectDiagnostics({ file: p, rootDir, config: cfg });
      if (r.skipped) return '未配置 LSP 语言服务器（config.json 的 lsp.servers），无法收集诊断。';
      if (!r.ok) return `❌ 诊断失败：${r.error}`;
      return r.text || `✅ ${p} 无诊断问题。`;
    }
    case 'video_frames': {
      const p = resolve(args.path);
      const r = await video.extractFramesAsync(p, { count: args.count, timestamps: args.timestamps, format: args.format, ffmpeg: ctx.config && ctx.config.video && ctx.config.video.ffmpeg });
      return video.formatFramesResult(r);
    }
    case 'search_symbols': {
      const r = symbolIndex.searchSymbols({ query: args.query, rootDir, path: args.path, kind: args.kind, lang: args.lang, exact: args.exact, limit: args.limit });
      return symbolIndex.formatSymbols(r, rootDir);
    }
    case 'repo_map': {
      const map = repoMap.buildRepoMap(rootDir, { force: args.refresh === true, cacheDir: ctx.cacheDir });
      return repoMap.renderRepoMap(map, { focus: args.focus, maxChars: args.max_chars || 6000 });
    }
    case 'search_code': {
      const mode = args.mode === 'vector' || args.mode === 'keyword' ? args.mode : 'auto';
      if (mode !== 'keyword') {
        const vopts = { limit: args.limit, cacheDir: ctx.cacheDir, refresh: args.refresh === true, config: ctx.config };
        try {
          const vr = await vectorIndex.searchVector(rootDir, args.query, vopts);
          if (vr.ok && vr.results && vr.results.length) return vectorIndex.formatVectorResults(vr);
          if (vr.ok) {
            // 向量没有命中：auto 模式回退关键字检索补充
            const r = repoMap.searchCode(rootDir, args.query, { limit: args.limit, cacheDir: ctx.cacheDir });
            const text = repoMap.formatSearchCode(r);
            return `语义向量检索未命中，已回退关键字检索（TF-IDF）：\n${text}`;
          }
          if (mode === 'vector') {
            const why = vr.reason === 'no-api-key' || vr.reason === 'disabled'
              ? '未配置 embedding（可在 config.json 设置 embeddings.apiKey/baseUrl/model，或环境变量 APICODE_EMBEDDINGS_API_KEY）'
              : `${vr.reason || '不可用'}${vr.error ? ': ' + vr.error : ''}`;
            return `❌ 语义向量检索不可用：${why}`;
          }
        } catch (e) {
          if (mode === 'vector') return `❌ 语义向量检索失败：${String(e && e.message || e)}`;
        }
      }
      const r = repoMap.searchCode(rootDir, args.query, { limit: args.limit, cacheDir: ctx.cacheDir });
      const text = repoMap.formatSearchCode(r);
      if (mode !== 'keyword' && !vectorIndex.resolveEmbeddingConfig(ctx.config).available) {
        return text + '\n（提示：未配置 embeddings，当前为 TF-IDF 词袋检索；配置后可启用语义向量索引）';
      }
      return text;
    }
    case 'vector_index': {
      const action = args.action || 'status';
      const cacheOpts = { cacheDir: ctx.cacheDir };
      if (action === 'clear') {
        const file = vectorIndex.indexFileFor(rootDir, cacheOpts);
        let removed = false;
        try { if (fs.existsSync(file)) { fs.unlinkSync(file); removed = true; } } catch (e) {}
        return removed ? `已清空向量索引缓存：${file}` : `没有可清空的向量索引缓存（${file}）`;
      }
      const cfg = vectorIndex.resolveEmbeddingConfig(ctx.config);
      if (action === 'build') {
        if (!cfg.available) return `❌ 无法建立向量索引：${cfg.reason === 'disabled' ? 'embeddings.enabled=false' : '未配置 embedding（config.json 的 embeddings.apiKey/baseUrl/model 或环境变量 APICODE_EMBEDDINGS_API_KEY）'}`;
        const info = await vectorIndex.updateVectorIndex(rootDir, {
          cacheDir: ctx.cacheDir,
          config: ctx.config,
          refresh: args.refresh === true,
          maxChunksPerRun: args.max_chunks
        });
        if (!info.ok && !info.chunks && info.failed) return `❌ 建立向量索引失败：${info.error || info.reason}`;
        return `向量索引已${args.refresh ? '重建' : '更新'}：模型 ${info.model}，${info.files} 个文件 / ${info.chunks} 个块（本次新嵌入 ${info.embeddedChunks}，复用 ${info.reusedChunks}${info.pending ? `，仍有 ${info.pending} 个块待下次继续` : ''}${info.failed ? `，失败 ${info.failed} 个块` : ''}）`;
      }
      const idx = vectorIndex.loadIndex(rootDir, cacheOpts);
      const configured = cfg.available ? `已配置（模型 ${cfg.model}，端点 ${cfg.baseUrl}）` : `未配置（${cfg.reason}）`;
      if (!idx) return `向量索引：尚未建立。embedding 配置：${configured}。可用 vector_index action=build 或 search_code 自动建立。`;
      return `向量索引：模型 ${idx.model}，维度 ${idx.dimensions}，${idx.entries.length} 个块，更新于 ${new Date(idx.updatedAt).toLocaleString()}。embedding 配置：${configured}。`;
    }
    case 'file_outline': {
      const idx = getCodeIndex(ctx, rootDir);
      const p = resolve(args.path);
      const rel = path.relative(rootDir, p) || args.path;
      return codeIndex.formatOutline(codeIndex.fileOutline(idx, rel, { locals: args.locals === true }));
    }
    case 'find_definition': {
      const idx = getCodeIndex(ctx, rootDir);
      return codeIndex.formatDefinitions(codeIndex.findDefinitions(idx, args.name, { kind: args.kind, exact: args.exact !== false, limit: args.limit }));
    }
    case 'find_references': {
      const idx = getCodeIndex(ctx, rootDir);
      return codeIndex.formatReferences(codeIndex.findReferences(idx, args.name, { kind: args.kind, skipMembers: args.skip_members === true, limit: args.limit }));
    }
    case 'call_graph': {
      const idx = getCodeIndex(ctx, rootDir);
      return codeIndex.formatCallGraph(codeIndex.callGraph(idx, args.name, { direction: args.direction, depth: args.depth, limit: args.limit }));
    }
    case 'notebook_execute': {
      const p = resolve(args.path);
      if (ctx.checkpoints && typeof ctx.checkpoints.snapshotFile === 'function') { try { ctx.checkpoints.snapshotFile(p); } catch (e) { /* ignore */ } }
      if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
      const r = notebook.executeNotebook(p, { timeout: args.timeout, kernel: args.kernel });
      if (!r.ok) return `❌ Notebook 执行失败：${r.error}`;
      if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
      return `✅ 已执行 ${p}（输出已写回文件，原文件已备份）\n${r.text}`;
    }
    case 'transcribe_audio': {
      const p = resolve(args.path);
      let r;
      if (typeof ctx.transcribe === 'function') r = await ctx.transcribe(p, { language: args.language, prompt: args.prompt });
      else r = await voice.transcribeFile(p, { config: ctx.config, language: args.language, prompt: args.prompt });
      if (!r || !r.ok) return `❌ 音频转写失败：${(r && r.error) || '未知错误'}`;
      return `🎙 转写结果（${r.model || voice.DEFAULT_MODEL}）：\n${r.text || '（空）'}`;
    }
    case 'browser_open': {
      try {
        const b = await browser.getBrowser();
        const r = await b.goto(args.url, { settleMs: args.wait_ms });
        return r.ok ? `✅ 已打开：${r.title || '(无标题)'} — ${r.url}` : `❌ ${r.error}`;
      } catch (e) { return `❌ 浏览器打开失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_snapshot': {
      try {
        const b = await browser.getBrowser();
        const snap = await b.snapshot({ maxText: args.max_text });
        const head = `URL: ${snap.url}
标题: ${snap.title}
视口: ${snap.viewport.w}x${snap.viewport.h} · 页面高度 ${snap.scrollHeight}\n\n可交互元素（用编号点击/输入）：\n${snap.items.length ? snap.items.join('\n') : '(无)'}\n\n正文：\n${snap.text || '(空)'}${snap.truncated ? '\n... [正文过长已截断]' : ''}`;
        return head;
      } catch (e) { return `❌ 获取页面快照失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_click': {
      try {
        const b = await browser.getBrowser();
        const target = args.index != null ? args.index : (args.selector != null ? args.selector : (args.x != null && args.y != null ? { x: Number(args.x), y: Number(args.y) } : null));
        if (target == null) return '❌ 需要 index、selector 或 x/y 之一。';
        const r = await b.click(target);
        return `✅ 已点击 ${typeof r.clicked === 'string' ? r.clicked : JSON.stringify(r.clicked)}`;
      } catch (e) { return `❌ 点击失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_type': {
      try {
        const b = await browser.getBrowser();
        await b.type(args.text, { index: args.index, selector: args.selector, clear: args.clear, submit: args.submit });
        return `✅ 已输入 ${String(args.text || '').length} 个字符${args.submit ? '并提交' : ''}`;
      } catch (e) { return `❌ 输入失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_screenshot': {
      try {
        const b = await browser.getBrowser();
        const out = await b.screenshot(args.path, { fullPage: args.full_page });
        return JSON.stringify({ type: 'image', path: out, note: '可用 read_image 查看该截图' });
      } catch (e) { return `❌ 截图失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_eval': {
      try {
        const b = await browser.getBrowser();
        const v = await b.eval(args.expression);
        return typeof v === 'string' ? v : JSON.stringify(v, null, 2);
      } catch (e) { return `❌ 执行失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_close': {
      const r = await browser.closeBrowser();
      return r.closed ? '✅ 浏览器已关闭。' : '浏览器未在运行。';
    }
    case 'browser_click_text': {
      try {
        const b = await browser.getBrowser();
        const r = await b.clickByText(args.text, { exact: args.exact === true });
        return `✅ 已点击 <${r.clicked.tag}>「${r.clicked.label}」(${Math.round(r.clicked.x)}, ${Math.round(r.clicked.y)})`;
      } catch (e) { return `❌ 按文本点击失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_tabs': {
      try {
        const b = await browser.getBrowser();
        const action = String(args.action || 'list');
        if (action === 'new') { const r = await b.newTab(args.url); return `✅ 已新建并切换标签页：${r.id} ${r.url}`; }
        if (action === 'switch') { if (args.id == null) return '❌ switch 需要 id（标签页 id 或下标）'; const r = await b.switchTab(String(args.id)); return `✅ 已切换到：${r.title || '(无标题)'} — ${r.url}`; }
        if (action === 'close') { const r = await b.closeTab(args.id != null ? String(args.id) : undefined); return `✅ 已关闭标签页 ${r.closed}`; }
        if (action === 'list') { const tabs = await b.listTabs(); return tabs.length ? tabs.map((t, i) => `${t.current ? '▶' : ' '} [${i}] ${t.id} ${t.title || '(无标题)'} — ${t.url}`).join('\n') : '（没有标签页）'; }
        return `❌ 未知 action：${action}`;
      } catch (e) { return `❌ 标签页操作失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_network': {
      try {
        const b = await browser.getBrowser();
        const action = String(args.action || 'list');
        if (action === 'enable') { await b.enableNetwork(); return '✅ 已开始捕获网络请求（可用 browser_network action=list 查看）。'; }
        if (action === 'disable') { await b.disableNetwork(); return '✅ 已停止捕获网络请求。'; }
        if (action === 'clear') { b.clearRequests(); return '✅ 已清空网络请求记录。'; }
        if (action === 'clear_routes') { await b.clearRoutes(); return '✅ 已清除请求拦截规则。'; }
        if (action === 'route') {
          const r = await b.setRoutes(args.rules || []);
          return `✅ 已设置 ${r.routes} 条拦截规则（block / mock / continue）。`;
        }
        if (action === 'wait') {
          if (!args.pattern) return '❌ wait 需要 pattern（URL 子串或正则）';
          if (!b.network.enabled) await b.enableNetwork();
          const r = await b.waitForResponse(String(args.pattern), Number(args.timeout_ms) || 15000);
          return r ? `✅ 收到响应：${r.status} ${r.mimeType || ''} ${r.url}` : `⌛ 等待超时（${args.pattern} 未出现）`;
        }
        if (!b.network.enabled) await b.enableNetwork();
        const list = b.listRequests({ filter: args.filter, type: args.type, status: args.status, limit: args.limit });
        if (!list.length) return '（没有捕获到匹配的请求）';
        return list.map(r => `${r.failed ? '✗' : (r.status || '…')} ${r.method || ''} ${r.type || ''} ${r.url}${r.errorText ? ' — ' + r.errorText : ''}`).join('\n');
      } catch (e) { return `❌ 网络操作失败：${e && e.message ? e.message : e}`; }
    }
    case 'browser_scroll': {
      try {
        const b = await browser.getBrowser();
        const r = await b.scroll(args.delta);
        return `✅ 已滚动到 y=${r.scrollY} / ${r.scrollHeight}（视口高 ${r.innerHeight}）`;
      } catch (e) { return `❌ 滚动失败：${e && e.message ? e.message : e}`; }
    }
    case 'computer_screenshot': {
      const r = computer.screenshot(null, { x: args.x, y: args.y, width: args.width, height: args.height });
      if (!r.ok) return `❌ ${r.error}`;
      return JSON.stringify({ type: 'image', path: r.path, note: '可用 read_image 查看该截图' });
    }
    case 'computer_click': {
      const r = computer.mouse(args.action || 'click', { x: args.x, y: args.y, button: args.button, amount: args.amount });
      return r.ok ? `✅ 鼠标 ${r.action} (${r.x}, ${r.y})` : `❌ ${r.error}`;
    }
    case 'computer_type': {
      const r = computer.typeText(args.text);
      return r.ok ? `✅ 已输入 ${r.typed} 个字符` : `❌ ${r.error}`;
    }
    case 'computer_key': {
      const r = computer.pressKey(args.key);
      return r.ok ? `✅ 已按键 ${r.key}` : `❌ ${r.error}`;
    }
    case 'todo_write': {
      const todos = normalizeTodos(args.todos);
      if (ctx.sessionState) ctx.sessionState.todos = todos;
      if (Array.isArray(ctx.todos)) { ctx.todos.length = 0; ctx.todos.push(...todos); }
      return formatTodos(todos) + '\n\n（清单已更新）';
    }
    case 'remember': {
      const r = appendMemory(args.text, { scope: args.scope === 'global' ? 'global' : 'project', rootDir });
      if (ctx.sessionState) {
        if (!Array.isArray(ctx.sessionState.memoryNotes)) ctx.sessionState.memoryNotes = [];
        ctx.sessionState.memoryNotes.push({ scope: r.scope, text: String(args.text).trim() });
      }
      return `✅ 已记住（${r.scope === 'global' ? '全局' : '项目'}记忆）：${r.file}`;
    }
    case 'memory_search': {
      const rows = searchMemories(rootDir, args.query, args.limit);
      if (!rows.length) return args.query ? `未找到与「${args.query}」相关的记忆。` : '记忆为空。';
      return rows.map((r, i) => `${i + 1}. [${r.scope === 'global' ? '全局' : '项目'}] ${r.text}`).join('\n');
    }
    case 'ast_edit': {
      const p = resolve(args.path);
      const code = fs.readFileSync(p, 'utf-8');
      const res = astEdit.applyOp(code, args);
      if (res.code !== code) {
        if (ctx.backupSession) { try { ensureBackup(ctx.backupSession, p); } catch (e) { /* ignore */ } }
        fs.writeFileSync(p, res.code, 'utf-8');
        if (ctx.readFiles && typeof ctx.readFiles.add === 'function') ctx.readFiles.add(typeof ctx._normPath === 'function' ? ctx._normPath(p) : p);
        if (Array.isArray(ctx._diffs)) { try { const label = path.relative(rootDir, p).replace(/\\/g, '/') || path.basename(p); const d = unifiedDiff(code.replace(/\r\n/g, '\n'), res.code, { label, maxLines: 400 }); if (d) ctx._diffs.push({ path: label, diff: d, absPath: p, oldText: code.replace(/\r\n/g, '\n'), newText: res.code }); } catch (e) { /* ignore */ } }
      }
      return `✅ ${res.message}${res.code !== code ? '（原文件已备份，/rollback 可回滚）' : ''}`;
    }
    case 'orchestrate': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（orchestrate 工具不可用）。';
      const deps = {
        concurrency: args.concurrency,
        retries: args.retries,
        persistDir: rootDir,
        runStep: async (step, c) => {
          const out = await ctx.runSubagent({ description: step.description || step.name || step.id, prompt: c.prompt, subagent_type: step.subagent_type, cwd: c.workdir || undefined });
          const text = out == null ? '' : String(out);
          // 子 Agent 返回以 ❌ 开头视为失败，触发重试 / 失败处理
          if (/^❌/.test(text.trim())) return { ok: false, output: text, error: text.trim() };
          return { ok: true, output: text };
        },
        withWorktree: async (step, invoke) => {
          let wt;
          try { wt = createWorktree(rootDir, `orch-${step.id}`); } catch (e) { return { ok: false, output: '', error: `创建 worktree 失败：${e && e.message ? e.message : e}` }; }
          let r;
          try { r = await invoke(wt.path); } catch (e) { r = { ok: false, output: '', error: String(e && e.message || e) }; }
          if (r && typeof r === 'object' && r.ok === false) { try { wt.remove(true); } catch (e) { /* ignore */ } return r; }
          const text = r && typeof r === 'object' ? String(r.output || '') : String(r == null ? '' : r);
          return { ok: true, output: text + `\n\n[worktree] 分支 ${wt.branch} · 目录 ${wt.path}` + '\n[worktree] 改动已保留在独立 worktree 中，确认后可自行合并或删除（git worktree remove）。', workdir: wt.path, branch: wt.branch };
        }
      };
      if (args.signal && typeof args.signal === 'object') deps.signal = args.signal;
      if (ctx.signal) deps.signal = ctx.signal;
      if (typeof ctx.onOrchestrateEvent === 'function') deps.onEvent = ctx.onOrchestrateEvent;
      try {
        const r = await orchestrator.runOrchestration({ goal: args.goal, concurrency: args.concurrency, retries: args.retries, steps: args.steps }, deps);
        if (r.status === 'invalid') return `❌ 编排定义无效：${r.error}`;
        return r.report + (r.stateFile ? `\n\n状态文件：${r.stateFile}` : '');
      } catch (e) {
        return `❌ 编排执行异常：${e && e.message ? e.message : e}`;
      }
    }
    case 'visual_check': {
      const name = args.name || 'snapshot';
      const r = await visual.checkPageVisual({
        rootDir, name, url: args.url, file: args.file, selector: args.selector,
        fullPage: args.full_page === true, threshold: args.threshold, pixelThreshold: args.pixel_threshold, update: args.update === true
      });
      r.name = name;
      return visual.formatVisualResult(r);
    }
    case 'visual_approve': {
      const r = visual.approveVisual(rootDir, args.name || 'snapshot');
      return r.ok ? `✅ 已批准视觉基线：${r.baseline}（${r.width}x${r.height}）` : `❌ ${r.error}`;
    }
    case 'code_review': {
      if (typeof ctx.runSubagent !== 'function') return '❌ 当前环境不支持子 Agent（code_review 不可用）。';
      try {
        const qualityGate = require('./quality-gate');
        let files = Array.isArray(args.files) ? args.files.map(String).filter(Boolean) : [];
        if (!files.length) {
          const st = await git.gitExec(['status', '--porcelain'], rootDir);
          if (st.ok) {
            files = st.stdout.split('\n').map(l => l.slice(3).trim()).filter(Boolean)
              .map(f => f.replace(/^.* -> /, '').replace(/^"(.*)"$/, '$1'));
          }
        }
        files = Array.from(new Set(files)).slice(0, 30);
        let diff = '';
        try {
          const d1 = await git.gitDiff(rootDir, { ref: args.base || undefined });
          if (d1.ok && d1.text && d1.text !== '(没有差异)') diff = String(d1.text).slice(0, 12000);
          if (!args.base) {
            const d2 = await git.gitDiff(rootDir, { staged: true });
            if (d2.ok && d2.text && d2.text !== '(没有差异)') diff += (diff ? '\n' : '') + String(d2.text).slice(0, 4000);
          }
        } catch (e) { /* git 不可用时仍可基于文件列表评审 */ }
        if (!files.length && !diff) return '❌ 没有检测到改动文件，请传入 files 或先修改文件再评审。';
        const findings = qualityGate.scanChangedFiles(rootDir, files);
        const prompt = qualityGate.buildReviewPrompt({ files, diff, findings, focus: args.focus });
        const req = { description: '代码评审', prompt, allowedTools: qualityGate.REVIEW_TOOLS.slice() };
        if (Number(args.timeout_sec) > 0) req.timeout_sec = Number(args.timeout_sec);
        const out = await ctx.runSubagent(req);
        const head = findings.length
          ? `静态扫描发现 ${findings.length} 处疑似问题：\n` + findings.map(f => `- ${f}`).join('\n') + '\n\n'
          : '';
        return head + '【代码评审结果】\n' + (out == null ? '（评审子 Agent 未返回内容）' : String(out));
      } catch (e) {
        return `❌ 代码评审失败：${e && e.message ? e.message : e}`;
      }
    }
    default:
      return null;
  }
}

module.exports = { EXTRA_SCHEMAS, EXTRA_DANGEROUS, runExtraTool, formatTodos, normalizeTodos };

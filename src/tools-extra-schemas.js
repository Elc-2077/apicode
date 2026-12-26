/**
 * 扩展工具 schema 与危险工具集合（从 tools-extra.js 拆出，减少单文件体积）。
 * 默认 core 工具档只暴露核心 9 个工具；这些扩展工具需通过 toolProfile / enabledTools 按需启用。
 */

const EXTRA_SCHEMAS = [
  {
    name: 'ask_user',
    description: '单独调用。仅在缺少关键信息时询问用户，可给出 2–6 个选项或让用户自由回答；不得替代操作权限确认。',
    parameters: { type: 'object', properties: {
      question: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, maxItems: 6 }
    }, required: ['question'] }
  },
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
        subagent_type: { type: 'string', description: '同模型角色 planner/explorer/implementer/reviewer/tester 或自定义名称' },
        background: { type: 'boolean', description: '是否后台运行（默认 false，同步等待结果）' },
        cwd: { type: 'string', description: '子 Agent 的工作目录（可选，如独立 worktree 路径）' },
        timeout_sec: { type: 'number', description: '超时秒数（可选，超时自动中止该子 Agent）' },
        priority: { type: 'number', description: '调度优先级（可选，数值越大越先执行；受全局并发上限约束）' },
        isolation: { type: 'string', enum: ['auto', 'worktree', 'none'], description: '工作区隔离方式（可选）：auto 默认（写操作子 Agent 自动进独立 git worktree，只读调研共享主工作区）；worktree 强制隔离；none 强制共享主工作区' }
      },
      required: ['description', 'prompt']
    }
  },
  {
    name: 'worktree',
    description: '管理写操作子 Agent 的 git worktree 隔离：list 列出待验收的 worktree 改动；diff 查看某个 worktree 的干净 diff；accept 把改动合并进主工作区（git apply --3way，不自动 commit，由主 Agent 统一验收后提交）；discard 丢弃并删除该 worktree。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'diff', 'accept', 'discard'], description: '操作类型' },
        id: { type: 'string', description: 'worktree 记录 id（diff / accept / discard 必填）' }
      },
      required: ['action']
    }
  },
  {
    name: 'run_workflow',
    description: '运行确定性工作流（定义在 .apicode/workflows/*.json|js）：由代码按固定流水线执行，而不是模型临场发挥。支持步骤类型 command（执行命令）/ prompt（子 Agent）/ fanout（按数组或次数并行扇出子 Agent）/ foreach（逐项处理，可 worktree 隔离）/ aggregate（汇总去重）/ gate（测试闸门，失败则工作流失败）。action=list 列出可用工作流；action=run 运行指定工作流。典型用法：按模块扇出并行审查 → aggregate 去重 → foreach 逐个修复 → gate 全量测试。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'run'], description: 'list 列出工作流；run 运行（默认）' },
        name: { type: 'string', description: '工作流名称（文件名或定义里的 name）' },
        vars: { type: 'object', description: '覆盖 / 补充工作流变量（模板里用 {{vars.x}} 引用）' }
      },
      required: ['name']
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
    description: '生成仓库结构地图，含模块、接口候选、上下游引用和测试。按重要性列出源码文件及其主要符号、被引用次数与规模（带缓存，二次构建只扫变更文件）。适合在大型仓库里先了解全局结构。',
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
        max_chars: { type: 'integer', description: '输出字符预算，默认 6000，上限 20000' },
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
    name: 'browser_flow',
    description: '使用独立浏览器在手机、平板、桌面各运行一次测试流程，检查交互、遮挡、溢出和控制台。真实提交共三次，限可重复的测试数据，禁止输入真实密码。最后一步必须 expect。',
    parameters: {type:'object',properties:{
      url:{type:'string',description:'测试站点或项目内本地 file URL'},
      steps:{type:'array',minItems:1,maxItems:40,items:{type:'object',properties:{
        action:{type:'string',enum:['fill','click','expect']},selector:{type:'string',description:'CSS 选择器'},
        value:{type:'string',description:'fill 使用的模拟值'},text:{type:'string',description:'expect 时元素应包含的可见文本'}
      },required:['action','selector']}}
    },required:['url','steps']}
  },
  {
    name: 'browser_review',
    description: '在当前页面或指定 URL 检查手机、平板、桌面布局。仅当模型支持视觉且用户同意发送页面时设 images=true，截图将进入模型上下文。修复后复查。',
    parameters: { type: 'object', properties: {
      url: { type: 'string', description: '可选，留空复查当前浏览器页面' },
      images: { type: 'boolean', description: '将三张截图发给当前模型，默认 false' }
    }, required: [] }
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
              requirement: { type: 'integer', minimum: 1, description: '对应验收需求序号，可选' },
              files: { type: 'array', items: { type: 'string' }, description: '实际改动的相对路径，只认有改动记录的文件' },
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

const EXTRA_DANGEROUS = new Set(['browser_flow', 'browser_review', 'git_commit', 'ast_edit', 'apply_patch', 'notebook_edit', 'notebook_execute', 'browser_click', 'browser_click_text', 'browser_type', 'browser_eval', 'browser_network', 'computer_click', 'computer_type', 'computer_key']);

module.exports = { EXTRA_SCHEMAS, EXTRA_DANGEROUS };

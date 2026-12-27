# 📝 命令

## 默认交互终端

| 命令 | 用途 |
|---|---|
| `/whats-new [版本号]` | 离线查看最近五版或指定版本的更新说明，例如 `/whats-new 1.25.9` |
| `/update` | 打开版本更新面板。方向键选择，Enter 确认，数字 1–4 或鼠标直接选择，Esc 取消 |
| `/progress` | 查看依赖顺序、调整记录、逐条需求证据和结果未知的操作 |
| `/resolve <序号> done` | 核实外部操作已经生效，将其标记为禁止重放 |
| `/resolve <序号> retry` | 核实操作未生效，允许下次按权限规则重试 |
| `/plugin verify <名称>`、`/plugin upgrade <名称>` | 检查或升级当前项目的市场插件 |
| `/history [编号或会话 ID]` | 查看历史和任务状态。选中中断任务后可继续执行、仅恢复会话或查看进度 |
| `/map [查询]` | 查看项目入口、模块、接口候选和测试，例如 `/map 登录` |
| `/steer <要求>` | 在执行时更新当前要求 |
| `/queue` | 查看等待队列。执行中直接输入普通文字即可排队 |
| `/queue <文字>` | 显式加入下一轮，例如等待提问时另排一个任务 |
| `/queue run`、`/queue clear` | 空闲时继续队列，或清除尚未执行的消息 |

[操作示例与恢复范围](v1.25.1.md)

```bash
# 启动交互式编程助手
apicode

# 在系统终端执行，安装完成后重新启动 apicode
apicode update               # 手动更新到 npm 最新版
apicode whats-new            # 查看最近五版更新，无需登录或选择模型
apicode whats-new 1.25.9     # 查看指定版本
apicode autoupdate status    # 查看后台检查和自动安装设置
apicode autoupdate on        # 开启后台检查和空闲时自动安装
apicode autoupdate off       # 关闭自动安装，保留原有检查设置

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
apicode plugin search --bundled
apicode plugin install bundled:diff-review
apicode plugin verify|upgrade|remove <名称> [--global]
apicode skill search --bundled
apicode skill install bundled:regression-check
apicode skill verify|upgrade|enable|disable|remove <名称> [--global]
apicode bench --retrieval --json
apicode bench --projects --compare --json
apicode bench --projects --compare --live --local-url http://127.0.0.1:8080/v1 --model Qwen3-8B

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
/history # 历史对话（回车弹列表打开并恢复；/history <编号或ID前缀> 选中会话；/history back 返回上一个会话）
/attach  # 从剪贴板挂入文件（资源管理器 Ctrl+C 复制文件后执行；输入框里也可直接按 Ctrl+V）
/skills  # 技能状态（/skills <名称> 直接加载、/skills all 重扫并列前 40 个）
/todo    # 查看当前任务清单（由 todo_write 工具维护）
/cost    # 费用统计（按模型 / 工具拆分）
/agents  # 查看类型化子 Agent 与后台任务
/checkpoints # 查看步骤检查点（/rollback step-N 回退到指定步骤）
/vim     # 切换 vim 模式（Esc 进入 normal，i/a/A/I/o/O 返回插入）
/whats-new [版本号] # 查看最近五版或指定版本的更新内容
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

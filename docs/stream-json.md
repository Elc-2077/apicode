# stream-json 输出格式

`apicode -p "<任务>" --output-format stream-json` 以 **JSON Lines**（每行一个 JSON 对象，UTF-8，`\n` 结尾）实时输出事件，适合被 CI、编辑器插件、脚本逐行消费。

## 事件类型

| `type` | 何时发出 | 字段 |
| --- | --- | --- |
| `text` | 模型输出正文增量（流式） | `text: string` |
| `reasoning` | 模型输出思考内容增量（推理模型 / 扩展思考） | `text: string` |
| `notice` | 系统提示（重试、预算告警、非交互模式拒绝危险操作等） | `text: string` |
| `tool_start` | 开始执行工具 | `id: string`, `name: string`, `args: object` |
| `tool_result` | 工具执行完成 | `id: string`, `name: string`, `result: string`（最多 4000 字符） |
| `error` | 运行错误 / 超时 / 中断 / 结构化输出校验失败 | `error: string`, `aborted?: boolean`, `validationErrors?: string[]` |
| `result` | 任务正常结束（最后一行） | 见下 |

### `result` 事件字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `ok` | boolean | 恒为 `true`（失败时发出 `error` 事件） |
| `result` | string | 最终回答全文 |
| `model` | string | 使用的模型名 |
| `api` | string? | API 配置名称 |
| `usage` | object? | `{ inputTokens, outputTokens, totalTokens }` |
| `sessionStats` | object? | 会话累计统计 |
| `todos` | array | 任务清单（`todo_write` 维护） |
| `durationMs` | number | 耗时（毫秒） |
| `exitCode` | number | 0 成功 · 1 运行错误 · 2 用法/配置错误 · 130 中断 |
| `sessionId` | string? | 使用 `--resume` / `--continue` / `--save-session` / `--session-id` 时返回 |
| `structured` | any? | 使用 `--json-schema` 且校验通过时的解析结果 |

## 示例

```jsonl
{"type":"notice","text":"\n↻ 请求失败（429），2 秒后重试（第 1/3 次）…\n"}
{"type":"reasoning","text":"先看一下目录结构……"}
{"type":"text","text":"我来读取 package.json。"}
{"type":"tool_start","id":"call_1","name":"read_file","args":{"path":"package.json"}}
{"type":"tool_result","id":"call_1","name":"read_file","result":"     1  { ... }"}
{"type":"text","text":"项目使用 CommonJS。"}
{"type":"result","ok":true,"result":"项目使用 CommonJS。","model":"gpt-4o","usage":{"inputTokens":120,"outputTokens":30,"totalTokens":150},"todos":[],"durationMs":1840,"exitCode":0}
```

## 消费示例

```bash
apicode -p "总结这个仓库" --output-format stream-json --max-cost 0.5 | node -e '
const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const ev = JSON.parse(line);
  if (ev.type === "text") process.stdout.write(ev.text);
  if (ev.type === "result") console.error("\n耗时", ev.durationMs, "ms");
});
'
```

## 退出码

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 运行错误（含 `--json-schema` 校验失败） |
| 2 | 用法 / 配置错误（未知参数、缺少 API Key、会话不存在等） |
| 130 | 被中断（SIGINT / 超时） |

## 相关参数

- `--resume [id|last]` / `--continue` / `--save-session` / `--session-id <id>`：会话恢复与保存
- `--json-schema <file|json>`：要求最终输出为符合 JSON Schema 的 JSON
- `--max-cost <usd>`：费用预算上限
- `--permission-mode default|acceptEdits|plan|bypassPermissions`：权限分级
- `--sandbox off|soft|on|auto`：shell 沙箱
- `--protocol chat|responses`：OpenAI 协议选择
- `--timeout <秒>`：超时中断

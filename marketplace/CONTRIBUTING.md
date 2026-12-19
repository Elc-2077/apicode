# 向插件市场提交插件 / 技能

## 规则

1. **只改 `marketplace/` 目录**。插件提交不要修改 `src/`、`bin/` 等 agent 本体文件（CI 会检查；agent 本体改动由维护者带 `core` 标签处理）。
2. 目录名、`index.json` 里的 `name`、插件清单里的 `name` 三者必须一致，格式 `^[a-z0-9][a-z0-9._-]{1,40}$`。
3. `version` 用 semver（如 `1.0.0`），每次更新要递增。
4. 单文件不超过 512KB，文件数不超过 80；不要提交 `node_modules/`、构建产物或密钥。
5. 插件代码在用户机器上以普通 Node 进程运行，请只做说明书里描述的事；不要读取与插件功能无关的用户文件，不要发起未说明的网络请求。

## 插件（marketplace/plugins/<name>/）

`apicode-plugin.json`：

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "description": "一句话说明插件做什么",
  "author": "你的名字或 GitHub 用户名",
  "tags": ["关键词"],
  "main": "index.js",
  "hooks": {}
}
```

`index.js` 导出 `{ tools, commands }`（都可选）：

- `tools[].name`：工具名（调用时显示为 `custom_<name>`）；`description`、`parameters`（JSON Schema）、`dangerous`（true 时每次调用需用户确认）、`run(args, ctx)`。
- `commands[].name`：斜杠命令（如 `/mycmd`）；`description`、`run(argsString, ctx)`，返回字符串会打印到终端。`ctx` 含 `{ rootDir, config, engine, ui, args, plugin }`。

## 技能（marketplace/skills/<name>/）

`SKILL.md` 需要 frontmatter：

```markdown
---
name: my-skill
description: 一句话说明什么时候使用这个技能
---

# 具体步骤 / 指令……
```

## 更新 `marketplace/index.json`

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "description": "一句话说明插件做什么",
  "author": "你的名字或 GitHub 用户名",
  "tags": ["关键词"],
  "path": "plugins/my-plugin",
  "files": ["apicode-plugin.json", "index.js", "README.md"]
}
```

`files` 必须列出目录里所有需要下发给 CLI 的文件（相对插件目录），且必须包含 `apicode-plugin.json` 与入口文件。技能条目结构相同，`path` 为 `skills/<name>`，`files` 必须包含 `SKILL.md`。

## 提交

推荐直接：

```bash
apicode hub publish ./my-plugin
```

它会通过 GitHub API 在 `marketplace/` 下提交文件、更新 `index.json` 并自动开 PR。也可以手动 Fork + 提 PR。

## 本地校验

```bash
node scripts/validate-marketplace.js
```

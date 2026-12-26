# 向插件市场提交插件 / 技能

## 先在空目录试用

1.25.6 的 CLI 随包提供一份市场索引和文件。下列命令可离线执行，默认安装到当前项目的 `.apicode` 目录。希望全局安装时，在安装、校验、升级和卸载命令上保持相同的 `--global` 选项。

```bash
apicode plugin search --bundled
apicode plugin install bundled:diff-review
apicode plugin verify diff-review
apicode plugin list
apicode plugin upgrade diff-review
apicode plugin disable diff-review
apicode plugin list
apicode plugin enable diff-review
apicode plugin remove diff-review

apicode skill search --bundled
apicode skill install bundled:form-review
apicode skill verify form-review
apicode skill upgrade form-review
apicode skill disable form-review
apicode skill list
apicode skill enable form-review
apicode skill remove form-review
```

- 试用 [diff-review](plugins/diff-review/index.js) 的 `custom_diff_review`，输入标准补丁可查看文件、增删和异常行。试用 [test-triage](plugins/test-triage/index.js) 的 `custom_test_triage`，输入测试日志可得到定位和复测建议。这两个插件无需读取工作区、运行命令或联网。
- [regression-check](skills/regression-check/SKILL.md) 示范如何编写回归验证步骤，[form-review](skills/form-review/SKILL.md) 提供浏览器流程验收示例。
- 市场包安装时会比对索引的逐文件 SHA-256。`verify` 按本机安装清单复核，发现额外文件、修改或缺失会报错。哈希用于检测变化，发布者身份需要独立的签名和可信公钥。只安装来源可信的代码。
- `upgrade` 按原安装渠道检查版本。随包条目读取当前 CLI 中的索引，远程条目刷新市场索引。已是同一版本时也会复核文件。升级拒绝覆盖本地改动或降级，切换失败时尝试恢复旧目录。普通本地目录安装没有市场清单，需要自行管理来源。
- `plugin disable` 按插件名在当前用户的配置中记录。技能停用只对指定作用域生效。对已经运行的会话，用 `/plugin` 重载插件或重启 CLI。重新扫描技能后生效。
- 仓库根目录运行 `node --test test/catalog-lifecycle.test.js`，可在独立临时目录验证首次安装、工具调用、实际版本升级、损坏包拦截、切换失败恢复、停用和卸载。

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
  "files": ["apicode-plugin.json", "index.js", "README.md"],
  "integrity": {
    "apicode-plugin.json": "sha256-<base64>",
    "index.js": "sha256-<base64>",
    "README.md": "sha256-<base64>"
  }
}
```

`files` 必须列出目录里所有需要下发给 CLI 的文件（相对插件目录），且必须包含 `apicode-plugin.json` 与入口文件。技能条目结构相同，`path` 为 `skills/<name>`，`files` 必须包含 `SKILL.md`。

- `integrity` **必填**：与 `files` 一一对应的逐文件 SHA-256（SRI 格式 `sha256-<base64>`），必须与磁盘上的实际内容一致，否则校验脚本失败。推荐直接用 `apicode hub publish ./my-plugin` 自动生成；手动维护时可运行：

  ```bash
  node -e "const t=require('./src/marketplace-integrity'),fs=require('fs');const d='marketplace/plugins/my-plugin';const files=fs.readdirSync(d).filter(f=>fs.statSync(d+'/'+f).isFile());console.log(JSON.stringify(t.computeIntegrity(files.map(rel=>({rel,full:d+'/'+rel}))),null,2))"
  ```

- `signature`（可选）：`{ "alg": "ed25519", "keyId": "...", "value": "<base64>" }`，对规范载荷（类型 / 名称 / 版本 / 路径 / 排序后的文件哈希）签名。发布时设置 `APICODE_SIGNING_KEY`（PEM 私钥内容或文件路径）与 `APICODE_SIGNING_KEY_ID` 即可自动签名；对应公钥需登记到 `marketplace/trusted-keys.json`（`{ "schemaVersion": 1, "keys": [{ "keyId": "...", "publicKey": "-----BEGIN PUBLIC KEY-----..." }] }`），否则校验脚本与安装端都会拒绝。

## 提交

推荐直接：

```bash
apicode hub publish ./my-plugin
```

它会通过 GitHub API 在 `marketplace/` 下提交文件、更新 `index.json` 并自动开 PR。也可以手动 Fork + 提 PR。

## 本地校验

```bash
node scripts/validate-marketplace.js
node scripts/validate-marketplace.js --require-signature   # CI 强制要求发布者签名时
```

校验内容：结构 / 路径 / 文件存在性、`integrity` 与实际文件哈希一致、`signature`（若存在）可由 `trusted-keys.json` 验证、目录里每个插件 / 技能都已登记在 `index.json`。

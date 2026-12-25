#  安全特性

危险操作会提示确认：

```
⚠ 需要确认：write_file
│ 新建文件: /path/to/file.js
│ 内容(150 字符, 前 20 行):
│ const express = require('express');
│ ...

执行吗？(y=同意 / n=拒绝 / a=本次全部同意 / s=始终允许并记住): 
```

- **细粒度权限规则**（`config.json` 的 `permissions` 字段）：`allow` / `deny` / `ask` 三组规则，格式如 `run_shell(npm test*)`、`write_file(secret/*)`、`edit_file`、`mcp__github__*`；优先级 deny > allow > ask。自动模式下 deny 与 ask 仍然生效。
- **记住选择**：确认时按 `s`（始终允许）会把对应规则写回 `~/.api-usage-tracker/config.json`，下次同类操作不再询问。也可以用 `/allow` 系列命令（见帮助）或直接编辑配置。
- **路径边界校验**：默认禁止读写项目根目录以外的路径（`allowOutsideProject: true` 或权限规则 `allow:write_file(../*)` 可放行）。
- **强制先读后写**：修改已存在文件前必须先 `read_file`（新文件可直接写）；`requireReadBeforeWrite: false` 可关闭。
- **Hooks 系统**：在 `config.json` 的 `hooks`、`~/.api-usage-tracker/hooks.json` 或 `<项目>/.apicode/hooks.json` 配置 PreToolUse / PostToolUse / UserPromptSubmit / Stop 命令；退出码 2 或输出 `{"decision":"deny","reason":"..."}` 可拦截，`{"additionalContext":"..."}` 可向对话注入上下文。`--no-hooks` 或 `/hooks off` 可禁用。
- **npm provenance**：`apicode update`（或显式开启 `autoUpdateInstall: true`）下载更新包时校验 npm attestations 证明与 tarball 摘要，不一致则拒绝安装（`requireProvenance` 可强制要求）。
- **权限分级**：`--permission-mode default|acceptEdits|plan|bypassPermissions`（或配置 `permissionMode`）。`acceptEdits` 自动放行文件编辑、shell 仍需确认；`plan` 只读；`bypassPermissions` 等同自动模式。
- **沙箱执行**：`--sandbox off|soft|on|auto`（或配置 `sandbox`），`apicode sandbox` 可查看当前平台实际生效的沙箱类型。`soft` 拦截 `rm -rf /` 等危险命令并剥离含密钥的环境变量；`on` / `auto` 在 Linux 使用 bubblewrap（只读根文件系统、仅项目根与临时目录可写、独立 IPC/UTS/PID 命名空间、默认 `--unshare-net` 禁网）、macOS 使用 sandbox-exec（seatbelt 写白名单 + 默认 `(deny network*)`）、Windows 使用 AppContainer。启动时会实际探测 `bwrap` / `sandbox-exec` 是否可运行：`on` 探测失败拒绝执行，`auto` 回退 soft（`sandboxNetwork: true` 放开网络）。
- **内联 diff 评审**：AI 修改文件后，会话界面直接显示彩色 diff 与每个 hunk 的 `[接受]` `[拒绝]` 按钮——拒绝立即从文件回退该块并保留其余已接受改动，再点接受可恢复；所有写文件工具仍会先备份原文件，可用 `/rollback` 整体回滚。
- **密钥保护**：配置文件中的 API Key 以 AES-256-GCM（`enc:v1:`）加密存储；日志、trace、工具输出自动对 API Key / Token / Bearer 等做脱敏。
- **自定义工具限制**：子 Agent 可用 frontmatter `tools` 限定可用工具集；`apply_patch` / `notebook_edit` / `browser_click` / `browser_type` / `browser_eval` / `computer_*` 均需确认。
- **更新校验与静默更新开关**：交互期间默认只提示，在 `/update` 选择“自动更新”或显式开启 `apicode autoupdate on` 后才会在空闲时安装；手动执行 `apicode update` 时先下载 tarball 并做 SRI（sha512/sha256/sha1）完整性校验，校验失败绝不安装；`APICODE_NO_AUTO_UPDATE=1` 或 `autoUpdate: false` 可关闭后台检查。

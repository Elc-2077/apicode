## Tools

| Tool | Description | Dangerous |
|------|-------------|-----------|
| `read_file` | Read a text file | No |
| `write_file` | Write / overwrite a file | Yes |
| `edit_file` | Exact replace, with fuzzy and line-range fallback | Yes |
| `batch_edit` | Multiple edits/writes in one call; atomic (all or nothing) | Yes |
| `ast_edit` | AST-level structural edit for JS/TS (list / replace / insert_after / insert_before / delete) | Yes |
| `list_dir` | List a directory | No |
| `glob` | Find files by pattern | No |
| `grep` | Regex search in file contents | No |
| `run_shell` | Run a shell command | Yes |
| `run_build` | Build / typecheck using detected `package.json` script | Yes |
| `run_tests` | Run tests (`target`, `full=true`) | Yes |
| `read_image` | Read an image / PDF / audio file | No |
| `load_skill` | Load a local `SKILL.md` | No |
| `web_search` | Search the web (DuckDuckGo HTML) | No |
| `web_fetch` | Fetch a web page as plain text | No |
| `git_status` / `git_diff` / `git_log` / `git_blame` | Inspect git state, diffs, log, blame | No |
| `git_commit` | Stage and commit changes | Yes |
| `task` | Run a sub-agent with isolated context (parallel, max depth 2) | No |
| `todo_write` | Maintain the task list | No |
| `remember` / `memory_search` | Write / search long-term memory | No |
| `mcp__<server>__<tool>` | Tools from external MCP servers (stdio, Streamable HTTP, SSE; resources / prompts / sampling / OAuth) | Yes |
| `repo_map` / `search_code` | Repository map (AST symbols, import edges, cache) / TF-IDF code search | No |
| `find_definition` | AST go-to-definition by symbol name (function / class / method / property / type / variable) | No |
| `find_references` | AST find-references across files, classified as call / member / read / write / new / type / component | No |
| `file_outline` | AST file outline: imports, exports and symbol hierarchy | No |
| `call_graph` | AST call graph (out / in / both, depth 1-4) | No |
| `notebook_execute` | Execute a Jupyter notebook and write outputs back (requires jupyter) | Yes |
| `transcribe_audio` | Transcribe an audio file (OpenAI-compatible /audio/transcriptions) | No |
| `browser_click_text` / `browser_scroll` | Click an element by visible text / scroll the page | Yes / No |
| `browser_tabs` / `browser_network` | Multi-tab management / network log, wait, block and mock routes | No / Yes |
| `orchestrate` | DAG task orchestration: steps with `depends_on`, parallel topological levels, retries, upstream results injected downstream, `on_failure` and `worktree` isolation | No |
| `visual_check` | Visual regression: headless screenshot compared pixel-by-pixel with the `.apicode/visual/` baseline (diff ratio, bbox, highlighted diff image) | No |
| `visual_approve` | Promote the latest screenshot to the visual regression baseline | Yes |

Every write tool automatically backs up the original file; `/rollback` restores it.

## In-chat commands

```
/exit      Soft return to the chat view (keeps context)
/clear     Clear conversation context
/style     Switch response style
/think     Thinking effort overlay (off / low / medium / high / xhigh)
/mod       Run mode overlay (default / auto / plan)
/compact   Summarize context (also automatic near the context limit)
/rollback  Restore files modified in this session
/mcp       MCP server status (/mcp reload to reconnect)
/history   Previous conversations
/attach    Attach files from the clipboard
/skills    Skill status
/todo      Show the current task list
/fork      Fork the session (copy context into an independent session)
/retry     Re-run the last user message
/edit      Edit the last user message and re-run
/memory    Show long-term memory (global + project)
/trace     Show the last request trace
/log       Show or change the log level
/paste     Read an image from the clipboard
/quit      Exit apicode
```

## Security

Dangerous operations ask for confirmation:

```
⚠ Confirm: write_file
│ New file: /path/to/file.js
│ Content (150 chars, first 20 lines):
│ const express = require('express');
...
Run? (y=yes / n=no / a=yes to all this turn / s=always allow & remember):
```

- **Permission rules** (`permissions` in `config.json`): `allow` / `deny` / `ask` lists, e.g. `run_shell(npm test*)`, `write_file(secret/*)`, `edit_file`, `mcp__github__*`. Priority: deny > allow > ask.
- **Remember choice**: press `s` in the confirm dialog to persist the generated rule to `~/.api-usage-tracker/config.json`.
- **Path boundary**: paths outside the project root are blocked by default (`allowOutsideProject: true` or a rule like `allow:write_file(../*)` to permit).
- **Read before write**: an existing file must be read with `read_file` before it can be modified (`requireReadBeforeWrite: false` to disable).
- **Hooks**: configure PreToolUse / PostToolUse / UserPromptSubmit / Stop commands in `config.json` → `hooks`, `~/.api-usage-tracker/hooks.json`, or `<project>/.apicode/hooks.json`. Exit code 2 or stdout `{"decision":"deny","reason":"..."}` blocks the action; `{"additionalContext":"..."}` injects context.
- **Notify-only update check**: interactive sessions check npm about every 15 minutes and show available versions beside the session totals. Type `/update` in the terminal chat to check, install or adjust the update policy. From a shell, use `apicode autoupdate on` for idle installation, `off` to opt out and `status` to inspect the settings. `apicode update` downloads the tarball and verifies it against the npm SRI integrity value (and provenance) before installation. Set `autoUpdate: false` / `APICODE_NO_AUTO_UPDATE=1` to disable the check, or `autoUpdateInstall: true` to opt into background installs.
- **Shell sandbox**: `--sandbox off|soft|on|auto` (or `sandbox` in config); `apicode sandbox` shows what is active. `soft` blocks dangerous commands such as `rm -rf /` and strips secret env vars. `on` / `auto` use bubblewrap on Linux (read-only root, writable only project root and temp dir, separate IPC/UTS/PID namespaces, `--unshare-net` by default), sandbox-exec on macOS (seatbelt write allowlist, `(deny network*)` by default) and AppContainer on Windows. Availability of `bwrap` / `sandbox-exec` is probed at startup: `on` refuses to run if probing fails, `auto` falls back to soft (`sandboxNetwork: true` allows network).
- **Inline diff review**: after the AI edits a file, the chat UI shows the colored diff inline with `[接受]` / `[拒绝]` buttons for every hunk — rejecting immediately reverts that hunk in the file while keeping accepted changes; accepting restores it. All write tools still back up the original file first, and `/rollback` restores everything.

## Development

```bash
npm install
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for details. Tests use the built-in `node:test` runner (`test/*.test.js`) and are committed with the repository; CI runs on GitHub Actions across Linux, macOS and Windows (Node 22 / 24) with a `npm test` step. Test files are excluded from the npm package via the `files` whitelist in `package.json`.

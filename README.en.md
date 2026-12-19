# api-code-cli

**AI coding agent for the terminal** — read/write files, search code, run commands, read images, and more. Current version: **v1.16.0**. [中文 README](README.md)

[![npm version](https://img.shields.io/npm/v/api-code-cli.svg)](https://www.npmjs.com/package/api-code-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## Features

- **File tools**: read, write, edit and batch-edit files; create directories
- **Code search**: glob and regex search
- **Shell execution**: run commands in the terminal; build/test commands are auto-detected from `package.json`
- **Images & media**: read PNG / JPEG / GIF / WebP images, PDF and audio files; paste screenshots from the clipboard
- **Skills**: auto-discover local `SKILL.md` skills and load them on demand
- **Styles & thinking effort**: `/style` and `/think` overlays
- **History**: `/history` to browse and restore previous sessions
- **Parallel tool calls**: multiple tool calls in one turn run concurrently, confirmations queue up
- **Multiple providers**: OpenAI-compatible APIs, Anthropic Claude, Azure OpenAI, GitHub Copilot, AWS Bedrock, Google Vertex
- **Non-interactive mode**: `apicode -p "..."` runs a task without the UI, reads piped stdin, supports `--output-format json|stream-json` and program-friendly exit codes
- **Programmable integration**: Node SDK (`src/sdk.js`) and an LSP server (`apicode lsp`) for IDE plugins
- **Agent capabilities**: sub-agents (`task`, parallel, isolated context), `todo_write` task list, default `maxSteps` cap of 100, edit-and-rerun (`/edit`, `/retry`) and session forking (`/fork`)
- **Cost & context**: Anthropic prompt caching, real BPE tokenizer (`gpt-tokenizer`), adaptive `max_tokens`, partial compaction (`/compact partial`), layered long-term memory (`remember` / `memory_search`)
- **Security**: fine-grained permission rules (`allow` / `deny` / `ask` by tool, path or command; press `s` in the confirm dialog to remember), hooks (PreToolUse / PostToolUse / UserPromptSubmit / Stop), path boundary checks, read-before-write enforcement, SRI verification for auto-updates
- **Editing quality**: fuzzy match fallback, line-range replacement, AST-level edits (`ast_edit`, powered by acorn)
- **Observability**: log levels (`/log`), per-request trace with model/tool timing spans (`/trace`)

## What's new in v1.16

- **Model routing & prompt cache**: automatic per-turn model routing (`routing: { enabled, simple, default, complex, rules, longChars }`) and stable OpenAI `prompt_cache_key` (system + tools + project root hash) plus prefix ordering for auto-caching gateways such as DeepSeek
- **Code understanding**: `repo_map` (symbols + import edges + importance ranking + incremental cache), `search_code` TF-IDF semantic search, LSP auto-detection of project languages with auto-install (`lsp.autoInstall`, `apicode lsp-install`)
- **Windows sandbox**: PowerShell Job Object isolation (process count / memory limits, kill process tree on close) alongside env sanitization and dangerous-command checks
- **Browser**: multi-tab (`browser_tabs`), network capture and interception (`browser_network`: list / wait / block / mock), click by visible text (`browser_click_text`), scroll (`browser_scroll`)
- **Multimodal & input**: inline terminal images (iTerm2 / Kitty / Sixel, `apicode image <file>`, `inlineImages: true`), audio transcription (`transcribe_audio`, `apicode voice <file>`), notebook execution (`notebook_execute` via jupyter nbconvert)
- **Hooks**: new events `SessionStart`, `SessionEnd`, `PreCompact`, `SubagentStop`, `Notification`
- **Persistence & memory**: background sub-agent jobs survive restarts (`~/.api-usage-tracker/subagent-jobs/`), TF-IDF semantic memory search, automatic memory extraction with de-duplication
- **Marketplace**: `apicode skill list|search|install|remove` and `apicode plugin list|search|install|remove` from local directories, git repositories or npm packages (`--global` for user scope); `apicode-plugin.json` plugins can contribute tools, commands and hooks
- **Benchmark**: `apicode bench` (14 offline self-checks) and `apicode bench --live [--tasks file.json] [--json]`; CI runs the offline bench

## What's new in v1.13 – v1.15

- **Sandbox & secrets**: `--sandbox off|soft|on|auto` (bubblewrap on Linux, seatbelt on macOS), dangerous-command blocking, env stripping, AES-256-GCM encrypted API keys, masked logs/traces/tool output, npm provenance verification, `--permission-mode default|acceptEdits|plan|bypassPermissions`
- **Sessions & checkpoints**: `-p --resume [id|last]`, `--continue`, `--save-session`, `--session-id`, session export/import, step checkpoints with `/checkpoints` and `/rollback step-N`, git worktrees, model-aware compaction threshold
- **Sub-agents**: typed definitions in `.apicode/agents/*.md` (model / tools / reasoning / background), `parallel_tasks`, `task_status`, `task_cancel`
- **Editing & code intelligence**: LSP diagnostics fed back after edits, diff previews in confirm cards, `apply_patch`, `notebook_edit`, `diagnostics`, `search_symbols` (13 languages)
- **Protocols & models**: OpenAI Responses API (`--protocol responses`), 429/5xx exponential backoff with Retry-After, reasoning resume, `--max-cost` budget, `/cost` breakdown, OpenTelemetry OTLP export
- **Ecosystem**: `apicode mcp-serve` (MCP server), custom slash commands `.apicode/commands/*.md`, custom tools `.apicode/tools/*.js`
- **Browser & Computer Use**: `browser_*` tools via Chrome DevTools Protocol (open / snapshot / click / type / screenshot / eval / close) and `computer_*` desktop control (screenshot / click / type / key)
- **Multimodal**: `video_frames` extracts frames with ffmpeg for `read_image`
- **TUI**: `@` file completion, persistent todo panel, vim mode (`/vim`), multiline input (Ctrl+J / Shift+Enter), Markdown highlighting, colored diff, OSC 8 file links
- **What's New screen**: after the lusion-style splash on every version update, a "WHAT'S NEW" page plays once (any key skips); `/whats-new` shows it anytime
- **CI & docs**: `--json-schema` structured output validation, stream-json format docs (`docs/stream-json.md`), GitHub Action PR review workflow (`.github/workflows/pr-review.yml`)
- **SDK & types**: package `exports` map, `index.d.ts` and `sdk.d.ts`

## Installation

```bash
npm install -g api-code-cli
```

Update:

```bash
apicode update
```

On startup apicode checks npm registry for a newer version in the background (at most once per 24 hours). When a new version is found it downloads the tarball, verifies its SRI integrity, and installs it; restart to take effect.

- Disable auto-update: `APICODE_NO_AUTO_UPDATE=1` or `"autoUpdate": false` in `~/.api-usage-tracker/config.json`
- Custom registry: `APICODE_UPDATE_REGISTRY=https://registry.npmjs.org`

## Quick start

Start the interactive assistant:

```bash
apicode
```

On first launch you configure an API (base URL, API key, model). Configuration is stored in `~/.api-usage-tracker/config.json`.

### Non-interactive mode

```bash
apicode -p "Explain the structure of this repository"
git diff | apicode -p "Review these changes" --output-format json
apicode -p "Fix the failing tests" --auto --max-steps 30
```

Options: `--output-format text|json|stream-json`, `--api`, `--model`, `--auto`/`--yolo`, `--mode default|auto|plan`, `--style`, `--think`, `--max-steps`, `--max-tokens`, `--allow-outside`, `--no-hooks`, `--no-memory`, `--no-mcp`, `--cwd`, `--timeout`.
Exit codes: `0` success, `1` runtime error, `2` usage/config error, `130` interrupted.

### LSP server

```bash
apicode lsp
```

A lightweight stdio LSP server (Content-Length framed JSON-RPC) for IDE plugins. Supports `initialize`/`shutdown`, `textDocument/didOpen|didChange|didClose`, `workspace/executeCommand` (`apicode.ask`, `apicode.explain`, `apicode.fix`) and the custom `apicode/run` request.

### SDK

```js
const { createClient, query, run } = require('api-code-cli/src/sdk');
const client = await createClient({ model: 'gpt-4o-mini' });
const res = await client.run('Explain src/index.js');

for await (const ev of query('List all TODOs and fix them', { auto: true })) {
  if (ev.type === 'text') process.stdout.write(ev.text);
  if (ev.type === 'result') console.log(ev.usage);
}
```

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
| `repo_map` / `search_code` | Repository map (symbols, import edges, cache) / TF-IDF code search | No |
| `notebook_execute` | Execute a Jupyter notebook and write outputs back (requires jupyter) | Yes |
| `transcribe_audio` | Transcribe an audio file (OpenAI-compatible /audio/transcriptions) | No |
| `browser_click_text` / `browser_scroll` | Click an element by visible text / scroll the page | Yes / No |
| `browser_tabs` / `browser_network` | Multi-tab management / network log, wait, block and mock routes | No / Yes |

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
- **Verified auto-update**: tarballs are downloaded and checked against the npm SRI integrity value before installation.

## Development

```bash
npm install
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for details. Tests use the built-in `node:test` runner (`test/*.test.js`), and CI runs on GitHub Actions across Linux and Windows with Node 20 / 22 / 24.

## Contributors

Thanks to [Elc-2077](https://github.com/Elc-2077) and [aoye666](https://github.com/aoye666).

## License

MIT — see [LICENSE](LICENSE).

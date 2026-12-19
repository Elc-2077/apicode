# api-code-cli

**AI coding agent for the terminal** — read/write files, search code, run commands, read images, and more. Current version: **v1.20.6**. [中文 README](README.md)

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
- **Agent capabilities**: sub-agents (`task`, parallel, isolated context), `todo_write` task list, session-level scheduler (concurrency limit + priority queue + slot reuse for nested tasks), background jobs (progress / tokens / timeout / completion inbox, `task_status` / `task_cancel`), `parallel_tasks` fan-out (per-task retries / timeout / result truncation), default `maxSteps` cap of 100, edit-and-rerun (`/edit`, `/retry`) and session forking (`/fork`)
- **Cost & context**: Anthropic prompt caching, real BPE tokenizer (`gpt-tokenizer`), adaptive `max_tokens`, graduated auto-compaction (70% notice → partial compaction → full summary, with drop-oldest fallback), summaries that keep a recent conversation tail plus a task-list / modified-files snapshot, layered long-term memory (`remember` / `memory_search`)
- **Security**: fine-grained permission rules (`allow` / `deny` / `ask` by tool, path or command; press `s` in the confirm dialog to remember), hooks (PreToolUse / PostToolUse / UserPromptSubmit / Stop), path boundary checks, read-before-write enforcement, SRI verification for auto-updates
- **Editing quality**: fuzzy match fallback, line-range replacement, AST-level edits (`ast_edit`, powered by acorn), inline diff with per-hunk accept / reject in the chat UI
- **Orchestration & PR loop**: `orchestrate` DAG multi-step orchestration, `apicode pr-fix` auto-fixes failing CI checks and PR review comments, `apicode visual` visual regression checks
- **Cross-platform sandbox**: Linux bubblewrap / macOS seatbelt / Windows AppContainer, network blocked by default with a write allowlist, availability probed at startup (`apicode sandbox` to inspect)
- **Observability**: log levels (`/log`), per-request trace with model/tool timing spans (`/trace`)

## What's new in v1.20.6 (Semantic vector index for large repos · cross-file understanding)

- **A real semantic vector index**: new `src/vector-index.js` chunks source files along function / class / method symbol boundaries (oversized symbols are split into 60-line windows with 10-line overlap), then embeds them through an OpenAI-compatible `/embeddings` endpoint (default `text-embedding-3-small`; customize endpoint, model, dimensions, batch size with `config.embeddings` or `APICODE_EMBEDDINGS_API_KEY` / `APICODE_EMBEDDINGS_BASE_URL` / `APICODE_EMBEDDINGS_MODEL`)
- **Incremental persistent cache**: vectors are stored compactly as Float32 base64 in `~/.api-usage-tracker/cache/vector-index/<rootHash>.json` and reused by file mtime + size and chunk content hash — zero embedding requests when nothing changed, and only changed chunks are re-embedded when a file is edited; at most 600 new chunks per run by default (`embeddings.maxChunksPerRun` or the `max_chunks` argument of the `vector_index` tool), so large repos build in batches and resume automatically
- **Vector search in `search_code`**: `mode=auto` (default) uses cosine similarity when embeddings are configured, returning the best files with line ranges, symbol names and import-related files (who imports it / what it imports) for cross-file understanding; `refresh: true` rebuilds the index; `mode=keyword` keeps the original TF-IDF search
- **Automatic fallback**: with no embedding config, a rejected key or an unreachable endpoint, search falls back to TF-IDF with a notice and stays fully usable offline; an Anthropic chat API key is never reused for embeddings — configure `config.embeddings` explicitly
- **`vector_index` tool**: `status` shows model / dimensions / chunk count and config, `build` creates or incrementally updates the index (`refresh: true` rebuilds from scratch), `clear` removes the repo's cache

## What's new in v1.20.5 (Code completion & engineering quality upgrade · tests committed to the repo)

- **Automatic lint / format checks after edits**: after every write / edit / batch edit / AST edit / patch / notebook edit, the agent detects and runs the project's configured eslint, prettier, ruff, flake8, black or gofmt (preferring local `node_modules/.bin`, silently skipped when the tool is not installed); issues are appended to the tool result and fed back to the model to fix; disable with `config.autoLint: false`
- **Optional auto-format**: with `config.autoFormat: true`, the formatter writes back after edits (off by default — checks are read-only `--check` / `-l`)
- **Failure summaries for tests / builds**: when `run_tests` / `run_build` fails, a `【失败摘要】` block is extracted first (node:test `✖` / `not ok`, Jest `FAIL` / `●`, pytest `FAILED` / `ERROR`, Go `--- FAIL`, Mocha, Cargo, plus Error / assertion / TypeScript error lines) and placed before the full output so the model can locate the problem quickly
- **Read-only `code_review` tool**: collects the git diff and changed files, runs a static scan (conflict markers, `debugger`, `console.log`, Python `print()`), then starts a read-only sub-agent (limited to `read_file`, `grep`, `git_diff`, etc.) to review correctness, edge cases, error handling, security and maintainability — it never modifies files
- **Quality rules in the system prompt**: minimal-change principle (no unrelated refactoring), a post-completion self-check list (unused imports / variables, debug output, leftover TODO / FIXME, conflict markers, temp files, hard-coded secrets), the automatic-check notice, and a requirement to call `code_review` before reporting large or core changes
- **Tests in the repository and CI**: `test/*.test.js` (25 test files, 230+ cases) are now committed with the repo; GitHub Actions CI runs `npm test` on Linux / macOS / Windows on every push

## What's new in v1.20.4 (Stronger context management & compaction · mature sub-agent scheduling · chat UI fixes)

- **Graduated auto-compaction**: one notice when context usage reaches 70% of the threshold (`/compact` or `/compact partial`); at the threshold it first runs a partial compaction (no model call — only trims older large tool outputs), and only falls back to a full summary when still over the limit
- **Recent tail + state snapshot**: full compaction keeps a safe tail of recent conversation (starting at a plain user message, default 4 messages, `config.compactKeepRecent`) and pins the task list plus files modified in this session into the summary; English conversations get English summary instructions and wrappers automatically
- **Fallback on failure**: if the summarizer is unavailable or fails, the oldest messages are dropped instead (system prompt + recent conversation kept) so the context never overflows; single tool results over 60,000 chars keep head and tail with the middle truncated (`config.toolResultMaxChars`, 0 disables)
- **Sub-agent scheduler**: new session-level task scheduler (`src/task-scheduler.js`) — sub-agents (including `parallel_tasks`, `orchestrate` and background jobs) share a global concurrency limit (default 4, `config.subagentConcurrency` or `APICODE_SUBAGENT_CONCURRENCY`), overflow queues by priority (`task.priority`); nested sub-tasks reuse the current slot so they cannot deadlock
- **Background job progress / timeout / completion inbox**: background sub-agents track tool-call count, last tool and token usage; support timeouts (`task.timeout_sec` or `config.subagentTimeoutSec`, status `timeout`); on completion the result is queued and handed to the model on the next loop step instead of polling `task_status`
- **`parallel_tasks` upgrades**: per-task retries (`retries`) and timeouts (`timeout_sec`), a header with success / failure counts, and per-result truncation (`max_result_chars`, default 4000); sub-agents get their own task list and read-files copy so they no longer overwrite the parent's `todo_write`; `task_status` shows progress, tokens and scheduler running / queued counts
- **Chat UI fixes**: the task list panel no longer renders as colored `[object Object]`; tool-call blocks are back in the wrap cache so thinking-chain / tool details can be clicked open; the task list hit area no longer swallows clicks on collapsible transcript rows

## What's new in v1.20.3 (Hardened cross-platform sandbox · PR review comments · per-hunk accept/reject)

- **Hardened Linux bubblewrap**: read-only root filesystem, writable only for the project root and temp dir; separate IPC / UTS / PID namespaces; network blocked via `--unshare-net` by default (`sandboxNetwork: true` to allow)
- **Hardened macOS seatbelt**: `(deny network*)` by default; write allowlist covers the project root, `/private/tmp`, `/private/var/folders` and a custom temp dir
- **Sandbox probing**: actually runs `bwrap` / `sandbox-exec` to check availability (reports why when user namespaces or policies block it); `sandbox=on` refuses to run if probing fails, `auto` falls back to the soft sandbox; new `apicode sandbox [--mode] [--network] [--json]` command
- **PR review comments**: `apicode pr-fix` now reads reviews, inline review comments and issue comments (bots filtered); when checks are green but reviews are pending it still asks the agent to address them
- **Replies**: `--reply` replies to each review after pushing the fix (inline comments via the replies API, others combined); `--no-reviews` disables review handling; `--dry-run` lists pending reviews
- **Inline diff review**: every hunk in the chat UI has `[接受]` / `[拒绝]` buttons — rejecting immediately reverts that hunk in the file while keeping accepted ones, accepting restores it; the file header shows live `+N -N` and rejected-hunk count

## What's new in v1.20.2 (Inline diff in the chat UI · see code changes as they happen)

- **Inline diff**: when the AI edits a file, the tool block in the chat UI shows a colored diff right away — deletions in red, additions in green, `@@` hunks in cyan, context in grey, with a `+N -N` header per file; no click needed, and long diffs collapse after 80 lines
- **All edit tools covered**: `edit_file`, `write_file` (new / overwrite), `batch_edit`, `apply_patch`, `ast_edit` and `notebook_edit` record before/after diffs; multi-file changes are shown per file
- **Safe with parallelism**: parallel tool calls keep separate diff records; the plain terminal and `apicode -p` non-interactive mode print the same colored diff

## What's new in v1.20.1 (DAG task orchestration · automated PR fix loop · visual regression)

- **Complex task orchestration (`orchestrate` tool)**: describe multi-step work as a DAG where each step may declare `depends_on`; steps run in parallel by topological level (`concurrency` caps parallelism), failed steps retry automatically (per-step or global `retries`), and upstream results are injected into downstream prompts; `on_failure: continue` keeps other branches running; `worktree: true` runs a step in its own git worktree
- **Observability**: state is persisted to `.apicode/orchestrations/<id>.json` as it runs, and the final report lists each step's status, attempts, error and conclusion; subagents accept a `cwd` option to work in a specific directory (e.g. a worktree)
- **Automated PR fix loop (`apicode pr-fix [PR number]`)**: reads the PR's check-runs and commit status, waits for pending checks, and on failure summarizes failing logs and changed files, asks the agent to fix, commits and pushes, then re-checks — until everything is green or `--max-rounds` (default 3) is reached
- **PR fix options**: `--dry-run` shows failures and the prompt that would be sent; `--json` prints structured results; `--repo owner/name`, `--token`, `--wait-seconds`, `--poll-ms`, `--no-push` are supported; without a number it finds the open PR for the current branch
- **Visual regression (`visual_check` / `visual_approve` tools and `apicode visual <test|approve|list>`)**: takes a headless-browser screenshot and compares it pixel by pixel against baselines in `.apicode/visual/`, reporting the changed-pixel ratio, bounding box and a highlighted diff image; the first run creates the baseline, `--update` refreshes it, `approve` accepts the latest screenshot
- **Pure-JS image handling**: built-in PNG decode / encode (Node zlib, no extra dependencies); tune `--threshold` (allowed ratio, default 0.001) and `--pixel-threshold` (per-pixel color delta, default 16), and use `--full-page` for full-page captures; baseline, latest and diff images are saved for inspection

## What's new in v1.20.0 (Mouse clicks and buttons in Hub · choose files when publishing)

- **Mouse support**: click an item to select it, double-click to open the action menu, click a menu entry to run it, scroll the list with the wheel; a clickable button bar at the bottom (Search / Type / Refresh / Install / Publish / Quit)
- **Publish panel**: press `p` or click "Publish" to scan local plugin / skill directories, click a directory to switch, click files (or press Space) to choose what to upload, with Select all / None / Invert; click "Publish selected" or press Enter to open the PR
- **Selective upload**: `apicode hub publish <dir> --files a,b` (or `hubPublish(dir, { files })`) uploads only the selected files and validates required ones (plugin: `apicode-plugin.json` + entry file; skill: `SKILL.md`)
- **Create your own plugin**: `apicode create <name> [description] [--type plugin|skill] [--template tool|command|hook] [--publish|--local|--global]` scaffolds a plugin or skill; in chat, `/create <name> [request...]` (alias `/creat`) creates the skeleton and hands the request to apicode to write; in Hub click "Create" (`n`), fill in name / type / template, and continue crafting back in the chat
- **Publish or keep it**: `/publish [dir]` lets you choose "publish to the marketplace" or "use it myself" (install to current project / global); `apicode create ... --publish` submits the PR right away, `--local` / `--global` installs it for your own use

## What's new in v1.19.0 (Full-screen Hub UI · contributor / commit time / summary)

- **Dedicated full-screen UI**: `/hub` and `apicode -hub` now open a full-screen alternate-screen interface instead of squeezing into the chat area — dark background, drifting dot grid, animated HUB wordmark and accent line, in the spirit of lusion.co
- **Contributor / commit time / summary**: each list item shows its contributor, relative commit time and short description; the detail panel fetches the latest GitHub commit (author, date, message) and falls back to the index `updatedAt`
- **Controls**: ↑↓ / j k to move, Enter for the action menu (install to project / install globally / uninstall / full detail), `s` search, `t` cycle type, `r` refresh, `i` install, `u` uninstall, `d` detail, `q` quit; on wide terminals (≥112 cols) list and detail sit side by side
- **Compatibility**: suspends / resumes the REPL bottom UI around the full-screen view; falls back to the previous picker on small, colorless or non-TTY terminals; `apicode hub --plain` forces plain output

## What's new in v1.17

- **AST / semantic code understanding** (`src/code-index.js`, powered by the TypeScript compiler API): real syntax trees for JS / JSX / TS / TSX via `ts.createSourceFile` — definitions (functions, classes, methods, properties, variables, interfaces, types, enums, namespaces with signatures and export flags), references classified as call / member / read / write / new / type / component / extends with receiver and local / import / member / global resolution, call edges (`fn()`, `obj.fn()`, `this.fn()`, `new Cls()`, JSX components) and ESM / CommonJS imports and exports; other languages fall back to structured regex parsing. Incremental cache keyed by mtime in `~/.api-usage-tracker/cache/code-index/`
- **New tools**: `find_definition` (go to definition), `find_references` (find references), `file_outline` (file outline), `call_graph` (in / out / both call graph); `repo_map` now extracts JS/TS symbols from the AST as well
- **Windows filesystem-level isolation** (`sandbox-appcontainer.ps1`, `win-appcontainer`): shell commands run inside an AppContainer that can only read and write the project root and a dedicated temp directory (ACLs granted to the AppContainer SID); files outside the project are denied for both reading and writing; no network by default (`sandboxNetwork: true` grants the internetClient capability); combined with Job Object process / memory limits. Set `sandboxFsIsolation: false` to fall back to Job Object only (`win-job`)
- **GitHub-hosted plugin marketplace**: `marketplace/` directory in this repo (`index.json` + `plugins/<name>/` + `skills/<name>/` + README / CONTRIBUTING). Community submissions only touch `marketplace/` and never the agent core; the `Marketplace` workflow validates entries (`scripts/validate-marketplace.js`) and checks PRs only modify `marketplace/`
- **Hub**: `apicode -hub` / `apicode hub` opens an interactive marketplace (browse / search / download / install / uninstall / upload); `/hub` in the REPL does the same with the bottom picker; `apicode hub publish <dir>` or `/plugin publish <dir>` commits files under `marketplace/`, updates `index.json` and opens a PR via the GitHub API
- **Plugin management**: `/plugin` selects which plugins to load (enabled state persisted in `~/.api-usage-tracker/plugins-state.json` with hot reload of tools and hooks); plugin-exported `commands` are wired into slash commands (e.g. `/hello` from the sample plugin); `/plugin enable|disable|install|remove|publish` and `apicode plugin enable|disable|publish`
- **Offline bench**: `apicode bench` now runs 17 checks (adds AST index, AppContainer args, marketplace validation)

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

## Multi-dimensional comparison with mainstream agents (v1.20.6)

A 0–10 score across 17 dimensions (total out of 170). Scores are subjective estimates for seeing coverage and gaps — not public benchmark results. v1.20.5 focused on code quality and test engineering; v1.20.6 adds the semantic vector index and cross-file import relations, raising `Code understanding & retrieval` from 7 to 8 (total 117 → 118).

| Dimension | apicode 1.20.6 | Claude Code | Codex CLI | Cursor | Devin | OpenHands |
|---|---:|---:|---:|---:|---:|---:|
| Model capability / model–agent co-tuning | 6 | 10 | 10 | 9 | 8 | 7 |
| Code understanding & retrieval (AST / semantic / large repos) | **8** | 9 | 8 | 10 | 8 | 7 |
| Editing experience & inline diff visibility | 9 | 8 | 8 | 10 | 7 | 6 |
| Sub-agents / task orchestration (DAG, parallelism, worktrees) | 10 | 8 | 7 | 6 | 7 | 6 |
| Background jobs / long-task auto-continuation | 10 | 7 | 8 | 5 | 10 | 8 |
| Automated PR fixing / CI loop | 9 | 8 | 9 | 5 | 8 | 7 |
| Visual regression / browser verification | 8 | 5 | 4 | 5 | 7 | 6 |
| Plugin / skills / MCP ecosystem | 6 | 9 | 8 | 7 | 5 | 6 |
| IDE / desktop / web integration | 2 | 9 | 8 | 10 | 4 | 3 |
| Cloud async execution / remote sandbox | 2 | 8 | 9 | 7 | 10 | 8 |
| Team / enterprise features (SSO, audit, billing) | 3 | 8 | 8 | 8 | 8 | 6 |
| Permissions / sandbox security | 7 | 9 | 9 | 6 | 9 | 8 |
| Cross-platform (Windows / macOS / Linux) | 7 | 9 | 9 | 9 | 8 | 8 |
| UI & ease of use (TUI / GUI) | 8 | 8 | 7 | 10 | 6 | 5 |
| Model neutrality / cost flexibility | 10 | 3 | 3 | 5 | 4 | 8 |
| Maturity / community / public benchmarks | 4 | 9 | 8 | 9 | 7 | 6 |
| Chinese support / localization | 9 | 8 | 7 | 8 | 7 | 6 |
| **Total (out of 170)** | **118** | **135** | **130** | **129** | **123** | **111** |

**What v1.20.5 / v1.20.6 improved (117 → 118):**

- **Code understanding & retrieval 7 → 8**: a real semantic vector index (chunk by function / class / method → OpenAI-compatible embeddings → compact Float32 base64 persistent incremental cache → cosine similarity search); `search_code` results now include cross-file `related files` along import edges, plus a `vector_index` management tool; falls back to TF-IDF when no embedding is configured
- **Engineering safeguards (no dimension change)**: v1.20.5 added automatic lint / format checks after edits, test / build failure summaries, read-only `code_review` and quality rules; tests are committed and run on the three-platform CI

**What v1.20.3 / v1.20.4 improved (111 → 117):**

- **Editing experience 8 → 9**: inline diff with per-hunk accept / reject that reverts immediately; fixed tool blocks not rendering and misaligned hit areas that hid diffs and details
- **Sub-agents / orchestration 9 → 10**: session-level scheduler (concurrency limit, priority queue, slot reuse for nested tasks to avoid deadlock), per-sub-agent task list and read-files copy, background job progress / tokens / timeout and automatic completion inbox
- **Background jobs / long-task continuation 9 → 10**: graduated auto-compaction (70% notice → partial compaction → full summary), language-adaptive summaries, recent-tail retention plus a task-list / modified-files snapshot, drop-oldest fallback on summarizer failure, head-and-tail truncation for oversized tool results
- **Automated PR fixing 8 → 9**: `apicode pr-fix` handles PR review comments (inline and general)
- **Permissions / sandbox security 6 → 7 and cross-platform 6 → 7**: real availability probing for bwrap / sandbox-exec / AppContainer, `sandbox=on` refuses when probing fails, `auto` falls back to the soft sandbox, `apicode sandbox` shows the status

**Strengths and gaps:**

- Strengths: model neutrality (10), sub-agent orchestration and long-task continuation (10), editing and inline diff (9), PR loop (9), Chinese support (9), code understanding & retrieval (8)
- Gaps: IDE / desktop / web integration (2), cloud async execution (2), team and enterprise features (3), maturity and public benchmarks (4)
- Against Claude Code / Codex CLI the gap is mainly model co-tuning, ecosystem and enterprise features, and cloud execution; feature-wise apicode is broader on orchestration, long tasks, the PR loop and model neutrality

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

Options: `--output-format text|json|stream-json`, `--api`, `--model`, `--auto`/`--yolo`, `--mode default|auto|plan`, `--style`, `--think`, `--max-steps`, `--max-tokens <n|max>`, `--allow-outside`, `--no-hooks`, `--no-memory`, `--no-mcp`, `--cwd`, `--timeout`.
Exit codes: `0` success, `1` runtime error, `2` usage/config error, `130` interrupted.

### Automated PR fix loop, visual regression & sandbox status

```bash
# Fix failing checks / review comments on a PR: agent fixes → commit & push → re-check
apicode pr-fix [PR number] [--repo owner/name] [--max-rounds 3] [--reply] [--no-reviews] [--dry-run] [--json]
#   --reply       reply to each review comment after pushing (inline comments via the replies API, others combined)
#   --no-reviews  only handle failing CI checks; ignore PR review comments
#   --dry-run     show failing checks, pending review comments and the prompt that would be sent

# Visual regression: headless-browser screenshot vs the baseline in .apicode/visual/
apicode visual test [--name page] [--url URL] [--threshold 0.01] [--pixel-threshold 16] [--update]
apicode visual approve [name]
apicode visual list

# Show the shell sandbox active on this platform (Linux bubblewrap / macOS sandbox-exec / Windows AppContainer)
apicode sandbox [--mode auto|on|off|soft] [--network] [--json]
```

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
- **Verified auto-update**: tarballs are downloaded and checked against the npm SRI integrity value before installation.
- **Shell sandbox**: `--sandbox off|soft|on|auto` (or `sandbox` in config); `apicode sandbox` shows what is active. `soft` blocks dangerous commands such as `rm -rf /` and strips secret env vars. `on` / `auto` use bubblewrap on Linux (read-only root, writable only project root and temp dir, separate IPC/UTS/PID namespaces, `--unshare-net` by default), sandbox-exec on macOS (seatbelt write allowlist, `(deny network*)` by default) and AppContainer on Windows. Availability of `bwrap` / `sandbox-exec` is probed at startup: `on` refuses to run if probing fails, `auto` falls back to soft (`sandboxNetwork: true` allows network).
- **Inline diff review**: after the AI edits a file, the chat UI shows the colored diff inline with `[接受]` / `[拒绝]` buttons for every hunk — rejecting immediately reverts that hunk in the file while keeping accepted changes; accepting restores it. All write tools still back up the original file first, and `/rollback` restores everything.

## Development

```bash
npm install
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for details. Tests use the built-in `node:test` runner (`test/*.test.js`) and are committed with the repository; CI runs on GitHub Actions across Linux, macOS and Windows (Node 22 / 24) with a `npm test` step. Test files are excluded from the npm package via the `files` whitelist in `package.json`.

## Contributors

Thanks to [Elc-2077](https://github.com/Elc-2077) and [aoye666](https://github.com/aoye666).

## License

MIT — see [LICENSE](LICENSE).

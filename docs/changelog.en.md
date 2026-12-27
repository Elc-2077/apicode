## v1.25.14

- Questions and opinions no longer trigger a second assessment reply. Ask a question mid-task without losing the original task.
- Verification messages explain blocked checks, failed tests, empty runs and edits after a passing test. Windows commands such as `npm.cmd test` count as test runs.
- Commands with an out-of-project working directory include guidance for correcting the path. The interactive CLI can request one-time approval, with denial selected by default.

## v1.25.13

- The CLI and VS Code sidebar store reasoning effort and mode independently. Neither side updates the other's preferences.
- New chats, reconnects and model switches retain sidebar settings. Automatic approval remains session-only and restored history starts read-only.

## v1.25.12

- Open CLI and VS Code sessions share reasoning and mode changes between turns. The sidebar still asks before enabling automatic execution.
- Paste or drop images, PDFs and UTF-8 text files into the composer. Review thumbnails and remove attachments before sending.
- Search previous chats and choose providers and models at the top of the sidebar. The wordmark, input border and activity indicator follow the CLI.

## v1.25.11

The first launch highlights missing updates from the previous four releases. Small terminals and terminals without color get a short reminder. Use `/whats-new` in chat or run `apicode whats-new` offline for the last five releases. Add a version such as `1.25.9` for its details. Release checks verify that the CLI and both changelogs cover the current version.

## v1.25.10

Claude uses streaming for long replies and context summaries, preserving the output limit. Fixed cancellation for Claude and OpenAI Chat and stopped incomplete streamed tool requests from running.

## v1.25.9

Drag the slider to Ultra or click ∞ for Persistent. In the CLI, use `/think 6` or `/think 7`. Both request max when supported. Persistent allows up to ten continuations and four verification reminders by default, respecting configured limits and approvals. Click `/mod` to switch modes.

## v1.25.8

The sidebar gained a reasoning slider, provider model search, slash commands and file completion. Queue a follow-up with Enter or use `/steer` to change direction.

## v1.25.7

Chat from the VS Code sidebar, attach a selection, review changes and resume conversations. Windows sandbox access is more narrowly scoped. Use `/progress` to review uncertain command results.

## v1.25.6

Tool groups now expand in two steps. Click `run N shell…`, then select a tool for arguments, output and patch review. Task progress links requirements to changes and checks. Recovery blocks uncertain external actions until reconciliation.

Added repository-aware planning, cross-file search, retrieval and paired project benchmarks, three-viewport form journeys, VS Code selection review, and offline extension verification and upgrades.

## v1.25.4

The options in `/think`, `/mod` and `/update` now align with the left edge of the progress bar. Click targets follow the options, and adjacent options no longer stay highlighted after the transition.

## v1.25.3

Use `/update` in the interactive terminal to check, install or change update preferences. An orange version notice appears beside session totals. Automatic installation is opt-in.

## v1.25.2

Use `/history` to inspect, restore or continue interrupted tasks. Removed the separate task recovery shortcut.

## v1.25.1

Adds task planning and checkpoint recovery, dependency and test maps, responsive browser checks with optional screenshots, and interactive questions. Use `/steer` for active work and `/queue` to inspect future turns.

## v1.25.0

Track checks independently, report incomplete tasks to CI, and inspect context usage with `/context`. All five agent roles share the chosen model. Added Qwen, GLM and Kimi profiles, API parameter compatibility retries and a 50-case repository benchmark.

## v1.22.2 Keep timeout timers referenced for Node 22

- **Timeout timers are no longer `unref()`'d**: the `withTimeout` used by `doctor --ping`, the stream idle timeout and sub-agent timeouts were unreferenced, so when nothing else kept the event loop alive while awaiting them (Node 22 `node:test`, embedded SDK usage, hung promises without handles) the loop exited early and the timeout never fired, leaving awaited promises unsettled (tests cancelled). They are now ref'd and cleaned up via `dispose()` / `clearTimeout`; the Node 22 / 24 CI matrix passes

## v1.22.1 Dependency security fix

- **Bumped `axios` to `^1.23.0`**: fixes GHSA-6746-99mh-37fc (prototype-polluted unsubscribe causing an uncaught exception in fetch signal cleanup, affects 1.7.6–1.20.0); `npm audit` reports 0 vulnerabilities

## v1.22.0 Multi-agent orchestration · Verified edit loop · SQLite state store · Unified adapter layer

- **State storage unified into SQLite (WAL)**: new `src/state-store.js` stores sessions, usage records, background sub-agent jobs, checkpoint metadata and key-value state in `<data dir>/state.db` (`node:sqlite`, WAL + `busy_timeout` + `BEGIN IMMEDIATE` + busy retry), eliminating multi-window write conflicts; Node 20/22 without `node:sqlite` fall back to the existing JSON files, and legacy JSON is imported on first open
- **Unified ProviderAdapter**: new `src/provider-adapters.js` extracts the shared OpenAI Chat / Anthropic / Responses loop concerns (retry, timeout, diagnostics, cache breakpoints, usage normalization, tool batch execution); `agent-runners.js` keeps only protocol differences so the three paths no longer drift apart
- **Write sub-agents isolated in git worktrees by default**: `task` gains `isolation: "auto" | "worktree" | "none"` (config `subagentWorktree`). Read-only research shares the workspace; parallel sub-agents that edit files automatically run in their own worktree (branch `apicode/wt-*`), commit a clean diff, and the main agent accepts or discards it via the `worktree` tool (`list / diff / accept / discard`)
- **Deterministic workflow orchestration**: new `run_workflow` tool and `apicode workflow list|run <name> [--var k=v]` define fixed pipelines in `.apicode/workflows/*.json|js` (`command` / `prompt` / `fanout` / `foreach` / `aggregate` / `gate`), e.g. fan-out review → aggregate & dedupe → fix each in worktrees → full test gate
- **Structured long-task state handoff + acceptance gate**: new `src/task-state.js` keeps original goal, changed files, passed / failed tests and builds, and todos in a structured state block that survives compaction and phase changes; before finishing, an acceptance gate blocks completion when the latest test / build failed or files changed after the last pass (nudge first, then attach an unverified warning). Disable with `acceptanceGate: false`
- **Resident LSP feedback**: new `src/lsp-session.js` keeps TS / Pyright / gopls / rust-analyzer servers alive per project and pulls fresh diagnostics after every `edit_file` via `didChange`, attached directly to the tool result; falls back to one-shot diagnostics when no server is available
- **Cross-file impact notice**: new `src/impact.js` detects changed exports / signatures and appends a concise list of call sites in other files (`【影响面】`) via `findReferences`; disable with `autoImpact: false`
- **Model-family prompt tuning + failure self-correction**: new `src/model-family.js` classifies Claude / GPT / DeepSeek from the model name / protocol (generic for others) and appends a concise family-specific tuning paragraph to the system prompt (before the style block, cache-stable). Failure self-correction covers four cases: malformed tool-argument JSON is no longer executed with empty args — a family-tailored correction is returned instead; empty / thinking-only replies and truncated tool calls get family-specific continuation nudges; repeated identical tool calls (same name and args) trigger a `【自纠偏】` hint once they reach the family threshold (DeepSeek 2, Claude / GPT 3). Disable with `familyTuning` / `familyCorrection` (or `APICODE_FAMILY_TUNING=0` / `APICODE_FAMILY_CORRECTION=0`)
- **Layered verification loop**: new `src/affected-tests.js` runs only affected tests after each edit (`node --test` / `vitest` / `jest`, sub-second feedback) and records the result in task state; new `src/frontend-check.js` opens the page in a headless browser after frontend edits and reports Console errors, uncaught exceptions and blank pages; full build / tests remain the final gate. Configure with `affectedTests: false` / `frontendCheck: false` / `frontendUrl`

## v1.21.0 Transparent diagnostics · On-demand lazy tools · Unified data directory

- **Transparent diagnostics**: new `src/doctor.js` with `apicode doctor [--ping] [--json]` and the in-session `/doctor [ping]` command. The Agent keeps the last 50 turn snapshots: requested model vs the model actually returned (`match` / alias / swapped), thinking level and per-turn thinking tokens (including Anthropic `output_tokens_details.thinking_tokens` and Responses `reasoning_tokens`), cache hit rate and compaction count; the report shows first-turn fixed token overhead and sandbox / MCP / browser readiness. `--ping` sends a minimal probe to measure latency and supports OpenAI Chat, Anthropic and Responses protocols
- **On-demand lazy tools**: the default tool profile changes from `core` to `lazy` — only Core-9 plus one lightweight `search_tools` are exposed on the first turn. The model unlocks Git, browser, vector index and other extension tools by keyword / group / name; unlocked tools are appended to the end of the tool list without rewriting the system prompt prefix (so the prompt cache stays intact) and respect sub-agent `allowedTools` whitelists and `permissions.deny`. `core` and `full` are unchanged
- **Unified data directory**: new `src/paths.js`; all hard-coded `.api-usage-tracker` paths now go through `dataDir()` / `dataPath()` / `cacheDir()` / `configFile()` (resolved on every call, `APICODE_HOME` for test isolation). Precedence: `APICODE_HOME` → `~/.apicode` (non-empty) → legacy `~/.api-usage-tracker` → default `~/.apicode`. New `apicode migrate-home [--dry-run] [--force] [--keep-legacy] [--json]`: copy → verify → rename the legacy directory to a backup (`.api-usage-tracker.migrated-<timestamp>`)
- **README and comparison doc**: the README no longer positions itself as “Claude Code–like” and leads with zero black box / no silent downgrades, ultra-low first-turn token cost, frictionless use with any model or relay, and first-class Windows support; `docs/comparison.md` adds reproducible measurements from `scripts/bench-core.js` (first-turn input tokens, edit accuracy, cost and latency)

## v1.20.10 Security and reliability fixes (sandbox / permissions / prompt / edit matching)

- **Linux sandbox offline by default**: fixed bwrap wrapping allowing network when `allowNetwork` was not passed; `--unshare-net` is now skipped only when explicitly enabled
- **Permission rules**: `*` in command rules now matches across `/` (`deny:run_shell(rm -rf*)` blocks `rm -rf /tmp`, and remembered `run_shell(git status*)` matches commands with path arguments); `batch_edit` allow rules now require every file in the batch to match; `persistRule` no longer overwrites the config when reading / parsing fails (preventing API keys from being wiped)
- **Windows dangerous commands**: fixed `del / rd` patterns falsely matching normal paths and being bypassed by reordered flags or uppercase switches
- **System prompt**: now only mentions tools that are actually enabled; the default core profile no longer tells the model to call `batch_edit / run_build / run_tests / code_review / ast_edit / web_search / remember / git_*`
- **Loop protection**: `maxEmptyRetries` defaults to 3 and `maxAutoContinue` to 5, preventing unbounded retries on empty / truncated responses
- **OpenAI compatibility**: text emitted before tool calls is preserved in the assistant message `content` instead of being cleared
- **Edit matching**: fixed indentation loss when a single-line `oldStr` fuzzy match is replaced with multiple lines, and `replaceLines` inserting a blank line instead of deleting lines when `newText` is empty

## v1.20.9 Fix task list panel covering conversation content

- **Task list panel**: the panel now occupies its own rows at the bottom and the transcript viewport shrinks to make room, so the latest conversation is no longer covered; scroll limits, PgUp / PgDn and clickable-row mapping use the reduced viewport; clicking the panel no longer falls through to folded reasoning / tool-call rows underneath (which previously looked like click-to-expand / click-to-collapse)
- **CI**: pinned the macOS test runner to `macos-15` so jobs are no longer cancelled after waiting in the `macos-latest` queue

## v1.20.8 Fix `apicode update` opening the interactive UI

- **`apicode update`**: fixed the update check falling through into the REPL instead of exiting; failures now also exit cleanly with an error message

## v1.20.7 Leaner architecture & UX (tool profiles / notify-only updates / core success benchmarks)

- **Cleanup & slimmer dependencies**: removed legacy UI files (`repl-ui.js`, `repl-scroll-ui.js`, `repl-engine.js`, `splash.js`, `splash-voice.js`) and unused `blessed` / `blessed-contrib` / `commander` / `http-proxy` dependencies; terminal UI now uses `terminal-kit` only
- **Fewer tools by default**: the model sees only 9 core tools (read / write / edit / search / shell / sub-agent); browser, voice, computer control, Git, web search and more are opt-in via `toolProfile: "full"` or `enabledTools`, while MCP and plugin tools are always available
- **Splitting large files + gradual TypeScript**: `tools-extra.js` split into schemas / browser-computer / runtime modules; new `tsconfig.json` (`allowJs` + `checkJs`, no build step) and `npm run typecheck`
- **Core success rate**: `edit_file` now uses `applyEdit` — fixes CRLF files matching but not replacing, aligns fuzzy-match indentation line by line and guards identifier boundaries; Anthropic cache breakpoints land on the last non-thinking block; new `npm run bench` (19 real open-source-style edit cases + multi-turn cache prefix stability)
- **Open-source trust**: startup only checks and notifies (`apicode update` for manual updates); no silent background downloads or installs
- **One-screen README**: trimmed to 47 lines with a 15-second demo GIF (`docs/demo.gif`); all details live in `docs/`
- **Security & reliability**: bumped `lodash` to 4.18.1 (`npm audit` reports 0 vulnerabilities) and added `.gitattributes` to enforce LF line endings; fixed a Windows AppContainer race where concurrent `icacls` grants could drop each other's ACEs; CI now reports failing tests as annotations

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

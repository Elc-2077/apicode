# api-code-cli

**AI coding assistant CLI** — a Claude Code–style terminal agent: read/write files, search code, run commands, with OpenAI / Anthropic / DeepSeek and more. Current version **v1.25.11** · [中文](README.md)

## New in 1.25.11

The first launch after updating highlights the missing notes from 1.25.7 through 1.25.10. Type `/whats-new` in chat or run `apicode whats-new` in a terminal for the last five releases. Run `apicode whats-new 1.25.9` for one release. The notes work offline without a configured model.

To update a global install, run `npm update -g api-code-cli`. Users of the 1.25.9 or 1.25.10 sidebar can keep the extension and reload the VS Code window after updating the CLI.

[Download the VS Code extension](https://github.com/Elc-2077/apicode/releases/download/v1.25.11/apicode-selection-1.25.11.vsix). Drag the slider from Low to Ultra or select ∞ for Persistent. The power button turns reasoning off. Choose a mode with `/mod` or the mode button.

Use `/think ultra` or `/think persistent` in the terminal or sidebar. The non-interactive CLI also accepts `--think persistent`. Both levels request max effort where supported. Chat and Responses can fall back to xhigh and high. Anthropic uses adaptive thinking with a bounded budget for older endpoints. Fallbacks are reported and keep the same model.

Persistent allows up to ten continuations after an output length cutoff and four reminders for unmet acceptance conditions by default. Explicit `maxAutoContinue` and `acceptanceGateMaxNudges` settings take precedence. Normal completion, interrupts, tool permissions and cost caps still apply. These settings may consume more usage.

In the default interactive terminal, use `/map login` to trace dependencies and `/progress` to inspect a plan. Enter queues a new turn. `/steer keep the public API` updates the active task. Use `/history` to inspect progress, restore a conversation or continue interrupted work. Resume queued turns separately with `/queue run`. Responsive checks report layout issues at three widths. Screenshots are opt-in and require a vision-capable model.

[![npm version](https://img.shields.io/npm/v/api-code-cli.svg)](https://www.npmjs.com/package/api-code-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

![apicode demo](docs/demo.gif)

Use `/model` to change the model for all roles. Check `/context` for a breakdown and `/agents` for role definitions. Run `apicode bench --repo` for a deterministic 50-case replay. Only `--live` sends benchmark code to a configured provider and may incur charges.

## New in 1.25.6

- In the interactive terminal, click `run N shell…` to list tools. Click one tool to inspect its arguments, output and patch. Pending calls and failures remain visible on the group.
- Use `/progress` for requirement evidence. After a disruption, verify the external effect and mark it with `/resolve 1 done` or `/resolve 1 retry`.
- `apicode bench --retrieval` checks multilingual lookup. `apicode bench --projects --compare` replays the same four project snapshots offline. Use `--live` only when you intend to call a model.
- `browser_flow` repeats a form journey at three widths. Use test data. The optional VS Code extension supports per-hunk review and undo. Try `apicode plugin search --bundled` and `apicode skill search --bundled` for the offline catalog.

## Install & Quick Start

```bash
npm install -g api-code-cli

apicode                          # first run: configure an API, then start chatting
apicode -p "explain this repo"   # non-interactive mode for scripts / CI / pipes
git diff | apicode -p "review these changes" --output-format json
```

Interactive sessions check npm about every 15 minutes. An orange version appears beside the session totals. In a session, type `/update` to check for updates, install now, or choose between notifications and automatic installation. In a terminal, run `apicode update` manually or opt into idle installation with `apicode autoupdate on`. Use `apicode autoupdate off` for notifications only, or `APICODE_NO_AUTO_UPDATE=1` to disable background checks. Config defaults to `~/.apicode/config.json`.

## Highlights

- **9 core tools by default**: read / write / edit / search / shell / sub-agent; browser, voice, computer control, Git and web tools are opt-in (`toolProfile: "full"` or `enabledTools`), MCP and plugins always available
- **Accurate edits**: `edit_file` falls back from exact → whitespace-fuzzy (indentation-aware, CRLF-safe) → line range; `batch_edit` applies atomically
- **Agent loop**: sub-agents (`task`), `todo_write`, plan mode, permission rules, sandbox, auto-backup + `/rollback`, context compaction, long-term memory
- **Prompt caching**: Anthropic cache breakpoints + OpenAI `prompt_cache_key` keep prefixes stable across turns
- **UI**: full-screen bottom input, `@` file completion, `/` command panel, inline diffs, Markdown highlighting
- **Plugin hub**: `apicode -hub` to browse / install / publish plugins and skills, with SHA-256 integrity + Ed25519 signature checks and a diff preview before install
- **Integrations**: `apicode -p`, `--output-format json|stream-json`, `--json-schema`, Node SDK, `apicode mcp-serve`, `apicode lsp`

## Common Commands

```bash
apicode update               # update to latest (verified SRI / provenance install)
apicode -hub                 # plugin marketplace hub
apicode pr-fix [PR number]   # auto-fix failing CI checks and PR review comments
apicode mcp-serve            # expose apicode as an MCP server
```

## Docs

[Commands](docs/commands.md) · [Tools](docs/tools.md) · [Features](docs/features.md) · [Configuration](docs/configuration.md) · [Security](docs/security.md) · [Advanced](docs/advanced.md) · [Images](docs/images.md) · [Changelog](docs/changelog.en.md) · [Development](docs/development.md) · [Comparison](docs/comparison.md) · [Plugin marketplace](marketplace/README.md) · [Contributing](CONTRIBUTING.md)

## License

MIT License · see [LICENSE](LICENSE) · Issues: [GitHub Issues](https://github.com/Elc-2077/apicode/issues)

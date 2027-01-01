# claude-optmem

[OptMem](https://github.com/VictorTaelin/OptMem) permanent memory for Claude Code. It shares the same memory stores and byte-identical `memo.ts` engine as [pi-optmem](https://github.com/krzyzanowskim/pi-optmem): install either or both, and memories saved in one are recalled in the other.

Installing this plugin is the whole setup. `memo.ts` is bundled, stores create themselves on first use, and you don't need Python, PATH edits, or CLAUDE.md changes.

## Requirements

- Node.js 22.18+ or 23.6+ (Node 23.0–23.5 predate default TypeScript stripping). Check with `node --version`.
- Claude Code >= 2.1.358 (uses `--safe-mode` and exec-form hook `args`).

## Install

From GitHub:

```bash
claude plugin marketplace add krzyzanowskim/claude-optmem
claude plugin install optmem@optmem
```

From a local checkout:

```bash
claude plugin marketplace add ~/Devel/claude-optmem
claude plugin install optmem@optmem
```

To try it in one session without installing:

```bash
claude --plugin-dir ~/Devel/claude-optmem
```

Start a new Claude Code session after installing so the hooks and MCP server load.

## Claude Desktop

[Anthropic's plugin support matrix](https://claude.com/docs/plugins/platform-support#compare-component-support-by-app) decides what each Desktop surface loads:

| Surface | Support |
|---|---|
| Code tab (Claude Code) | Full plugin: hooks, `memo` tool, and `/optmem:optmem`. Entrypoint is `claude-desktop`, which this plugin treats as interactive, so background jobs run. |
| Chat tab | Ignores plugin hooks and local plugin MCP servers. Run `src/mcp-server.ts` as a standalone MCP server (below) if you want `memo` in Chat. |
| Cowork tab | Anthropic's docs say local Cowork sessions load hooks and local MCP servers, but `~/.optmem` path sharing depends on Cowork's execution environment. Code tab is the tested path. |

### Code tab

Desktop's local Code sessions and the terminal read the same `~/.claude` settings files. Run the install commands in `## Install` from a shell with user scope, or add the marketplace once with `claude plugin marketplace add krzyzanowskim/claude-optmem` and install from Desktop. In Desktop, click `+` next to the prompt box, pick Add plugins (or Plugins → Browse plugins), find optmem, and choose User scope.

Start a new local Code session afterwards. Open sessions connect the new MCP server right away, but `SessionStart` hooks that inject memory only run when a session starts. Local installs don't reach cloud sessions.

### Chat tab (`memo` tool only)

To use `memo` in plain Chat, add this entry to `"mcpServers"` in `claude_desktop_config.json` (Desktop **Settings → Developer → Edit Config**, or `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS). Keep your other entries.

```json
"memo": {
  "command": "/absolute/path/to/node",
  "args": ["/absolute/path/to/claude-optmem/src/mcp-server.ts"],
  "env": {
    "CLAUDE_CODE_ENTRYPOINT": "print"
  }
}
```

1. Point `"command"` at a Node >= 22.18 binary (`which node`) and `"args"` at `src/mcp-server.ts` in your checkout. Use absolute paths, since Desktop doesn't inherit your shell's `PATH`.
2. Leave `"CLAUDE_CODE_ENTRYPOINT": "print"` in `env`. Without hooks running a background compressor, this makes `memo note` and `memo wake` return `nap` tasks to Claude instead of hiding them.
3. Quit and reopen Desktop (`⌘Q` on macOS).

Chat gets no startup memory snapshot and no auto-note. Ask Claude to use `memo` to recall or save facts, and pass `scope: "global"`. A project scope in Chat resolves from `CLAUDE_PROJECT_DIR` (or the server's working directory). To pin Chat's project store to one repo, add `"CLAUDE_PROJECT_DIR": "/path/to/repo"` to `env`.

## What you get

- **Global store** (`~/.optmem/memory`, or `$MEMORY_DIR`): your preferences and cross-project facts, loaded everywhere.
- **Project store** (`~/.optmem/projects/<slug>-<hash>`, keyed by git root): facts about one project, loaded only there.

A `SessionStart` hook injects both stores on startup, resume, `/clear`, and compaction within a ~7 KB budget, split fairly between them. Lines that don't fit are left out with a pointer to load them with the `memo` tool's `wake` command. No snapshot files are written outside the stores, so `delete` never leaves stale copies behind.

Pi and Claude Code share these store directories safely through store locks and guarded summary checks. Background switches are configured separately in each tool.

The plugin adds:

- `memo` MCP tool: `note`, `supersede`, `delete`, `recall` (regex), `search` (ranked keywords), `nap`, `zoom`, and `wake`, with `scope: "project"` (default) or `"global"`.
- Auto-note: after a substantive exchange, a background worker saves at most one durable fact to the right store.
- Auto-compress: pending memory compressions run in the background instead of interrupting you with `nap` tasks.

The slash command is `/optmem:optmem` (Claude Code namespaces plugin commands, so it isn't `/optmem`):

- `/optmem:optmem` shows store paths, sizes, switches, background backoff and errors, and IDs of recent auto-notes (never their text).
- `/optmem:optmem recall <regex>` searches both stores.
- `/optmem:optmem config [global] [NAME=VALUE …]` shows or changes store sizes like `WAKE_LINES`.

## Settings

| Plugin option | `/optmem:optmem` | Default |
|---|---|---|
| `autoNote` | `autonote on\|off` | on |
| `autoNap` | `autonap on\|off` | on |
| `model` | `model <alias-or-id>\|default` | `haiku` |

Set defaults with `/plugin` or `claude plugin configure optmem`, and overrides with `/optmem:optmem`, which writes `~/.optmem/claude-settings.json`. If that file contains invalid JSON, auto-note and auto-compress turn off until you fix or delete it; settings commands won't overwrite a broken file.

`/optmem:optmem` passes arguments through a quoted heredoc so `|`, `$`, quotes, and backticks in regexes are never run by the shell. Its permission rule pre-approves only `node "${CLAUDE_PLUGIN_ROOT}/src/optmem-cli.ts"`, and passes `--project-cwd=${CLAUDE_PROJECT_DIR}` so `config` targets the session's project store even after Claude `cd`s into a subdirectory.

## Background jobs and safety

- The `Stop` hook spawns a detached worker and returns immediately, so it never blocks your turn.
- Workers run `claude -p --safe-mode --no-session-persistence --model <model> --tools ""`. `--safe-mode` turns off hooks, plugins, MCP, and CLAUDE.md inside the helper so it can't recurse, while keeping your OAuth login (`--bare` loses that login). `--tools ""` gives the helper no tools. Each model call has a 120-second timeout; override it in milliseconds with `CLAUDE_OPTMEM_MODEL_TIMEOUT_MS` (keep it under 180000, the compression lock's TTL).
- If `claude` isn't on the hook's `PATH`, set `CLAUDE_OPTMEM_CLAUDE_BIN` to its absolute path before launching Claude Code.
- Only one compression runs at a time, and it never blocks auto-note. Summaries are submitted with `memo.ts`'s `napGuarded`, which checks inside the store lock that the block hasn't changed since the model read it. If you edited or superseded a memory while the model worked, that summary is discarded.
- Failed compressions back off exponentially per store (1 minute up to 30 minutes). Backoff resets when a compression succeeds, when you change `model` or re-enable a switch, or when you submit a summary with `memo nap`. A failing global store doesn't block project compression.
- When auto-compress is off or a store's background compression is failing, hooks hand pending compressions to the agent instead (once per block range), and `memo note` includes the `nap` task. While background compression is healthy, `note` and `wake` leave those tasks out.
- In headless sessions (`claude -p` and `sdk-*` entrypoints), memory snapshots are still injected and compressions are handed to the agent, but no background model calls run.
- If a store fails to load or the state directory isn't writable, hooks warn via `systemMessage` without hiding the healthy store.

## Good to know

- `memo` failures the agent handles itself are hidden from the transcript; `ctrl+o` shows them. Errors you need to fix, such as a broken `config` or a locked store, stay visible.
- These stores use pi-optmem's TypeScript `memo.ts` layout, not Python OptMem's. Don't point the Python `memo` CLI at them.
- Keep `memo.ts` byte-identical to `pi-optmem/memo.ts` when changing the engine.

## Development

```bash
node --test memo.test.ts test/*.test.ts
claude plugin validate .
```

Tests use temporary `HOME` and store directories plus a fake `claude` binary (`test/fixtures/fake-claude.mjs`), so they never touch your real `~/.optmem` stores.

## License

Original adapter code and tests are MIT; see `LICENSE`. `memo.ts` carries no license from upstream OptMem and is included with attribution to Victor Taelin.

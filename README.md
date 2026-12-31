# claude-optmem

[OptMem](https://github.com/VictorTaelin/OptMem) permanent memory for **Claude Code**, sharing the same memory stores and byte-identical `memo.ts` engine as [pi-optmem](https://github.com/krzyzanowskim/pi-optmem). Both work together side by side on the same projects: memories saved in Pi are recalled in Claude Code and vice versa.

Installing this plugin is the whole setup: `memo.ts` is bundled, stores self-initialize on first use, and no Python, PATH edits, or CLAUDE.md changes are needed.

## Requirements

- **Node.js >= 22.18 (or >= 23.6 on Node 23; Node 23.0–23.5 predate default type stripping)** — runs TypeScript directly (check with `node --version`).
- **Claude Code >= 2.1.358** (tested on 2.1.358; relies on `--safe-mode` and exec-form plugin hook `args`).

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

Try it in one session without installing:

```bash
claude --plugin-dir ~/Devel/claude-optmem
```

Start a new Claude Code session after installing so the hooks and MCP server load.

## What you get

Two memory stores so projects don't mix:

- **Global** (`~/.optmem/memory`, or `$MEMORY_DIR` if set): user preferences and cross-project facts, loaded everywhere.
- **Project** (`~/.optmem/projects/<slug>-<hash>`, scoped to the git root): project-specific facts, loaded only in that project.

Both snapshots are injected into context on session start, resume, clear, and compaction via a `SessionStart` hook. Installing [pi-optmem](https://github.com/krzyzanowskim/pi-optmem#install) in Pi alongside this plugin lets you use Pi and Claude Code in the same repo at the same time: both tools share these exact store directories and coordinate writes with `memo.ts` store locks and atomic `napGuarded` summary checks. Background auto-note/compress switches are configured separately per tool, while the memory stores themselves are fully shared.

- **`memo` MCP tool** — the agent records (`note`), replaces (`supersede`), erases (`delete`), searches (`recall` by regex, `search` by keywords), compresses (`nap`), and navigates (`zoom`, `wake`) either store with a `scope` argument (`"project"` default, `"global"` for cross-project facts).
- **Auto-note** — after a turn with a substantive user exchange, a detached background worker distills at most one durable fact into the right store.
- **Auto-compress** — pending memory-tree compressions run in that background worker so you aren't interrupted with `nap` tasks.
- **`/optmem:optmem` command** — status and switches, plus `recall` and `config`.

## Settings

| Plugin option | `/optmem:optmem` | Default |
|---|---|---|
| `autoNote` | `autonote on\|off` | on |
| `autoNap` | `autonap on\|off` | on |
| `model` | `model <alias-or-id>\|default` | `haiku` |

Plugin defaults can be set with `/plugin` or `claude plugin configure optmem` (delivered to hooks as `CLAUDE_PLUGIN_OPTION_*` env vars, which hooks cache for `/optmem:optmem` and CLI-spawned workers whose Bash environment may not carry them). `/optmem:optmem` overrides them in `~/.optmem/claude-settings.json`. If that file is invalid JSON, auto-note and auto-compress fail safe to **off** (status warns about the file) and settings commands refuse to overwrite it until you fix or remove it.

`/optmem:optmem` arguments are passed to the CLI through a quoted heredoc, so regexes containing `|`, `$`, quotes, backticks, or globs are never shell-interpreted. Its permission rule pre-approves only the exact `optmem-cli.ts` invocation (`Bash(node "${CLAUDE_PLUGIN_ROOT}/src/optmem-cli.ts" *)`), and passes `--project-cwd=${CLAUDE_PROJECT_DIR}` so `config` always edits the session project store even after `cd` into a nested repo.

The hook fills a ~7 KB inline budget with each store's newest memory lines, giving each store a fair share and redistributing unused share to stores with older lines left (small stores inline in full and an oversized store does not drop to 0 injected lines when budget allows). Any older lines that do not fit are omitted with a pointer to load them live via the `memo` tool's `wake` command with that store's `scope` (following pagination until "You are awake."). While background auto-compress is healthy, `memo wake` and `memo note` outputs also omit trailing compression tasks. No memory snapshot files are written to disk, so `delete` never leaves stale copies in plugin files.

Claude Code namespaces plugin commands as `<plugin>:<command>`, so the slash command is `/optmem:optmem` (not bare `/optmem`).

Other `/optmem:optmem` forms:

- `/optmem:optmem` — store paths, sizes, switches, background failure/backoff details, and recent auto-note IDs (never note text).
- `/optmem:optmem recall <regex>` — regex search across both stores.
- `/optmem:optmem config [global] [NAME=VALUE …]` — show or change store sizes (e.g. `WAKE_LINES=300`).

## How background jobs work (and why they are safe)

- The `Stop` hook never blocks your turn: it spawns a detached `node` worker and returns immediately.
- The worker calls `claude -p --safe-mode --no-session-persistence --model <model> --tools ""` with the prompt on stdin. `--safe-mode` disables hooks, plugins, MCP, and CLAUDE.md inside the helper call so it cannot recurse — while keeping your existing OAuth/keychain credentials (unlike `--bare`). `--tools ""` gives the helper no tools. Each helper call has a 120-second hard timeout (`killSignal: "SIGKILL"`, override milliseconds via `CLAUDE_OPTMEM_MODEL_TIMEOUT_MS`; keep it under 180000 so the compression run lock cannot expire mid-call). If `claude` is not on the hook's `PATH`, set `CLAUDE_OPTMEM_CLAUDE_BIN` to the executable path used for background helpers (hooks must inherit that env var, or set it via user environment before launching Claude Code).
- Auto-note and auto-compress are decoupled so a compression never blocks a note. Only compression takes the non-blocking `worker.run.lock` directory lock (`mkdir`/`rmdir` with 180-second mtime TTL refreshed between model calls; each model call has a 120-second timeout); if another compressor holds it, compression waits for a later trigger while notes still run immediately. A short `state.lock` mutex (60s TTL, bounded acquire timeout that throws rather than running unlocked; hooks hold it at most once per hook) serializes millisecond state/session updates. Auto-note markers advance atomically before the model call and `memo.ts` locks store writes.
- Auto-note tracks the last processed transcript entry UUID per session (entries ending in `/exit` or tool results still work as positions). SessionStart on `startup`, `resume`, `clear`, and `compact` resets the marker to the current transcript end so pre-session history is never re-distilled. Short turns under 80 characters keep their marker so they accumulate into a later turn rather than being dropped. Active-branch transcripts follow `parentUuid` links. If a rewind moves the marker off the active branch, the worker walks back to the nearest shared ancestor and distills only exchanges after it (new turns included, pre-rewind history not re-sent). Session state files are pruned by age (30 days), never by session count.
- Compression backoff is tracked **per store** (keyed by store directory) with exponential backoff (1 minute up to 30 minutes); a failing global store never blocks project compression, and changing `model` or re-enabling a switch resets backoffs.
- When auto-compress is off **or** a store's background compression has recorded failures (until a compression succeeds or a summary is submitted via `memo`), the due compression is handed to the agent once per block range via session start and `UserPromptSubmit` hooks, and `memo note` returns the full compression task instead of stripping it. While background compression is healthy, `memo note` returns just the short confirmation.
- Store load/init failures emit a `systemMessage` and a context warning without hiding the healthy store. Unscoped `recall`/`search` return healthy store results plus a per-store error note. If the plugin state directory is unwritable, compression still runs (protected by `memo.ts` store locks), status warns `state directory not writable`, and the session-start hook reports it via `systemMessage` and hands due compressions to the agent. `/optmem:optmem status` shows note and per-store compression backoff times and last error messages.

## Good to know

- These stores match `pi-optmem`'s TypeScript `memo.ts`, **not** Python OptMem's layout. Don't point the Python `memo` CLI at them.
- Like pi-optmem, background auto-note and auto-compress are disabled in headless sessions (`CLAUDE_CODE_ENTRYPOINT` starting with `sdk` or equal to `print`) and run for other entrypoints (interactive `cli` or unset). In headless `claude -p` and SDK sessions snapshots are still injected and due compressions are handed to the agent via hooks, but no background model calls or workers are spawned. Background helper calls always set `CLAUDE_OPTMEM_WORKER=1` and run with `--safe-mode` and `killSignal: "SIGKILL"` so they cannot recurse or overrun their timeout.
- `memo.ts` carries no license from upstream OptMem; it is included with attribution to Victor Taelin. See `LICENSE`.

## Development

```bash
node --test memo.test.ts test/*.test.ts   # direct node test runner (no npm network check)
claude plugin validate .
```

Tests run `memo.test.ts` (including atomic `napGuarded` concurrency and stale-content tests, shared byte-for-byte with `pi-optmem`) plus adapter tests using temp `HOME` directories and a shared fake `claude` fixture binary. They never touch your real `~/.optmem` stores.

## License

Original adapter code and tests are MIT; see `LICENSE`. `memo.ts` is excluded from the MIT grant, as explained there.

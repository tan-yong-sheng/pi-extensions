# Extensions Dependency Map

Which files need which external dependencies, where to get them (GitHub URL), and how to install them.
All paths are relative to this directory (`~/.pi/agent/extensions`).

## Quick reference

| File / directory | External dependency | Source (GitHub) | Install |
|---|---|---|---|
| `task-orchestrator/` | `pueue` + `pueued` (plus `git` for worktree paths) | https://github.com/Nukesor/pueue | `brew install pueue` |
| `dcg-guard.ts` | `dcg` CLI | https://github.com/Dicklesworthstone/destructive_command_guard | `brew install dicklesworthstone/tap/dcg` |
| `secret-guard/` | `betterleaks` CLI | https://github.com/betterleaks/betterleaks | `brew install betterleaks` or `go install github.com/betterleaks/betterleaks@latest` |
| `git-trunk-commit-guard.ts`, `git-branch-move-guard.ts`, `dirty-repo-guard.ts`, `pr-size-guard.ts` | `git` | https://github.com/git/git | System tool; already present |
| `pr-size-guard.ts` | `gh` (optional — resolves an existing PR's base) | https://github.com/cli/cli | Optional. `brew install gh`; without it a stacked PR's real base is undiscoverable, so set `PI_PR_SIZE_BASE` or `git config branch.<branch>.piPrBase <parent>`. |
| `__tests__/pr-size-guard.oracle.test.ts` | `bash` (test-only — the oracle asks the shell which directory a push runs in) | https://www.gnu.org/software/bash/ | System tool; the test skips itself when `bash` is absent. |
| `herdr-agent-state.ts` | None — talks to the Herdr runtime over `$HERDR_SOCKET_PATH` | — | Managed by `herdr` (reinstall/update of the integration overwrites this file) |
| `nono-sandbox.ts` | None — the nono security-sandbox integration | https://registry.nono.sh/packages/nolabs-ai/pi | Managed by `nono` (reinstall/update of the integration overwrites this file) |
| `orca-agent-status.ts`, `orca-prefill.ts`, `orca-titlebar-spinner.ts` | None (managed by Orca runtime) | — | Installed/managed by Orca IDE (`@orca-managed-pi-extension`) |
| `vision-proxy_read.ts` | `vp` CLI (vision-proxy) | Local project (no public repo): `[REDACTED-HOME]/Documents/Coding/vision-proxy` | Build the project; regenerate this file with `vp integration install pi` |
| `rtk.ts` | `rtk` CLI | https://github.com/rtk-ai/rtk | `rtk init --agent pi` regenerates this file; `brew install rtk` puts the binary on PATH. Managed by rtk — do not hand-edit, the rewrite rules live in its Rust registry. |
| `ai-memory-pi.ts` | `git` — reads the repo identity (common dir, remotes) to scope the memory project | https://github.com/akitaonrails/ai-memory | Managed by ai-memory — `ai-memory install-hooks --agent pi --apply` regenerates this file; `brew install akitaonrails/tap/ai-memory` provides the CLI and the server. Do not hand-edit. |
| `bash-timeout.ts`, `protected-paths.ts`, `pi-perf.ts`, `sdk-presence.ts`, `sleep-guard.ts`, `scheduler.ts`, `lib/` | None | — | — |

## Notes on how binaries are found

- Most extensions resolve their binary lazily via `lib/resolve-bin.ts` (`resolveExecutable`): an env-var override wins, then known bin directories (`~/.local/bin`, `~/bin`, Homebrew paths, …), then `PATH` lookup. Every CLI dependency has an env-var override you can use to pin a custom location:

  | Binary | Env-var override |
  |---|---|
  | `pueue` / `pueued` | `BG_TASKS_PUEUE_BIN` / `BG_TASKS_PUEUED_BIN` |
  | `dcg` | `DCG_BIN` |
  | `betterleaks` | `BETTERLEAKS_BIN` |
  | `vp` | `VP_BIN` |
  | `gh` | `GH_BIN` |
  | `git` | `GIT_BIN` |

- `pr-size-guard.ts` treats `gh` as optional and never blocks a push. With no `gh` it warns once at `session_start` and falls back to the remote default branch, which is wrong for a stacked PR — that is what `PI_PR_SIZE_BASE` and `branch.<branch>.piPrBase` are for. Warnings go through `ctx.ui.notify` in the TUI/RPC and to stderr in print/json (where the UI is a no-op), the same split `secret-guard` uses, so a headless push still reports an oversized diff.

- `pr-size-guard.ts` resolves `git` through the same policy as every other CLI (`resolveExecutable`, so `GIT_BIN` wins over the known bin directories and `PATH`). A missing `git` is reported once at `session_start` — the guard cannot measure a diff without it — and the push is allowed either way.

- The `pr-size-guard` oracle test (`__tests__/pr-size-guard.oracle.test.ts`) compares the guard against a real `bash`, because the shell's own rules are the contract. It is a test-only dependency: the test skips itself when `bash` is absent, and the extension itself needs no shell.

- `task-orchestrator/subagents/subagent.ts` re-invokes the coding agent for subagents: it re-runs the current script with `process.execPath` and falls back to `pi` from `PATH` when running under a generic `node`/`bun` runtime — no extra install.
- `dcg-guard.ts` fails open if `dcg` is missing, so a broken install never wedges Pi.
- `secret-guard/` disables scanning with a warning if `betterleaks` is missing; it fails closed on prompts under TUI/RPC and fails open in headless modes. A missing binary is not cached, so installing it mid-session recovers on the next scan. Headless warnings are written to stderr — print/json modes bind a no-op UI, so `ctx.ui.notify` there discards them. Set `PI_SECRET_GUARD_STRICT=1` to withhold unscannable prompts and tool results in headless too (banner on stderr; the process exit code is still the host's, so CI must assert on stderr).
- The `betterleaks` child process gets an **allowlisted environment** (`PATH`, `HOME`, `TMPDIR`/`TEMP`/`TMP`, locale vars, and Windows `SystemRoot`/`ComSpec`) — not the parent environment, so no credential in Pi's env is visible to the scanner. Consequence to respect: anything else `betterleaks` needs shows up as a scan failure, which is `unavailable` and therefore fail-closed in the TUI. If scans start failing on a new platform, add the variable to `SCANNER_ENV_KEYS` in `secret-guard/src/core/scanner.ts` rather than passing the parent environment through; `secret-guard/__tests__/scanner-env.test.ts` runs the real binary with the stripped env to catch that.
- Orca- and Herdr-managed files (`orca-*.ts`, `herdr-agent-state.ts`) are overwritten by their tool on reinstall; do not edit by hand.
- `vision-proxy_read.ts` is generated by `vp integration install pi`; do not hand-edit.
- `ketch`, `ctx`, `fff-mcp`, and `codebase-memory-mcp` are no longer used by any extension here — they are wired up as MCP servers in `~/.pi/agent/mcp.json` instead.

## Shared platform dependency

All extensions import the Pi platform packages, which ship with Pi itself (no separate install). The authoritative list is `HOST_PACKAGES` in `lib/managed.ts` — it is the single source of truth for both the SDK gate and the drift watcher:

- `@earendil-works/pi-coding-agent` (extension API)
- `@earendil-works/pi-tui` (`Text` and friends, used by `task-orchestrator/`)
- `@earendil-works/pi-ai` (`StringEnum` and the `Message` / `AssistantMessage` types)
- `@earendil-works/pi-agent-core` (`AgentToolResult`, `ThinkingLevel`)
- `typebox` (tool parameter schemas, e.g. `task-orchestrator/subagents/subagent.ts`)

Do not copy this list into another file. Add a package to `HOST_PACKAGES` in `lib/managed.ts` and both the gate and the watcher pick it up; a second hand-maintained copy is how `dcg-guard.ts` drifted out of the exclusion set.

Install location of Pi: `npm i -g @earendil-works/pi-coding-agent` (already installed here under `node_modules` of the global npm prefix).

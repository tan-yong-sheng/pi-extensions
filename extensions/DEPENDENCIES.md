# Extensions Dependency Map

Which files need which external dependencies, where to get them (GitHub URL), and how to install them.
All paths are relative to this directory (`~/.pi/agent/extensions`).

> **The executable contract is `lib/binary-deps.ts`, not this file.**
> `lib/binary-deps.ts` holds the machine-readable version of everything below:
> the binary, the extensions that consume it, how severely its absence hurts,
> the install recipe per platform, and the SHA-256 pin of each release asset.
> `lib/doctor.ts` reports machine state against it; `lib/install-deps.ts`
> installs from it; `lib/binary-deps.test.ts` pins this file to it, so the
> two cannot drift. Edit `lib/binary-deps.ts` first, then this file.

## Severity

| severity | meaning | consequence when the binary is missing |
|---|---|---|
| `required` | the extension's protection or capability silently stops working | the extension does nothing, and nothing tells the user |
| `optional` | one feature degrades and the extension says so itself | a warning at `session_start`; the rest of the extension still works |
| `managed` | a third-party tool owns both the binary and the extension file | installing it here would fight that tool; we only report it |

`dcg` is the case that matters. `dcg-guard.ts` fails **open** by design — a
broken install must never wedge Pi — so on a machine without `dcg` every
destructive command runs unguarded and the user is never told. That is why
`dcg` is `required`, not `optional`.

## Quick reference

| File / directory | External dependency | Severity | Source (GitHub) | Install |
|---|---|---|---|---|
| `task-orchestrator/` | `pueue` + `pueued` (plus `git` for worktree paths) | `required` / `required` | https://github.com/Nukesor/pueue | `brew install pueue` on the hub; on a target without Homebrew, `bun run install-deps` (pinned GitHub release, sha256-verified) |
| `dcg-guard.ts` | `dcg` CLI | `required` | https://github.com/Dicklesworthstone/destructive_command_guard | `brew install dicklesworthstone/tap/dcg` on the hub; on a target, `bun run install-deps` |
| `git-trunk-commit-guard.ts`, `git-branch-move-guard.ts`, `dirty-repo-guard.ts`, `pr-size-guard.ts`, `push-divergence-guard.ts` | `git` | `required` | https://github.com/git/git | System tool; already present. `push-divergence-guard.ts` reports a missing `git` once at `session_start` (CODING_STANDARDS §3); the other guards in this row degrade by staying quiet. |
| `task-orchestrator/subagents/runner.ts` | `node` (>=22.19) or `bun` — runs the runner script for background subagents when the pi host is a compiled binary | `optional` | https://nodejs.org | System tool, usually already present. The host's own runtime is used when pi runs under node or bun; only a compiled pi binary needs one on `PATH`, and then the dispatch refuses with an actionable message if neither is found. A foreground subagent does not use the runner script and needs no runtime on `PATH`. This dependency is reported at dispatch time, not at `session_start`: the host's own runtime covers every normal pi install, so there is nothing to warn about until a dispatch actually needs one. |
| `pr-size-guard.ts` | `gh` (optional — resolves an existing PR's base) | `optional` | https://github.com/cli/cli | Optional. `brew install gh`; without it a stacked PR's real base is undiscoverable, so set `PI_PR_SIZE_BASE` or `git config branch.<branch>.piPrBase <parent>`. |
| `__tests__/pr-size-guard.oracle.test.ts` | `bash` (test-only — the oracle asks the shell which directory a push runs in) | test-only | https://www.gnu.org/software/bash/ | System tool; the test skips itself when `bash` is absent. |
| `herdr-agent-state.ts` | `herdr` CLI | `managed` | https://github.com/herdrdev/herdr | Managed by `herdr` (reinstall/update of the integration overwrites this file). Binary installable via `bun run install-deps --include-managed`, but the extension is inert without `HERDR_ENV=1` and `HERDR_SOCKET_PATH` — which only a herdr-hosted session sets. |
| `nono-sandbox.ts` | `nono` CLI | `managed` | https://github.com/nolabs-ai/nono | Managed by `nono` (reinstall/update of the integration overwrites this file). Installable via `bun run install-deps --include-managed` (a `.deb`, needs `sudo`), but the extension only activates under `NONO_CAP_FILE`, which the sandbox itself sets — installing the binary does not sandbox a session by itself. |
| `orca-agent-status.ts`, `orca-prefill.ts`, `orca-titlebar-spinner.ts` | None (managed by Orca runtime) | — | — | Installed/managed by Orca IDE (`@orca-managed-pi-extension`) |
| `rtk.ts` | `rtk` CLI | `managed` | https://github.com/rtk-ai/rtk | `rtk init --agent pi` regenerates this file; `brew install rtk` puts the binary on PATH. Managed by rtk — do not hand-edit, the rewrite rules live in its Rust registry. |
| `ai-memory-pi.ts` | `git` — reads the repo identity (common dir, remotes) to scope the memory project | `required` | https://github.com/akitaonrails/ai-memory | Managed by ai-memory — `ai-memory install-hooks --agent pi --apply` regenerates this file; `brew install akitaonrails/tap/ai-memory` provides the CLI and the server. Do not hand-edit. |
| `bash-timeout.ts`, `protected-paths.ts`, `pi-perf.ts`, `sdk-presence.ts`, `sleep-guard.ts`, `scheduler.ts`, `lib/` | None | — | — | — |

## Checking a machine

```sh
bun run doctor          # report what is present, and the impact of what is not
bun run doctor --json   # machine-readable
bun run doctor --all    # treat managed binaries as required too
```

`doctor` resolves each binary through the same `resolveExecutable` seam the
extensions use, so its answer matches runtime behaviour rather than guessing
at PATH rules. It exits non-zero when a `required` binary is missing.

```sh
bun run install-deps --dry-run   # what would be installed
bun run install-deps             # install the required ones
```

Every download is verified against the SHA-256 pinned in `lib/binary-deps.ts`
before it is placed on disk; a mismatch aborts that binary and leaves any
existing one alone.


## Notes on how binaries are found

- Most extensions resolve their binary lazily via `lib/resolve-bin.ts` (`resolveExecutable`): an env-var override wins, then known bin directories (`~/.local/bin`, `~/bin`, Homebrew paths, …), then `PATH` lookup. Most CLI dependencies have an env-var override you can use to pin a custom location:

  | Binary | Env-var override |
  |---|---|
  | `pueue` / `pueued` | `BG_TASKS_PUEUE_BIN` / `BG_TASKS_PUEUED_BIN` |
  | `dcg` | `DCG_BIN` |
  | `gh` | `GH_BIN` |
  | `git` | `GIT_BIN` |

  The `node` / `bun` runtime has no override: it is not one binary but two
  interchangeable ones, and the runtime resolver picks whichever it finds
  (preferring a `node` new enough to strip TypeScript, falling back to
  `bun`). Put the one you want on `PATH`.

- `pr-size-guard.ts` treats `gh` as optional and never blocks a push. With no `gh` it warns once at `session_start` and falls back to the remote default branch, which is wrong for a stacked PR — that is what `PI_PR_SIZE_BASE` and `branch.<branch>.piPrBase` are for. Warnings go through `ctx.ui.notify` in the TUI/RPC and to stderr in print/json (where the UI is a no-op), so a headless push still reports an oversized diff.

- `pr-size-guard.ts` resolves `git` through the same policy as every other CLI (`resolveExecutable`, so `GIT_BIN` wins over the known bin directories and `PATH`). A missing `git` is reported once at `session_start` — the guard cannot measure a diff without it — and the push is allowed either way.
- `push-divergence-guard.ts` resolves `git` the same way and likewise reports a missing `git` once at `session_start`. Without it every check fails open in silence; with it the guard stays quiet and the push is always allowed.

- The `pr-size-guard` oracle test (`__tests__/pr-size-guard.oracle.test.ts`) compares the guard against a real `bash`, because the shell's own rules are the contract. It is a test-only dependency: the test skips itself when `bash` is absent, and the extension itself needs no shell.

- `task-orchestrator/subagents/subagent.ts` re-invokes the coding agent for subagents: it re-runs the current script with `process.execPath` and falls back to `pi` from `PATH` when running under a generic `node`/`bun` runtime — no extra install.
- A **background** subagent runs `task-orchestrator/subagents/runner.ts` (the control-channel runner) under a JavaScript runtime, not under `pi`. The host's own `process.execPath` is used when it is `node` or `bun` — pi itself requires Node.js >=22.19, so that host is always able to strip the runner's types. A compiled `pi` binary cannot execute TypeScript, so the runtime is then resolved from `PATH`: `node` first, and only if it reports a version of at least 22.19, because an older `node` cannot strip types either and would fail inside the runner with the same opaque error this check removes. `bun` is the fallback when `node` is absent or too old, since it strips TypeScript natively at any version. When no usable runtime is found the dispatch is **refused** with an actionable message naming the host, instead of falling back to a bare `node` that would fail to spawn with an opaque `ENOENT`. A foreground subagent (no `background:true`) does not use the runner script and needs no JS runtime on `PATH`.
- `dcg-guard.ts` fails open if `dcg` is missing, so a broken install never wedges Pi.
- Orca- and Herdr-managed files (`orca-*.ts`, `herdr-agent-state.ts`) are overwritten by their tool on reinstall; do not edit by hand.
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

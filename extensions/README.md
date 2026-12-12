# Pi Extensions

Personal collection of [Pi](https://pi.dev) extensions. Each file (or folder)
adds behavior to Pi: safety guards, background tasks,
secret scanning, perf display, and dev-time SDK checks.

This repository is a collection of extensions you can choose to install
individually. Install the whole collection with `pi install git:...` (see
[Install](#install-the-whole-collection)), or pick the extensions you want and
copy them (see [Install individual files](#install-individual-files)).

## Licensing

**License:** MIT, the same license as the repository root. See
[LICENSE](../LICENSE) for the full text.

The vendored `queue-steer/` implementation is attributed to Thomas Mustier and
`@tmustier/pi-queue-steer`; `skill-inline-autocomplete.ts` is derived from two
MIT-licensed projects. Attribution is retained in each file's header.


## Start here

For the whole collection, `pi install git:https://github.com/tan-yong-sheng/pi-extensions@main`
is simpler (see [Install the whole collection](#install-the-whole-collection)).
For individual files, don't read the whole table: three bundles cover most
people. Copy the listed files into `~/.pi/agent/extensions/` (plus `lib/`) and
run `/reload`.

**Safe defaults — nothing to install**

```sh
cp git-trunk-commit-guard.ts protected-paths.ts ~/.pi/agent/extensions/
```

`git-trunk-commit-guard.ts` refuses commits on `main`/`master`/`release`/`production`.
`protected-paths.ts` denies tool access to personal paths — **audit its `DENY`
lists before use**, they ship with this machine's paths.

**Add a guardrail — one extra binary**

```sh
brew install dicklesworthstone/tap/dcg
cp dcg-guard.ts ~/.pi/agent/extensions/
```

Blocks destructive shell commands (`rm -rf`, `git reset --hard`, …). If `dcg`
is missing it warns and runs without, so a broken install never wedges Pi.

**Productivity — background work and feedback**

```sh
brew install pueue
cp -r task-orchestrator lib ~/.pi/agent/extensions/
cp bash-timeout.ts pi-perf.ts ~/.pi/agent/extensions/
```

`task-orchestrator/` runs durable background shell tasks and subagents that survive
`/reload` and stop on session exit; needs `pueue` **and** `pueued`. `pi-perf.ts`
adds a footer with wall time, TTFT, and token throughput.

Then read [Verify it worked](#verify-it-worked).

## Requirements

- Pi itself: `npm i -g @earendil-works/pi-coding-agent`
- `bun` — only needed if you want to run the typecheck / gate / tests below.
- Per-extension external CLIs — see [External dependencies](#external-dependencies).
  Missing-binary behaviour is a per-extension column in the table, because it
  decides what you can install before the rest.

## Install

### Install the whole collection

```sh
pi install git:https://github.com/tan-yong-sheng/pi-extensions@main
```

Restart Pi (or run `/reload`). The package's `postinstall` attempts to download
`pueue`, `pueued`, and `dcg` for you; see [External dependencies](#external-dependencies).

### Install individual files

Pi loads extensions from your agent directory:

| What | Where |
|---|---|
| Your extensions | `~/.pi/agent/extensions/` |
| Project extensions (shared with a repo) | `<project>/.pi/extensions/` (needs project trust) |

Rules (per [Pi docs](https://pi.dev)):

- A **single `.ts`/`.js` file** directly under `extensions/` is one extension.
  Example: copy `dcg-guard.ts` to `~/.pi/agent/extensions/dcg-guard.ts`.
- A **subdirectory with `index.ts`/`index.js`** is one extension.
  Example: copy the whole `task-orchestrator/` folder.
- No compilation step — Pi runs TypeScript via `jiti`.

> **Most copyable extensions need `lib/` too.** They import helpers
> from it, so copy the whole `lib/` directory alongside them. Without it
> you get `Cannot find module '../lib/…'` at load and the extension
> silently does nothing. `git-repo-gates.ts` needs more: it imports both
> `lib/repo-gates.ts` and the sibling `git-trunk-commit-guard.ts`, so copy
> all three.

- Extra locations can be listed in the `extensions` array in
  `~/.pi/agent/settings.json` (supports `!exclusion` globs).

Try a single file without installing it:

```sh
pi --extension ./dcg-guard.ts        # or -e for short
pi -ne                                # -ne = skip all discovered extensions
```

Then run **`/reload`** in an active Pi session to load the new files, or start
a new one. (`/reload` is the Pi command for re-reading extensions and settings;
there is no separate "reload extensions" action.)

## Extensions

Copyable. The last column is the one that decides install order — a missing
binary either degrades or blocks.

| Extension | What it does | You'll see | Needs | If the binary is missing |
|---|---|---|---|---|
| `git-trunk-commit-guard.ts` | Blocks `git commit` directly on `main`, `master`, `release`, `production` | a refusal instead of the commit | `git` | — |
| `git-repo-gates.ts` | Applies the repo gates to the agent's own `git commit`/`git push`: 5,000-token file limit, PR size, divergence from the base, plus an advisory push-time warning when the pushed branch's open PR has failing/pending CI or unresolved review threads (`PI_PR_HEALTH_WARN=0` disables; merge-time blocking stays with `pr-merge-guard.ts`) | a refusal, or a steer message naming the fix | `git` ≥ 2.38, `lib/repo-gates.ts`, `git-trunk-commit-guard.ts` | — |
| `git-branch-move-guard.ts` | Blocks `git switch`/`git checkout` moving a checkout off `main`, `master`, `release`, `production`; steers to a worktree | a refusal naming the worktree alternative | `git` | — |
| `protected-paths.ts` | Denies LLM tools access to personal paths (auth files, keys, …); repeated denials are counted in a sliding window and stop the session only when the rate is exceeded | a denial when a tool touches one | nothing | — |
| `bash-timeout.ts` | Gives every `bash` tool call a default 120s timeout | a timeout notice on long calls | nothing | — |
| `sleep-guard.ts` | Blocks `bash` commands that wait on a foreground `sleep` of 2s+; a CI-poll sleep gets a steer naming `gh pr checks --watch` and `bg_task` | a refusal explaining the alternatives | nothing | — |
| `git-push-annotations.ts` | Annotates a failed `git push` result: names the lefthook pre-push job that failed, and warns when a `\| tail` pipe hid the hook output | a note appended to the tool result | nothing | — |
| `chain-exit-code.ts` | Annotates a failed `;`-sequenced command whose non-zero exit code came from the last segment, not from the git/gh command before it (`&&`/`||` chains are skipped: a short-circuit can leave the last segment unrun) | a note appended to the tool result | nothing | — |
| `scheduler.ts` | `schedule_wakeup` tool + `/loop` command for self-paced intervals; a pending wakeup survives `/reload` and `/resume` | a tool and a slash command | the `lib/scheduler-*.ts` helpers | — |
| `pi-perf.ts` | Footer perf monitor: wall time, TTFT, live/average tok/s | a status footer | nothing | — |
| `pr-merge-guard/` | Blocks `gh pr merge`/`gh api` merge mutations unless the PR satisfies the merge criteria | a refusal with the failing reason and remedy | `gh`, `lib/` helpers, `git-trunk-commit-guard.ts` | every merge blocked + one `session_start` warning |
| `pr-body-check.ts` | Gates `gh pr create` bodies against the six-section PR template; appends an advisory note after a successful create | a refusal before create, or a note on the result | `gh` for the post-create note, `lib/` helpers | the gate still works; the advisory note is absent |
| `pr-ci-notice.ts` | Appends the CI-wait command after a push or `gh pr create` that touched a PR | a note appended to the tool result | `gh` for the push lookup, `lib/` helpers | create notices still work; push notices are absent |
| `issue-template-gate.ts` | Observe mode: warns once per repo when `gh issue create` targets a repo with Issues enabled but no `.github/ISSUE_TEMPLATE/` files | a one-time steer warning | `gh`, `lib/` helpers | warns that it cannot check; creation allowed |
| `dcg-guard.ts` | Blocks destructive shell commands via `dcg` (vendored from dcg's Pi recipe; dcg has no Pi installer) | a refusal on the command | `dcg` | warns, runs without (fails open) |
| `task-orchestrator/` | Durable background shell tasks + subagents via `pueue` | a footer status; tasks survive `/reload`; subagent runs also appear as OSC 7501 program-status records (`subagents/<run>`) in interactive TUI sessions on an OSC 7501 terminal (`PI_PROGRAM_STATUS=0` disables) | `pueue` + `pueued` | startup warning, extension inert |
| `sdk-presence.ts` | Startup check that the Pi SDK symbols used here exist at runtime | a warning listing any missing symbol | nothing | — |
| `skill-inline-autocomplete.ts` | Completes `/skill:` inline (mid-sentence) with the loaded skill list; no file/folder suggestions for `/` | an autocomplete popup as you type | nothing | — |
| `queue-steer/` | Queues and steers follow-up messages across compaction boundaries (vendored from `@tmustier/pi-queue-steer` v0.2.2) | a queue timeline widget; follow-ups sent in order | nothing | — |
| `todo/` | A `todo` tool for tracking multi-step work, with a dock widget showing the checklist | a `todo` tool and a status dock | `lib/` helpers | — |

Not extensions at all:

| Path | What it is |
|---|---|
| `lib/` | Shared helpers plus SDK gate/watch tooling. Copy it *with* the extensions above — it is a dependency, not a plugin. |
| `node_modules/` | Dev dependencies for typecheck and tests only. |

### Before you copy

- **`protected-paths.ts` ships with this machine's paths.** Its `DENY` lists
  name real auth files and key locations. Audit or replace them before it runs
  anywhere else — as shipped it may block paths you need or miss ones you have.

## External dependencies

If you installed the whole collection with `pi install`, `postinstall` attempted
to fetch `pueue`, `pueued`, and `dcg` (SHA-256-verified, into `~/.local/bin`).
Run `bun run doctor` from the package root to confirm they are present. For
individual files, install only what your chosen extensions need. Full map:
`DEPENDENCIES.md`.

```sh
brew install pueue                                    # task-orchestrator/
brew install dicklesworthstone/tap/dcg                # dcg-guard.ts
brew install lefthook                                 # dev only: git hooks
```

Or run the repo's installer, which works without Homebrew. These commands
require [Bun](https://bun.sh), which is also needed for the repository's
development checks. Set `PI_EXTENSIONS_SKIP_DEPS=1` to opt out.

```sh
cd extensions
bun run install-deps
bun run doctor    # confirm everything is present
```

If you only copied individual files into your agent directory (no `package.json`
in that directory), run the installer directly from your checkout instead:

```sh
bun /path/to/pi-extensions/extensions/lib/install-deps.ts
```

Binaries resolve lazily: an env-var override wins, then known bin dirs and
`PATH` (see `lib/resolve-bin.ts`).

| Binary | Override |
|---|---|
| `pueue` / `pueued` | `BG_TASKS_PUEUE_BIN` / `BG_TASKS_PUEUED_BIN` |
| `dcg` | `DCG_BIN` |

Other knobs: `PI_BASH_DEFAULT_TIMEOUT` (seconds, default 120),
`PI_SLEEP_GUARD_MIN_S` (seconds, 0 disables the foreground-sleep block, default 2),
`PI_PROTECTED_PATHS_WINDOW_MS` (sliding window for the protected-path denial
budget, default 600000), `PI_PROTECTED_PATHS_READ_LIMIT` (denials per protected
target per window before the session is stopped, default 20),
`PI_PROTECTED_PATHS_WRITE_LIMIT` (same, for write attempts, default 15),
`PI_PROTECTED_PATHS_TOTAL_LIMIT` (denials across all protected targets per
window, default 60), `PI_PROTECTED_PATHS_NO_TERMINATE=1` (keep blocking but never
stop the session),
`PI_PR_SIZE_BASE` (the revision the `pr-size` repo gate —
`git-repo-gates.ts` — compares against; also settable per
branch with `git config branch.<branch>.piPrBase <parent>`, which is what a stacked
PR needs), `PI_PR_HEALTH_WARN=0` (disables the advisory
push-time PR-health warning in `git-repo-gates.ts`),
`BG_TASKS_*` knobs for task-orchestrator: `BG_TASKS_PUEUE_BIN` /
`BG_TASKS_PUEUED_BIN` (binary overrides, above), `BG_TASKS_GROUP` (base Pueue
group name, default `bg-tasks`; per-session groups hash the full session ID),
`BG_TASKS_PARALLEL` (parallel slots per new group, default 16),
`BG_TASKS_MIGRATE_PARALLEL` (auto-migrate legacy 4-slot groups to the
configured `BG_TASKS_PARALLEL` value, default 16; default enabled, `"false"`
preserves manual tuning),
`BG_TASKS_STALL_COMMAND_MS` / `BG_TASKS_STALL_AGENT_MS` (shell-task and
subagent-task stall thresholds in ms, default 900000),
`BG_TASKS_MAX_OUTPUT_CHARS` (tool-output cap on background task output shown
to the model, default 100000; a subagent completion notification instead caps
the result text it includes at 8,000 characters),
`BG_TASKS_LOG_LINES` (default log lines for status, default 15),
`BG_TASKS_POLL_MS` (footer/inspector poll interval, default 3000),
`BG_TASKS_PEER_COLLISION` (peer collision guard, default enabled; `"0"`
disables it entirely).

## Verify it worked

Five minutes, in order:

1. `pi -ne` — start with extension discovery off. If a copied extension
   throws at load, you get `Cannot find module …` here instead of a silent
   no-op later. `pi -ne` also still honours explicit `-e` paths, so
   `pi -ne -e ./my-copy.ts` isolates one file.
2. Start Pi and run `/reload`.
3. Trigger the cheapest thing you copied: make a throwaway `git commit` in a
   scratch repo on `main` (for `git-trunk-commit-guard.ts`), or ask the agent to run a
   long `sleep` (for `bash-timeout.ts`).
4. Look at the footer. `pi-perf.ts` and `task-orchestrator/` both report there.

A missing binary shows up as a startup warning, not a crash. If an extension
seems to do nothing, check that you copied `lib/` (see
[Install](#install)).

## Developing / validating

Contributor-facing; skip if you are only copying extensions.

```sh
bun install            # deps for typecheck + tests (host Pi packages are peerDeps "*": never put them in dependencies)
bun run typecheck
bun run gate           # SDK-surface check; Tier 1 must be 0
bun run sync-sdk       # after `pi update`: align node_modules to the running Pi, then re-run gate
bun run watch-sdk      # contract drift check (read-only unless --accept)
bun test
bun run validate       # all of the above, the pre-push chain
lefthook install       # pre-commit + pre-push secret scan, pre-push validate (once, from the repo root); the repo gates live in the extension, not here
```

`lefthook install` must run from the repository root: the hook config lives in
`lefthook.yml` there, because lefthook looks for that filename at the git root
and nowhere else. A copy under `extensions/` is never loaded, and the hook then
exits 0 without running anything — it reads as "the gate ran and passed".

Those prove the predicates. To prove an extension still works inside a real Pi
session — after an SDK bump, or before shipping anything that hooks the tool
pipeline — drive one with
`.agents/skills/verify-extensions/scripts/drive.ts`. See
`.agents/skills/verify-extensions/SKILL.md`. The distinction is not academic:
`git-trunk-commit-guard.ts` once drifted onto an `exec` signature the SDK no
longer had, kept loading, and blocked nothing while every test stayed green.

For code and extension conventions, see
[`CODING_STANDARDS.md`](CODING_STANDARDS.md).

## Docs map

- `README.md` (this file) — install and use.
- `AGENTS.md` — contributor/plugin-development guide.
- `DEPENDENCIES.md` — which file needs which binary, and how binaries resolve.
- `task-orchestrator/plan.md` — per-extension depth.

## Security notes

- Extensions run inside the Pi process with your permissions: they can read
  prompts, files, and credentials. Load only sources you trust; review
  third-party code before dropping it into `extensions/`.
- `protected-paths.ts` ships with this machine's paths. Audit its lists
  before copying it elsewhere.
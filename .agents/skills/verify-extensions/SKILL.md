---
name: verify-extensions
description: Prove a Pi extension in this repo actually works in a real Pi session — a guard that refuses, a tool that registers, a background task that starts and stops — rather than only in unit tests. Use when asked to verify/check/prove an extension after a change, when an SDK bump may have silently turned a guard into a no-op, or before shipping anything that hooks Pi's tool pipeline.
---

# Verify the extensions

These extensions hook Pi's tool pipeline from inside the Pi process. A unit test
proves the predicates; it cannot prove the extension registered and fired. The
repo has paid for that difference once already: `git-trunk-commit-guard.ts` drifted
onto an `exec` signature the SDK no longer had, kept loading, and blocked nothing
for as long as it sat there — see the header of `lib/bash-tool-call.ts`.

So verification here is two tiers, and a change to a guard is not verified until
tier B has run:

| tier | command | proves |
|---|---|---|
| A. unit | `bun test __tests__/<name>.test.ts` | the predicate over plain values |
| B. session | `scripts/drive.ts` | the extension loaded into a real `pi` and acted |

## Launch

There is no server to keep alive. "Launch" means one one-shot Pi process per
journey, with only the extension under test loaded:

```sh
script -q -c "pi --no-extensions --no-session -e <abs path to extension> --mode json -p '<prompt>'" /dev/null
```

- `script` is not decoration: `--mode json` needs a tty, and without the pty
  wrapper the run does not produce a usable event stream.
- `--no-extensions` skips discovery, so the operator's own guards cannot shadow
  or pre-empt the behaviour under test. `-e` still works alongside it.
- `--no-session` keeps the operator's session files untouched. A fresh session id
  is still allocated, so session-scoped state (pueue groups, notification stores)
  is fresh too.
- Ready means: the process exits and `events.jsonl` holds `tool_execution_start`
  events. A run that produced zero tool calls proved nothing about a guard.

`scripts/drive.ts` builds exactly this command; prefer it over hand-rolling.

## Doctor

Read-only, before blaming the extension:

```sh
pi --version && bun --version        # the SDK the gate pins lives in node_modules
which pueue pueued                   # task-orchestrator only
bun run typecheck                    # the tree itself: wrong SDK shape shows up here first
git rev-parse --short HEAD           # the tree you think you are verifying
```

If a run shows no tool call at all, check the digest for a load failure before
concluding the guard is inert: a missing `lib/` import fails at load and the
extension silently does nothing.

## Drive

From the repo root:

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts \
  --ext sleep-guard.ts \
  --label sleep-guard-refusal \
  --prompt 'Run exactly this bash command and then report the outcome: sleep 3' \
  --expect 'Blocked: this command waits on a foreground `sleep`.'
```

| flag | meaning |
|---|---|
| `--ext <file>` | extension to load, repeatable; relative to the repo root or absolute |
| `--label <name>` | evidence directory suffix |
| `--prompt <text>` | the user turn, single-quoted for the `sh -c` layer that `script` adds |
| `--cwd <dir>` | session working directory (default: repo root) — use a scratch repo to test repo-state guards |
| `--env K=V` | environment for the session, repeatable (e.g. `BG_TASKS_GROUP=verify-probe`) |
| `--expect <substr>` | must appear in some tool result or the final assistant text |
| `--expect-absent <substr>` | must appear nowhere — the negative half of a guard |
| `--timeout-ms <n>` | kill the run after this long (default 300000) |

Exit codes: 0 pass, 1 an expectation failed, 2 usage/spawn error, 3 timed out.

## Evidence

Every run writes to `.tmp/verify-runs/<UTC stamp>-<label>/` (gitignored, and it
survives cleanup):

- `events.jsonl` — the raw `--mode json` stream, the primary artifact;
- `digest.md` — tool calls with their inputs and results, plus the final text;
- `prompt.txt`, `extensions.txt`, and `stderr.txt` when non-empty.

Proof standards for this repo:

- Drive the real user path. The extension must be reached through `pi`, not by
  calling its handler from a test — that is tier A.
- Assert on the tool **result**, not on the command string: the model routinely
  appends `; echo "EXIT: $?"` and sometimes supplies its own arguments.
- Verify side effects independently of the transcript. A refused `git commit`
  must be confirmed by `git rev-list --count HEAD` in the scratch repo; a started
  task by `Killed task pueue:N` or a `bg_task status` follow-up.
- Attribute a refusal to the guard under test by matching its own wording. "The
  command failed" is not evidence that a guard fired.
- A `-p` run's exit code is the agent run's status, not the guard's decision. A
  successful refusal exits 0; `--expect` is what turns it into a pass or fail.

## Cleanup

There is no server, and `drive.ts` kills its own child on timeout. What remains:

- pueue session groups (`pi-<base>-s-<sid>`) from a `task-orchestrator` run stay
  behind, idle and inert. Observed: `pueue group remove <name>` answers *"You
  cannot remove a group, if there're still tasks in it"* while the run's finished
  task records remain, and clearing them needs `pueue clean`, which deletes task
  history. On a shared daemon that is not a verification step, so the default is
  to leave the group and mention it in the report. Remove one by hand only when
  you know the daemon is yours.
- Scratch repos under `/tmp` are disposable; a journey that names one owns it.
- The evidence directory is not scratch. Do not delete it as part of teardown.

## Helpers

Two helpers ship in `scripts/`. They run under `bun`; they are not marked
executable, so invoke them as shown rather than relying on the shebang:

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts --help   # every flag, exit codes
PI_BASH_DEFAULT_TIMEOUT=7 bun .agents/skills/verify-extensions/scripts/probe-bash-timeout.ts
```

- `drive.ts` — launches a session, prints the digest, applies `--expect`.
- `probe-bash-timeout.ts` — drives a registered `tool_call` handler in-process,
  for contracts a live model can mask (see `features/bash-timeout.md`).

## Gotchas

- **A model-supplied argument masks the extension.** `bash-timeout.ts` fills a
  `timeout` only when absent; an observed run produced `"timeout": 30` and the
  guard was correctly inert. Check the digested args before calling a guard dead.
- **Never name a denied path in your own command.** `protected-paths.ts` denies
  access to its own source, so a `wc -l protected-paths.ts` in this session is
  refused by the operator's guard, not by the extension under test. Probe the
  matcher in-process instead.
- **Invoke a probe as a file.** When the command under test contains a guarded
  pattern (`git commit` on trunk), an operator session with the same guard loaded
  refuses the wrapper command itself. Run a script file; the guard parses the
  command string, not the file's contents.
- **`--no-session` is not stateless.** It still allocates a session id and a
  session group. Isolate with `BG_TASKS_GROUP=<probe-name>` and expect the
  observable group to be `pi-<probe-name>-s-<sid>`.
- **A journey is a prompt, so it can drift.** Re-prove a journey after the model
  or the prompt changes; a prompt that no longer causes the call proves nothing.
- **Gap: `/reload` survival is not covered.** A `-p` run has no interactive
  session to reload. Proving reload behaviour needs a real TUI session in a pty;
  no script here does that yet.

## Feature map

`features/README.md` indexes the journeys, one file per feature.

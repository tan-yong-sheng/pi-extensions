---
name: verify-task-orchestrator
description: Prove task-orchestrator's dispatch path and subagent control channel in a real session — steer, follow-up, pre-start queueing, and refusals across a live pueue round-trip — rather than only in unit tests. Use when dispatchTask, the runner, the control channel, or pueue session groups changed, or when asked to verify a task-orchestrator change end to end.
---

# Verify task-orchestrator end to end

`task-orchestrator` hooks Pi's tool pipeline and owns a stateful round trip:
`subagent` tool → `dispatchTask` → `pueue add` (stashed) → `pueue env set PI_AGENT_INBOX` → `pueue start` → `runner.ts` → steer / follow-up / final answer.
A unit test proves the predicate in isolation. It cannot prove the message
actually crossed pueue, reached the runner, and was applied at the right moment —
which is the only thing the control channel promises. That is what this skill
proves.

The control channel is **always on**. The runner refuses to start without
`PI_AGENT_INBOX` (`subagents/runner.ts`), and dispatch injects it on every
background dispatch. There is no settings flag — an earlier version of this
skill drove a `taskOrchestrator.controlChannel` toggle that no TypeScript code
ever read, so its "flag-off" run proved nothing. Do not reintroduce one.

## Launch

There is no server to keep alive. "Launch" means: build nothing (TypeScript
runs under bun/pi directly), prepare one run dir, and start each drive as its
own headless pi session.

```sh
cd <repo>/extensions/.agents/skills/verify-task-orchestrator
scripts/setup-run-dir.sh          # creates run/ and evidence/
mkdir -p evidence
```

`run/` is a plain scratch cwd — it carries no settings. What decides which
code is under test is `ORCH_AGENT_DIR` (below), because pi loads extensions
from that agent dir.

A drive is one invocation of `scripts/session.py`, which starts
`pi --mode json -p --no-session` with cwd = the run dir. The process exits when
the scenario's last step completes; nothing stays resident. Teardown is
`scripts/cleanup.sh` (below) — session.py already reaps its own process tree on
exit, timeout, and interrupt.

## Doctor

Run before every session, and whenever anything looks off:

```sh
scripts/doctor.sh
```

It checks, read-only: pueue daemon reachable, `pi` on PATH, `script -e`
supported, run dir present, agent dir has `auth.json`, the agent dir's
`extensions/task-orchestrator` **is this checkout** (not an installed copy),
the dispatched agent is defined under `agents/`, scenario files exist, and a
warn-only count of `pi-bg-tasks-s-*` groups. Exits non-zero if a required check
fails. `session.py` runs the same checks and refuses to spend a model call when
one fails.

## Drive

Two tiers. Tier A is cheap and runs first; tier B is the proof.

| tier | command | proves |
|---|---|---|
| A. unit | `bun test subagents/control-inbox.test.ts subagents/control-client.test.ts delivery/follow-up-flush.test.ts` (from `<repo>/extensions/task-orchestrator`) | the inbox and client predicates over plain values |
| B. session | `python3 scripts/session.py <label> scenarios/<name>.json [timeout] [run dir]` | the message crossed a real pueue round trip and the runner applied it |

Tier B is the one that catches the bug class this channel exists to prevent:
a steer lost between queue ticks, a steer applied after the run ended, or a
follow-up that never flushes. Those are ordering and delivery failures, invisible
to tier A.

Environment for tier B:

- `ORCH_AGENT_DIR` (or `PI_CODING_AGENT_DIR`): a Pi agent dir with working auth
  **that is this checkout** — pi loads extensions from it, so an installed copy
  elsewhere would verify someone else's code. session.py refuses on a mismatch.
- `ORCH_AGENT`: the agent the scenarios dispatch (default `test-engineer`).
  The repo ships no agents; the agent must be defined at
  `<agent dir>/agents/<name>.md`. Set it to any agent that answers in one turn.
- `ORCH_MODEL`: the parent session's model (default `magpie/group/router-coding`).
  `ORCH_CHILD_MODEL` overrides the model the scenarios pass to the child
  (default: same as `ORCH_MODEL`). Scenarios carry `{agent}`/`{model}` tokens,
  so both knobs apply to the child too — say which model you used in the report.
- `ORCH_REPO`: repo root (default: four levels above `scripts/`).
- `ORCH_EVIDENCE`: evidence dir (default `<skill>/evidence`).
- `ORCH_PI`: pi binary (default `pi` on PATH).

Scenarios are JSON arrays of prompt steps; each step is one positional prompt to
a single `pi -p` process, so the session id — and with it the pueue session
group — stays alive across steps. Steering and follow-ups go through
`subagent id=<task> op=steer|followup message=...` — `bg_task` has no steer op;
it keeps only read-only status/wait/kill. The feature map in `features/` says
which scenario proves which user-facing behavior; `references/results-102.md`
holds the last full acceptance run.

```sh
python3 scripts/session.py dispatch-live scenarios/dispatch.json 360
python3 scripts/session.py steer-live scenarios/steer.json 360
python3 scripts/session.py refusals2-live scenarios/refusals2.json 360
python3 scripts/extract.py <label>   # folds <label>-session.out into evidence/<label>-extracted.json
```

## Evidence

For every run, keep:

- `evidence/<label>-session.out` — the raw `pi --mode json` stream (written by session.py).
- `evidence/<label>-session.err` — stderr.
- `evidence/<label>-extracted.json` — subagent calls/results, bg_task results
  (child log tails included), command lines, and turn texts, produced by
  `scripts/extract.py`.
- `evidence/distilled/` — small local JSON digests projected from raw streams.
  They contain session transcripts and are gitignored; regenerate them locally
  with `scripts/distill.py` when a scenario needs them.
  streams by `scripts/distill.py`; this is what citations in `references/`
  point at. Raw `*-session.out`/`*.jsonl` stay gitignored (~24 MB per round).
  `distill.py`'s `SOURCES` map lists the #102 filenames — extend it for new
  run labels before distilling them.

Proof standards:

- Exercise the real path: the scenario must go through the `subagent` /
  `bg_task` tools, not internal setters. The command line in the extracted
  output must show `extensions/task-orchestrator/subagents/runner.ts` — a bare
  `pi` invocation means the child did not run under the orchestrator and the
  run proves nothing about the channel.
- Capture the action and the resulting state: for a steer, the queued-request
  id AND the steered answer text, not just "task settled".
- **A marker proves delivery only when the child wrote it.** The parent
  session's prompt mentions the marker, so "STEERED_OK appears somewhere in the
  transcript" is not evidence — the parent can echo it. The proof is the
  marker inside the child's own log, surfaced by a `bg_task action=status
  logLines=all` result in `evidence/<label>-extracted.json` (`bg_task_results`),
  cross-checked against the child's final answer the parent quotes. Grep the
  raw `session.out` for the marker if in doubt.
- Verify side effects: the runner log tail and the final assistant text, both
  in the extracted JSON.
- A skipped entry point is reported as skipped with the unmet precondition —
  never as verified through a different path.

Known observable quirk: the surfaced "final assistant answer" can be a later
follow-up line (`Already replied.`) while the steered answer (`STEERED_OK`)
appears earlier in the turn texts. Do not judge by the last text block alone.

## Cleanup

```sh
scripts/cleanup.sh            # report only: leftover groups + evidence location
scripts/cleanup.sh --scratch  # also remove run/ (regenerate via setup-run-dir.sh)
scripts/cleanup.sh --groups   # kill unfinished tasks in pi-bg-tasks-s-* groups ONLY
```

- session.py kills its own process tree on exit, timeout, and interrupt
  (`kill_tree` on the process group) — no orphaned `pi`/`script` processes.
- `--groups` is opt-in and group-scoped: it reads `pueue status --json` and
  kills only unfinished tasks whose group starts with `pi-bg-tasks-s-`. Run it
  only when you know no other live pi session owns those groups.
- Cleanup removes instances and scratch state, **never** `evidence/` — proof
  artifacts survive teardown at `extensions/.agents/skills/verify-task-orchestrator/evidence/`.
- Historical raw evidence for the #102 acceptance run is in git history at
  commit `eaf14ff` (`git show eaf14ff -- extensions/task-orchestrator/verify-102`),
  since the folder was retired after migration.

## Helpers

| script | invocation | purpose |
|---|---|---|
| `scripts/setup-run-dir.sh` | `scripts/setup-run-dir.sh` | create `run/` and `evidence/` |
| `scripts/doctor.sh` | `scripts/doctor.sh` | read-only pre-flight; exit 0 = worth driving |
| `scripts/session.py` | `python3 scripts/session.py <label> <scenario.json> [timeout] [run dir]` | run one headless multi-step pi session, write `evidence/<label>-session.{out,err}` |
| `scripts/extract.py` | `python3 scripts/extract.py <label>` | fold session.out into `evidence/<label>-extracted.json` |
| `scripts/distill.py` | `python3 scripts/distill.py [evidence_dir] [out_dir]` | project raw streams into local digests under `evidence/distilled/` |
| `scripts/cleanup.sh` | `scripts/cleanup.sh [--scratch] [--groups]` | teardown; never touches evidence |

## When to run tier B

Before shipping any change to:

- `dispatch/task-dispatch.ts`, `backend/pueue-adapter.ts`, `backend/session-groups.ts`
- `subagents/runner*.ts`, `subagents/control-client.ts`, `subagents/control-inbox.ts`
- `subagents/inbox-action.ts`, `delivery/follow-up-flush.ts`
- the `bg_task` / `subagent` tool surfaces in `index.ts`

## Feature map

`features/README.md` indexes the user-facing behaviors and which scenario
proves each. A proof that drives one convenient entry point is incomplete when
the map lists others.

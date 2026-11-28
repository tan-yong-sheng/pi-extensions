# Dispatch under the runner

A `subagent` call with `background=true` is picked up by pueue and executed by
`extensions/task-orchestrator/subagents/runner.ts`, not by a bare `pi` process.
That command line is the observable: it is the difference between "the
orchestrator ran this" and "something else did".

There is no on/off switch to compare against. The control channel is always on —
the runner refuses to start without `PI_AGENT_INBOX`, and dispatch always
injects it. If you want a negative control, use a case the dispatcher must
reject (see `refusals.md`), not a settings flag that no code reads.

## Sub-features

- `dispatch.background` — background `subagent` dispatch runs under
  `subagents/runner.ts`.
- `dispatch.settle` — `bg_task action=wait`/`status` reports `done (success)`
  and carries the child's final answer.

## How to get to it (user POV)

An agent calls `subagent` with `background=true` and reads the answer back with
`bg_task action=status id=pueue:<n>`.

## Driving it with session.py

Preconditions: doctor green; `run/` prepared.

```sh
python3 scripts/session.py dispatch-live scenarios/dispatch.json 240
python3 scripts/extract.py dispatch-live
```

Observables:

- `command_lines[0]` in `evidence/dispatch-live-extracted.json` contains
  `extensions/task-orchestrator/subagents/runner.ts`.
- A turn text reports the final answer marker (`DISPATCH_DONE`) and the task
  state `done (success)`.
- `subagent_calls` shows `agent` = `ORCH_AGENT` and `background` true.

## Gotchas

- A bare `pi` command line means the child ran outside the orchestrator and the
  run proves nothing about the channel. Check the command line, not the
  scenario name.
- The agent dir (`ORCH_AGENT_DIR`) decides which extension code loads. Pointing
  it at an installed copy of pi's agent dir verifies someone else's build;
  session.py refuses when that copy is not this checkout.
- `sleep`-style foreground waits inside the child are blocked; the child may
  work around it with its own nested bg_task. That is allowed; judge only the
  dispatch path and final answer.
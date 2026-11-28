# Dispatch under the runner

A `subagent` call with `background=true` is picked up by pueue and executed by
`extensions/task-orchestrator/subagents/runner.ts`, not by a bare `pi` process.
With the control-channel flag off, the same call still completes but through a
different command line — that difference is the observable.

## Sub-features

- `dispatch.flagon` — flag on: command line contains `subagents/runner.ts`.
- `dispatch.flagoff` — flag off: dispatch completes; command line differs.
- `dispatch.settle` — `bg_task action=wait`/`status` reports done (success).

## How to get to it (user POV)

- Flag on: any agent calls `subagent` with `background=true` inside a session
  whose cwd has `taskOrchestrator.controlChannel: true`.
- Flag off: the same call in a cwd without that setting.

## Driving it with session.py

Preconditions: doctor green; `run/` for flagon, `run-off/` for flagoff.

```sh
python3 scripts/session.py flagon-live scenarios/flagon.json 240
python3 scripts/extract.py flagon-live
python3 scripts/session.py flagoff-live scenarios/flagoff.json 240 run-off
python3 scripts/extract.py flagoff-live
```

Observables:

- `flagon-live-extracted.json` → `command_lines[0]` contains
  `extensions/task-orchestrator/subagents/runner.ts`.
- `flagoff-live-extracted.json` → `command_lines[0]` does NOT contain
  `runner.ts` (plain pi invocation).
- Both: a turn text reports the final answer marker (`FLAG_ON_DONE` /
  `FLAG_OFF_DONE`) and task state `done (success)`.

## Gotchas

- The flag lives in the RUN DIR's `.pi/settings.json`, not the agent dir —
  running flagon.json against `run-off` silently tests the wrong path. Check
  the command line, not the scenario name.
- `sleep`-style foreground waits inside the child are blocked; the child may
  work around it with its own nested bg_task. That is allowed; judge only the
  dispatch path and final answer.

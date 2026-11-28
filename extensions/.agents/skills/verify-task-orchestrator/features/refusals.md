# Refusal paths

The control channel refuses operations that would corrupt ordering: steering a
finished task, steering an unknown id, follow-up to a closed inbox, silent
standalone dispatch. Each refusal must carry a DISTINCT reason — a generic
error means the caller cannot tell which guard fired.

## Sub-features

- `refusals.finished` — steer to a done task refuses with a finished-state
  reason. Proven by `q5-window.json` (steer sent after the run ended).
- `refusals.unknown` — steer/follow-up to an unknown pueue id refuses. Proven
  by `refusals2.json`.
- `refusals.closed` — op on a closed inbox refuses. Proven by
  `refusals2.json` (inbox closed, then a steer against it).
- `refusals.silent-standalone` — `onCompletion: silent` with no `after:` deps
  is refused at plan time. Proven by `refusals.json`.
- `refusals.unknown-agent` — dispatching an agent name that no
  `agents/<name>.md` defines is refused before pueue is touched. Proven by
  `refusals.json`.
- `refusals.shell-target` — `bg_task` status/kill aimed at a shell task, and
  any control op on a task without an inbox, refuses instead of silently
  doing nothing. Proven by `refusals2.json`.

## How to get to it (user POV)

Same entry points as steer/follow-up (`subagent id=… op=…`), aimed at terminal
or invalid targets.

## Driving it with session.py

Preconditions: doctor green; `run/` prepared. Two scenarios split the matrix:

- `refusals.json` — plan-time refusals: `onCompletion: silent` standing alone,
  and an unknown agent name.
- `refusals2.json` — control-op refusals: a shell task as a control target, a
  closed inbox, and an unknown pueue id.
- `q5-window.json` — a steer sent after the task finished (the finished-task
  refusal).

```sh
python3 scripts/session.py refusals-live scenarios/refusals.json 240
python3 scripts/extract.py refusals-live
python3 scripts/session.py refusals2-live scenarios/refusals2.json 360
python3 scripts/extract.py refusals2-live
```

Observables:

- Each refused op's result text names a distinct reason (finished / unknown /
  closed / plan-time refusal) — compare the strings pairwise; two ops sharing
  one generic message is a finding. `refusals.json` covers the plan-time
  reasons, `refusals2.json` the control-op ones, `q5-window.json` the finished
  task; every sub-feature above names the scenario that covers it.
- No refused op produces a runner-side effect (no queued request id for a
  finished task).

## Gotchas

- A refusal is a PASS when it carries the right reason; it is a FAIL when the
  op silently succeeds or errors generically. Do not count "the tool returned
  an error" as proof — read the reason.
- `refusals.json` vs `refusals2.json`: split by when the guard fires — plan
  time (before pueue) versus control-op time (after dispatch). Both are part of
  the matrix; neither supersedes the other.
- Finished-task steering is proven by `q5-window.json` (a steer sent after the
  run ended), not by a dedicated refusal scenario.

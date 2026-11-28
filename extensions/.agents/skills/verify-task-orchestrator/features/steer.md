# Mid-run steer

A `subagent` `op="steer"` message sent while a background task runs is queued
through the runner and applied to the child's next turn: the child's final
answer changes from the original instruction's marker to the steered marker.

## Sub-features

- `steer.queued` — steer returns "Steer queued by the runner (request req-…)".
- `steer.applied` — the child's answer contains `STEERED_OK`, not `STAGE1_DONE`.
- `steer.inbox` — inbox `op="read"` shows the request consumed (0 pending).

## How to get to it (user POV)

An agent calls `subagent` with `id=<pueue:N>` and `op="steer"`, `message=…`
while the task is still running. (`bg_task` has no steer action — steering
lives in the subagent control channel.)

## Driving it with session.py

Preconditions: doctor green; `run/` (flag on); scenario `steer.json` —
dispatch a `sleep 45` child, confirm running, steer it to reply `STEERED_OK`,
wait for settle.

```sh
python3 scripts/session.py steer-live scenarios/steer.json 360
python3 scripts/extract.py steer-live
```

Observables:

- `steer_results` contain "Steer queued by the runner (request req-…") for the
  task id.
- Some `turn_texts` entry contains the exact string `STEERED_OK`.
- Task settles `done (success)`.

## Gotchas

- **Surfaced last-block ≠ steered answer.** The completion notification and
  `bg_task status` surface the LAST assistant text block, which can be a
  later follow-up line (`Already replied.`). The steered answer appears earlier
  in `turn_texts` / `session.out`. Grep for `STEERED_OK`; do not judge by the
  final surfaced text alone. (Observed live: `steer-live` run, pueue:3167.)
- The child may answer `STAGE1_DONE` before the steer lands if the sleep
  finishes early — the scenario uses `sleep 45` + steer at ~12s to keep the
  window wide. If you see `STAGE1_DONE` only, the steer missed the window:
  that is a real finding, re-run before concluding.
- Foreground `sleep` inside the child is blocked; the child may spawn its own
  nested bg_task to wait. Steer still applies at the next turn boundary.

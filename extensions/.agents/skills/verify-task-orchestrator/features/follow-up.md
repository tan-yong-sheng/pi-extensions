# Follow-up delivery

A `subagent` `op="followup"` (or `bg_task` follow-up) queued while a task runs
is applied when the run ends, and the completion wake fires once with the
result. A follow-up sent AFTER run end must keep the process alive long enough
to deliver it.

## Sub-features

- `followup.during-steer` — follow-up queued during a steer is applied after
  the steered turn, before settle.
- `followup.after-end` — follow-up after run end is delivered (process stays
  alive for it).
- `followup.wake` — the completion notification carries status + result.

## How to get to it (user POV)

- During a run: `subagent id=<pueue:N> op="followup" message=…`.
- Chain middle: `onCompletion: "silent"` with `after:` deps; the last
  follow-up link wakes once with full ancestry.

## Driving it with session.py

Preconditions: doctor green; `run/` prepared (`scripts/setup-run-dir.sh`).

```sh
python3 scripts/session.py fup-steer scenarios/followup-after-steer.json 360
python3 scripts/extract.py fup-steer
python3 scripts/session.py fup-end scenarios/q2-followup-end.json 360
python3 scripts/extract.py fup-end
```

Observables:

- `followup_results` show the follow-up accepted/queued by the runner.
- Turn texts show the follow-up content applied (e.g. the post-steer answer
  reflects both the steer and the follow-up instructions).
- For `q2-followup-end`: the session does not exit before the follow-up is
  delivered — the last turn text acknowledges it.

## Gotchas

- A follow-up is queued, not instant: it applies when the current run ends.
  Judging mid-run turn texts will not show it — wait for settle first.
- `onCompletion: "silent"` standalone (no `after:`) is refused at plan time;
  silent is only for chain middles. A scenario that expects a silent
  standalone to work is testing a refusal, not delivery — see `refusals.md`.

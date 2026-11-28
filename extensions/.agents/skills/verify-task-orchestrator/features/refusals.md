# Refusal paths

The control channel refuses operations that would corrupt ordering: steering a
finished task, steering an unknown id, follow-up to a closed inbox, silent
standalone dispatch. Each refusal must carry a DISTINCT reason — a generic
error means the caller cannot tell which guard fired.

## Sub-features

- `refusals.finished` — steer to a done task refuses with a finished-state
  reason.
- `refusals.unknown` — steer/follow-up to an unknown pueue id refuses.
- `refusals.closed` — op on a closed inbox refuses.
- `refusals.silent-standalone` — `onCompletion: silent` with no `after:` deps
  is refused at plan time.

## How to get to it (user POV)

Same entry points as steer/follow-up (`subagent id=… op=…`), aimed at terminal
or invalid targets.

## Driving it with session.py

Preconditions: doctor green; `run/` (flag on). `refusals2.json` is the current
matrix; `refusals.json` is the earlier version kept for history — prefer
`refusals2.json`.

```sh
python3 scripts/session.py refusals2-live scenarios/refusals2.json 360
python3 scripts/extract.py refusals2-live
```

Observables:

- Each refused op's result text names a distinct reason (finished / unknown /
  closed / plan-time refusal) — compare the strings pairwise; two ops sharing
  one generic message is a finding.
- No refused op produces a runner-side effect (no queued request id for a
  finished task).

## Gotchas

- A refusal is a PASS when it carries the right reason; it is a FAIL when the
  op silently succeeds or errors generically. Do not count "the tool returned
  an error" as proof — read the reason.
- `refusals.json` vs `refusals2.json`: the older file predates the distinct-
  reason work; if you run it, expect some reasons to be less specific. That
  difference is historical, not a regression.

# Pre-start queueing

A steer sent while the pueue task is still STASHED (added but not yet started)
is held and applied on the first watch tick after the runner comes up — it is
not lost and not applied before the process exists.

## Sub-features

- `prestart.queued` — steer accepted while task state is stashed/queued.
- `prestart.applied` — the marker from the steer appears in the child's first
  replies after start.
- `prestart.order` — the steer does not overtake the original task prompt.

## How to get to it (user POV)

Dispatch with a delay or while the pueue group is at capacity so the task sits
stashed, then `subagent id=<pueue:N> op="steer"` before `pueue start` takes
effect. The scenario engineers the window with a `delay` on dispatch.

## Driving it with session.py

Preconditions: doctor green; `run/` (flag on); scenario `prestart.json`.

```sh
python3 scripts/session.py prestart-live scenarios/prestart.json 360
python3 scripts/extract.py prestart-live
```

Observables:

- `steer_results` show the steer queued for the stashed task id.
- Child turn texts show the steered instruction applied from the first watch
  tick onward (marker present, original marker absent or superseded).
- Task settles `done (success)`.

## Gotchas

- The window is timing-sensitive: if the task starts before the steer is
  sent, you have tested `steer.md`, not this feature. The scenario uses a
  dispatch `delay` to hold the task stashed; if pueue scheduling changes,
  re-check that the task was actually stashed when the steer was sent
  (`bg_task status` shows Stashed, not Running).
- "Queued" in the steer result only means the runner accepted the request;
  the proof is the marker in the child's turn texts after start.

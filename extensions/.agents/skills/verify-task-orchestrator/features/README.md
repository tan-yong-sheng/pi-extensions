# task-orchestrator verification map

This directory is the maintained source for verifying the user-facing behavior
of the task-orchestrator control channel. Read the index before driving, then
use the matching feature file as the recipe. Harness for every recipe:
`scripts/session.py` + a scenario JSON, driven from
`extensions/.agents/skills/verify-task-orchestrator/`.

## Baseline preconditions

- `scripts/doctor.sh` exits 0.
- `scripts/setup-run-dir.sh` has created `run/` and `evidence/`. There is no
  settings file and no second run dir: the control channel is always on, so
  there is no flag to switch.
- `ORCH_AGENT_DIR` points at a Pi agent dir with working auth that is **this
  checkout**; `ORCH_AGENT` names an agent defined at
  `<agent dir>/agents/<name>.md`; note the models (`ORCH_MODEL` for the parent,
  `ORCH_CHILD_MODEL` for the child, default both
  `magpie/group/router-coding`, thinking `off`).
- Never drive a run dir another verification run is using — each `session.py`
  call owns its pueue session group for the life of the process.

## Feature index

| feature | file | scenario(s) |
|---|---|---|
| dispatch under the runner | `dispatch.md` | `dispatch.json` |
| mid-run steer | `steer.md` | `steer.json` |
| follow-up delivery | `follow-up.md` | `followup-after-steer.json`, `q2-followup-end.json` |
| pre-start queueing | `prestart.md` | `prestart.json` |
| refusal paths | `refusals.md` | `refusals2.json`, `refusals.json`, `q5-window.json` |

## Proof and skip reporting

- Capture the queued request id AND the resulting answer/settle state, not only
  "task done".
- The extracted command line must show
  `extensions/task-orchestrator/subagents/runner.ts`. A bare `pi` means the run
  proves nothing about the channel.
- **A marker on its own proves nothing.** The parent's prompt names the marker,
  so the parent can echo it. Delivery counts only when the marker appears inside
  the child's own log — the `bg_task action=status logLines=all` result recorded
  in `bg_task_results` — cross-checked against the child answer the parent
  quotes.
- A steer that returns "queued" but never appears in the child's log is a
  FAILURE of the channel, not a pass.
- Steering and follow-up live on `subagent id=<task> op=steer|followup`. There
  is no `bg_task` steer/op surface; `bg_task` keeps read-only `status`/`list`/
  `wait`/`kill` (plus `inbox`, which only reports).
- Report an unreachable path with the attempted command and the unmet
  precondition. Do not report a skipped entry point as verified through a
  different path.
- Update the feature's `Gotchas` when a run teaches you something; update
  `references/results-<issue>.md` when a full acceptance run completes.
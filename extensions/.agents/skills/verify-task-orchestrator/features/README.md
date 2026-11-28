# task-orchestrator verification map

This directory is the maintained source for verifying the user-facing behavior
of the task-orchestrator control channel. Read the index before driving, then
use the matching feature file as the recipe. Harness for every recipe:
`scripts/session.py` + a scenario JSON, driven from the repo root
`extensions/.agents/skills/verify-task-orchestrator/`.

## Baseline preconditions

- `scripts/doctor.sh` exits 0.
- `scripts/setup-run-dirs.sh` has created `run/` (flag on) and `run-off/` (flag off).
- `ORCH_AGENT_DIR` points at a Pi agent dir with working auth; note the model
  (`ORCH_MODEL`, default `magpie/group/router-coding`, thinking `off`).
- Flag-on scenarios run with cwd `run/`; flag-off with `run-off`.
- Never drive a run dir another verification run is using — each `session.py`
  call owns its pueue session group for the life of the process.

## Feature index

| feature | file | scenario(s) | flag |
|---|---|---|---|
| dispatch under the runner | `dispatch.md` | `flagon.json`, `flagoff.json` | on / off |
| mid-run steer | `steer.md` | `steer.json` | on |
| follow-up delivery | `follow-up.md` | `followup-after-steer.json`, `q2-followup-end.json` | on |
| pre-start queueing | `prestart.md` | `prestart.json` | on |
| refusal paths | `refusals.md` | `refusals2.json` (supersedes `refusals.json`) | on |

## Proof and skip reporting

- Capture the queued request id AND the resulting answer/settle state, not only
  "task done".
- Flag-on proof requires the extracted command line to show
  `extensions/task-orchestrator/subagents/runner.ts`.
- A steer that returns "queued" but never appears in the child's turn texts is
  a FAILURE of the channel, not a pass.
- Report an unreachable path with the attempted command and the unmet
  precondition. Do not report a skipped entry point as verified through a
  different path.
- Update the feature's `Gotchas` when a run teaches you something; update
  `references/results-<issue>.md` when a full acceptance run completes.

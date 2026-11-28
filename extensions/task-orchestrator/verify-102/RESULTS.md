# Issue #102 — Live end-to-end verification results

All scenarios drove the REAL dispatch path: a headless `pi` session (PTY via
`script(1)`, `PI_CODING_AGENT_DIR` = the hybrid agent dir) called the
`subagent` tool with `background=true`, which went through `dispatchTask` →
`pueue add` (Stashed) → `pueue env set PI_AGENT_INBOX` → `pueue start`. The
child ran under the pueue daemon against the real model
`magpie/group/router-coding`. Evidence lives under `evidence/`: the distilled
digests in `evidence/distilled/` (small JSON projections of the raw event
streams, cited below), the parsed `*-extracted.json` per scenario, and the
research answers. Raw `*-session.out` / `*.jsonl` / `*.err` streams are
gitignored — they are regenerable via `session.py` + `extract.py` and would
otherwise add ~24 MB of transcript noise per run. `distill.py` rebuilds the
digests from the raw streams.

A digest keeps every fact the citations below rely on: the complete
event-type set (with `message_start` / `message_update` counted rather than
listed, since those are the bulk of the stream), `stopReason` and
`errorMessage` on failed turns, `tool_execution_*` results and errors,
`queue_update` steering/follow-up payloads, and the session header
(`version`, `id`, `cwd`). Assistant prose is truncated to 160 chars per
message — long enough to quote the cited result strings, short enough that
the digests stay reviewable.

Harness lives at `extensions/task-orchestrator/verify-102/`. Run dir for
flag-on scenarios: `verify-102/run/.pi/settings.json` (inside the harness)
contains `{"taskOrchestrator":{"controlChannel":true}}`. Flag-off run dir
`verify-102/run-off/` has NO settings.json (flag defaults OFF).

## Acceptance criteria

| # | Criterion | Result | Evidence |
|---|-----------|--------|----------|
| 1 | Mid-run steer visible in output + final answer | **PASS** | `evidence/distilled/steer-session.json`, `evidence/steer-extracted.json` — task pueue:1100 ran under `runner.ts`; `bg_task action=steer` returned "Steer queued by the runner (request req-05fe023d…)"; final assistant answer was `STEERED_OK` (the correction), not the original `STAGE1_DONE`. |
| 2 | Follow-up queued during steer applied after; final answer reflects it | **PASS** | `evidence/distilled/followup-after-steer-session.json` — steer "…STEER_PHASE…" then follow-up "…append FOLLOWUP_SEEN"; final answer was exactly `STEER_PHASE\nFOLLOWUP_SEEN`. |
| 3 | Pre-start steer applied when runner starts | **PASS** | `evidence/distilled/prestart-session.json` — task dispatched with `delay=20s`; steer sent immediately (task still queued/stashed) returned "queued — the runner has not reported an outcome yet; it will be applied on its next watch tick"; `queue_update` event shows the steering message pending before turn 1; final answer `PRESTART_STEERED`. |
| 4a | Steer vs FINISHED subagent refuses, distinct reason | **PASS** | `evidence/distilled/refusals2-session.json`: `Steer refused for pueue:1102: pueue:1102 is no longer running (state: done) — there is no live turn to steer. Dispatch a new task instead.` |
| 4b | Steer vs SHELL job refuses, distinct reason | **PASS** | `evidence/distilled/refusals2-session.json`: `Steer refused for pueue:1101: pueue:1101 is a shell task, not a subagent — it has no model turn to steer.` (shell was still running `sleep 60`). |
| 5 | Flag OFF produces child identical to today's | **PASS** | `flagon-extracted.json` vs `flagoff-extracted.json` command lines below. |
| 6 | Runner session file + transcript same shape; resume works | **PASS** | `evidence/distilled/runner-session.json` (distilled from the 7-line `runner-session.jsonl`, `{"type":"session","version":3,…}` header) written by `runner.ts --session <path>`; `pi --session <path>` resumed it and correctly recalled `SESSION_SHAPE_OK` (`evidence/distilled/resume-events.json`). |
| 7 | Five research open questions answered | **PASS** | See `research-answers.md`. |
| 8 | Exercised through real dispatch path at least once | **PASS** | Every scenario above used the real `subagent` tool → pueue → runner path. |

## Flag OFF vs ON command lines (verbatim)

**ON** (`verify-102/run`, settings `controlChannel:true`):
```
script -q -c '[REDACTED-HOME]/.nvm/versions/node/v24.18.1/bin/node '\''[REDACTED-HOME]/.pi/agent/.worktrees/verify%2Ftask-orchestrator-cc-102/extensions/task-orchestrator/subagents/runner.ts'\'' --mode json -p --no-session --model magpie/group/router-coding --thinking off --append-system-prompt /tmp/pi-bg-tasks/prompts-bg-w32WnP/prompt-test-engineer-1794343183780.md '\''Task: Reply with exactly the word FLAG_ON_DONE and nothing else. Do not use any tools.'\''' /dev/null
```

**OFF** (`verify-102/run-off`, no settings.json):
```
script -q -c '[REDACTED-HOME]/.nvm/versions/node/v24.18.1/bin/node [REDACTED-HOME]/.bun/bin/pi --mode json -p --no-session --model magpie/group/router-coding --thinking off --append-system-prompt /tmp/pi-bg-tasks/prompts-bg-7qmOqs/prompt-test-engineer-1794343234874.md '\''Task: Reply with exactly the word FLAG_ON_DONE and nothing else. Do not use any tools.'\''' /dev/null
```

Differences: ON runs `node …/subagents/runner.ts` (the runner, which requires
and receives `PI_AGENT_INBOX`); OFF runs `node [REDACTED-HOME]/.bun/bin/pi`
(plain pi CLI, no runner, no inbox minted). Both produced the same final
answer `FLAG_ON_DONE`. The flag is read fresh from disk at dispatch time, so
flipping `verify-102/run/.pi/settings.json` took effect on the next dispatch
with no parent restart (verified: the flag-on and flag-off sessions were
separate processes and picked up their respective settings).

## Reproduce

```
cd [REDACTED-HOME]/.pi/agent/.worktrees/verify%2Ftask-orchestrator-cc-102/extensions/task-orchestrator/verify-102
python3 session.py <label> scenarios/<label>.json <timeout> [cwd]
python3 extract.py <label>
```

`session.py` runs one headless pi session (cwd defaults to `./run`; pass
`./run-off` as the 4th arg for the flag-off run). `extract.py` pulls command
lines, steer/follow-up results, child-log tails and turn texts out of the raw
`*-session.out` JSONL into `*-extracted.json`. `distill.py` projects the same
raw stream into `evidence/distilled/*.json` (kept for citation; the raw
stream itself is gitignored):

```
python3 distill.py [evidence_dir] [out_dir]   # defaults: evidence/ -> evidence/distilled/
``` Scenario step files:
`scenarios/{steer,followup-after-steer,prestart,refusals2,flagon,flagoff,q2-followup-end,q5-window}.json`.
`refusals.json` was superseded by `refusals2.json` (the first let the shell
`sleep 30` finish before the steer, so both refusals were "done"; refusals2
steers the shell while it is still running).

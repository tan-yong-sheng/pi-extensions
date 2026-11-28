# Issue #102 — live end-to-end verification results

Recorded during issue #102 (subagent control channel). Every scenario drove the
REAL dispatch path: a headless `pi` session (PTY via `script(1)`,
`PI_CODING_AGENT_DIR` = a harness-local agent dir) called the `subagent` tool
with `background=true`, which went through `dispatchTask` → `pueue add`
(Stashed) → `pueue env set PI_AGENT_INBOX` → `pueue start`. The child ran under
the pueue daemon against `magpie/group/router-coding`.

**Provenance.** These results were produced at commit `eaf14ff`. Two things in
this record are historical and must not be repeated as current practice:

- At `eaf14ff` the harness drove steering through `bg_task action=steer`. That
  surface no longer exists: steering and follow-up live on
  `subagent id=<task> op=steer|followup`, and `bg_task` keeps only read-only
  `status`/`list`/`wait`/`kill`/`inbox`.
- At `eaf14ff` the harness compared a `run` dir carrying
  `{"taskOrchestrator":{"controlChannel":true}}` against a `run-off` dir with no
  settings. **No TypeScript code ever read that key** (`grep controlChannel` over
  `extensions/*.ts` returns nothing), so the "flag off" run proved nothing about
  the product; it only compared two command lines produced by test scaffolding
  that has since been deleted. Criterion 5 below is kept as a record of that
  comparison, not as a supported check.

The raw
evidence files (`*-session.out`, `*-extracted.json`, `*-events.jsonl`) were
committed in that commit and live on in git history, not in this skill:

```sh
git show eaf14ff --stat -- extensions/task-orchestrator/verify-102
git show eaf14ff:extensions/task-orchestrator/verify-102/evidence/steer-session.out
```

The harness itself is now `scripts/session.py` + `scripts/extract.py` in this
skill; it was re-pointed away from the deleted worktree path, so a re-run needs
`ORCH_AGENT_DIR` and a run dir from `scripts/setup-run-dir.sh` but no historical
paths. Committed digests of the cited streams are in `evidence/distilled/`
(`runner-session-events.json`, `plainpi-events.json`, `steer-session.json`,
`q2-followup-end-session.json`, etc.) — cite those; regenerate with
`scripts/distill.py` after a fresh round.

## Acceptance criteria

| # | Criterion | Result | Evidence |
|---|-----------|--------|----------|
| 1 | Mid-run steer visible in output + final answer | **PASS** | `steer-session.out`, `steer-extracted.json` — task pueue:1100 ran under `runner.ts`; `bg_task action=steer` returned "Steer queued by the runner (request req-05fe023d…)"; final assistant answer was `STEERED_OK` (the correction), not the original `STAGE1_DONE`. |
| 2 | Follow-up queued during steer applied after; final answer reflects it | **PASS** | `followup-after-steer-session.out` — steer "…STEER_PHASE…" then follow-up "…append FOLLOWUP_SEEN"; final answer was exactly `STEER_PHASE\nFOLLOWUP_SEEN`. |
| 3 | Pre-start steer applied when runner starts | **PASS** | `prestart-session.out` — task dispatched with `delay=20s`; steer sent immediately (task still queued/stashed) returned "queued — the runner has not reported an outcome yet; it will be applied on its next watch tick"; `queue_update` event shows the steering message pending before turn 1; final answer `PRESTART_STEERED`. |
| 4a | Steer vs FINISHED subagent refuses, distinct reason | **PASS** | `refusals2-session.out` turn 5: `Steer refused for pueue:1102: pueue:1102 is no longer running (state: done) — there is no live turn to steer. Dispatch a new task instead.` |
| 4b | Steer vs SHELL job refuses, distinct reason | **PASS** | `refusals2-session.out` turn 2: `Steer refused for pueue:1101: pueue:1101 is a shell task, not a subagent — it has no model turn to steer.` (shell was still running `sleep 60`). |
| 5 | Flag OFF produces child identical to today's | **HISTORICAL — not repeatable** | `flagon-extracted.json` vs `flagoff-extracted.json` command lines below. The setting was test scaffolding; no product code read it. |
| 6 | Runner session file + transcript same shape; resume works | **PASS** | `runner-session.jsonl` (7-line JSONL, `{"type":"session","version":3,…}` header) written by `runner.ts --session <path>`; `pi --session <path>` resumed it and correctly recalled `SESSION_SHAPE_OK` (`resume-events.jsonl`). |
| 7 | Five research open questions answered | **PASS** | See `research-answers-102.md`. |
| 8 | Exercised through real dispatch path at least once | **PASS** | Every scenario above used the real `subagent` tool → pueue → runner path. |

## Historical: the removed flag comparison (verbatim, worktree paths as recorded)

Keeping these two command lines because they are the only record of why the
control-cwd comparison was dropped.

**ON** (`run`, settings `controlChannel:true`), from `flagon-extracted.json`:

```
script -q -c '/home/tys203831/.nvm/versions/node/v24.18.1/bin/node '\''/home/tys203831/.pi/agent/.worktrees/verify%2Ftask-orchestrator-cc-102/extensions/task-orchestrator/subagents/runner.ts'\'' --mode json -p --no-session --model magpie/group/router-coding --thinking off --append-system-prompt /tmp/pi-bg-tasks/prompts-bg-w32WnP/prompt-test-engineer-1794343183780.md '\''Task: Reply with exactly the word FLAG_ON_DONE and nothing else. Do not use any tools.'\''' /dev/null
```

**OFF** (`run-off`, no settings.json), from `flagoff-extracted.json`:

```
script -q -c '/home/tys203831/.nvm/versions/node/v24.18.1/bin/node /home/tys203831/.bun/bin/pi --mode json -p --no-session --model magpie/group/router-coding --thinking off --append-system-prompt /tmp/pi-bg-tasks/prompts-bg-7qmOqs/prompt-test-engineer-1794343234874.md '\''Task: Reply with exactly the word FLAG_ON_DONE and nothing else. Do not use any tools.'\''' /dev/null
```

Differences: ON runs `node …/subagents/runner.ts` (the runner, which requires
and receives `PI_AGENT_INBOX`); OFF runs `node /home/tys203831/.bun/bin/pi`
(plain pi CLI, no runner, no inbox minted). Both produced the same final answer
`FLAG_ON_DONE`. The behaviour change came from the *harness* — a settings file
that only the test scaffolding honoured — not from the product, which is why the
scenario and both run dirs were removed. The live channel is exercised today by
`scenarios/dispatch.json`: the runner command line is the positive observable,
and `scenarios/refusals.json` supplies the negative control.

## Reproduce

```sh
cd extensions/.agents/skills/verify-task-orchestrator
sh scripts/setup-run-dir.sh
export ORCH_AGENT_DIR=<agent dir with working auth, and this checkout>
export ORCH_AGENT=<agent defined under agents/>
python3 scripts/session.py <label> scenarios/<label>.json <timeout> [cwd]
python3 scripts/extract.py <label>
```

`session.py` runs one headless pi session (cwd defaults to `./run`). `extract.py` pulls command
lines, steer/follow-up results, child-log tails and turn texts out of the raw
`*-session.out` JSONL into `*-extracted.json`. Scenario
`q5-window.json` varies the steer timing against process exit; run it more than
once and read the state transitions rather than expecting one fixed outcome.
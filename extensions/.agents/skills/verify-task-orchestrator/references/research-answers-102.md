# Issue #102 — answers to research §8 open questions

> Provenance: these answers were produced at commit `eaf14ff`. The raw evidence
> files they cite (`extensions/task-orchestrator/verify-102/evidence/…`) are not
> in this skill; read them from that commit, e.g.
> `git show eaf14ff:extensions/task-orchestrator/verify-102/evidence/runner-session-events.jsonl`.
> Small committed digests of the same streams live in this skill at
> `evidence/distilled/` (e.g. `runner-session-events.json`, `plainpi-events.json`,
> `q2-followup-end-session.json`) — prefer those for citation. The harness that
> produced them is `scripts/` in this skill.

Each answer cites the evidence file under `extensions/task-orchestrator/verify-102/evidence/`. All runs
used the real dispatch path (headless pi → `subagent` tool → pueue → runner)
against `magpie/group/router-coding` unless noted.

## Q1 — Does `createAgentSession` produce the same event stream as `pi --mode json`?

**Answer: Yes — identical event-type set on real runs.**

The runner child (through `runner.ts`) and a plain
`pi --mode json -p --no-session` child (direct, no runner) both emit exactly the
same set of top-level event types:

```
agent_end, agent_settled, agent_start, message_end, message_start,
message_update, session, turn_end, turn_start
```

Evidence: `extensions/task-orchestrator/verify-102/evidence/runner-session-events.jsonl` (runner,
`runner.ts --session …`) vs `extensions/task-orchestrator/verify-102/evidence/plainpi-events.jsonl`
(plain `pi --mode json -p --no-session`). A scripted set comparison returned
`identical: True` with empty runner-only and plain-only diffs. The runner's
`session` header is byte-shaped like the CLI's
(`{"type":"session","version":3,"id":…,"cwd":…}`). The runner's event
projection (`projectEvent` in `subagents/runner.ts`) is a faithful port of
the CLI's `toJsonEvent` for every event the log readers consume; the only
deliberate difference (dropping a malformed `message_update` instead of
throwing) is not observable on well-formed runs.

## Q2 — Does a `followUp` delivered after the run end keep the process alive long enough to act on it?

**Answer: Yes. A follow-up queued while the run is live triggers a SECOND turn
before the process exits; the runner's exit drain (`agent.continue()`) runs it.**

Scenario `q2-followup-end`: dispatched a subagent whose task was "Reply with
exactly FIRST_ANSWER… finish quickly", then immediately sent
`bg_task action=followup` ("Now reply with exactly SECOND_TURN_RAN"). The
runner reported `Follow-up queued by the runner (request req-a8f87ec8…)` and
the child produced TWO assistant turns in one process:

- turn 1 answer: `FIRST_ANSWER`
- turn 2 answer (the follow-up): `SECOND_TURN_RAN`

Evidence: `extensions/task-orchestrator/verify-102/evidence/q2-followup-end-session.out` turn 3 (the
`bg_task action=status … logLines=all` result enumerating both turns) and
`q2-followup-end-extracted.json`. The `@@task-orchestrator-follow-up …
disposition=queued` marker appears between turn 1 and turn 2 in the child log.
The process stayed alive for the queued turn and then settled
(`agent_settled, aborted:false`). So `followUp` is not a blind "pending" — the
session's settle loop / exit drain runs the queued message before exit.

## Q3 — Does `/reload` of the parent session affect a child runner?

**Answer: No — a parent `/reload` does not kill or restart the child runner;
the child is an independent OS process owned by pueue.**

Evidence is code-level plus design (a live headless `/reload` cannot be driven
in `pi -p` mode, so this is the one answer not observed on a live reload):

- `index.ts` `pi.on("session_shutdown")`: on `event.reason === "reload"` the
  handler returns early (index.ts ~line 1787) BEFORE `stopSessionTasks` /
  group removal, explicitly so tasks survive reload.
- The runner child is a separate process spawned by pueue (`node runner.ts …`),
  not a thread of the parent; the parent's in-process reload cannot signal it.
- The child's result delivery is a separate path (delivery.ts) with its own
  reload-loss handling (settled-row drop is skipped on reload so same-id rows
  still deliver).

Gap: not observed on a live `/reload` (headless `-p` has no reload command);
the answer rests on the shutdown-handler code path and the process-isolation
design. The feature's own docs state "tasks survive /reload".

## Q4 — How do `steer` and `followUp` interact with a child that has no model or auth?

**Answer: The runner does not re-validate model/auth on the steer/follow-up
path; a bad model surfaces as a normal `message_end` error on the event stream
(stopReason `error`), the process still exits 0, and the inbox is CLOSED — so a
subsequent steer/follow-up is refused ("inbox is closed" / "no longer running").**

Direct runner test `noauth`: `runner.ts --model magpie/nonexistent/model-xyz`
emitted `{"type":"message_end",…,"stopReason":"error","errorMessage":"404 …
magpie knows no model …"}` then `agent_settled` and exited 0 (same contract as
`pi --mode json -p`: only text mode inspects stopReason). The control inbox
was left with a `CLOSED` marker. Submitting a steer to that CLOSED inbox via
`submitControlRequest` returned `{"ok":false,"reason":"inbox is closed"}`
(evidence: `noauth-events.jsonl`, `noauth-stderr.txt`, and the inline
`submitControlRequest` probe). So steer/followUp neither crash nor hang on a
model/auth failure; they degrade to the same refusal the parent already gives
for a finished task.

## Q5 — What is the window between "child exits" and "pueue records the exit"?

**Answer: A steer written in that window is REFUSED, never silently lost — by
two independent guards.**

- Parent side (`deliverControlRequest` in `control-client.ts`): if the daemon
  already reports `state: done`, the steer is refused with
  "no longer running (state: done) — there is no live turn to steer" (observed
  live in `q5-window-session.out`: polls went running→running→done, then the
  steer was refused with exactly that text).
- Inbox side (`submitControlRequest` in `control-inbox.ts`): the runner
  publishes a `CLOSED` marker in the inbox's final critical section
  (`closeControlInboxIfEmpty`). Any submit after that is refused with
  `"inbox is closed"` (observed directly against a CLOSED inbox). A request
  that committed BEFORE the close is drained by the runner's exit loop
  (`applySteerRequests`/`applyFollowUpRequests` + `agent.continue()`), so it is
  applied, not lost.

The two guards cover the window from both ends: before pueue records `done`
the inbox is already CLOSED (submit refused); after pueue records `done` the
parent refuses before touching the inbox. There is no interleaving that
strands an accepted request — this is exactly the property the #107 "close the
remaining control-inbox defects" merge added.

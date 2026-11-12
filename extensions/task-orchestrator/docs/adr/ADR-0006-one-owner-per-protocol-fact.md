# ADR-0006: One owner per protocol fact

Status: accepted (2026-11-12)
Scope: `task-orchestrator` extension — the control-channel protocol and the surfaces that read it

Does not amend any earlier ADR. It records where a protocol fact may be
written down, and what a change that touches a protocol's fact list costs.

## Context

The control channel is a protocol with facts that must agree across the
parent that submits requests, the child that consumes and applies them,
the parent that polls for outcomes, and the overlay that reports inbox
state.

When the feature landed, those facts were written down more than once:

- The two request lanes' marker, lane word, and log-line shape were
  defined in `subagents/control-inbox.ts` and restated as a table in
  `subagents/control-client.ts`.
- The `consumed/` directory name was defined in `subagents/control-inbox.ts`
  and hardcoded again in `ui/inbox-state.ts`, which also carried its own
  copy of the file-counting rule.
- The "this task is not a subagent" and "this task has no recorded inbox"
  refusals were written three times — in the status report, the cancel,
  and the delivery path — with three slightly different texts.
- The outcome-poll deadline had two values: a 30s default in the client
  module and a 10s override in the action module. The override won in
  production, so the 30s default was prose a maintainer would have
  "fixed" in the wrong place.
- `bg_task`'s schema advertised a `message` parameter that the tool
  never read.

None of these were bugs. They were places where a future change could be
made in one copy and not the other, and nothing would say so.

A second class of duplication was not about facts at all: the runner's
two lane-apply functions were the same function written twice, differing
only in the lane literal, the session method, and the log-line function.
A third copy of the same shape appeared in the exit drain.

## Decision

**A protocol fact has exactly one owner, and every other module reads it
from there.**

Concretely, for the control channel:

1. **The protocol module owns the facts.** `subagents/control-inbox.ts`
   owns the lane table (kind, marker, lane word, log-line builder), the
   directory names, the request grammar, and the file-counting rule.
   Callers read them; they do not restate them.
2. **A lane is a value, not a branch.** Both lanes' behaviour is one
   function parameterized by the lane. A new lane is a new entry in the
   lane table, not a new copy of the lane's logic.
3. **A refusal has one wording per cause.** The cause is the value; the
   text that describes it is defined once. Surfaces add their own clause
   for what they were trying to do.
4. **A tunable has one value.** Two numbers for one setting is a defect
   even when only one of them is reachable.
5. **A schema advertises only what the tool uses.** A parameter that
   the tool ignores is a lie in the schema — the model's view of a tool
   is its schema.

The rule is about **facts that must agree**, not about code size.
Two modules that compute the same value independently are fine when the
value is genuinely local; they are not fine when both are reading the
same protocol.

### What this does NOT say

- It does not require one module per concept. The lane table and the
  refusal texts live in different modules because they answer different
  questions.
- It does not forbid a caller from re-deriving something locally when
  the derivation is stable and the value is not protocol state.
- It does not require an abstraction when two call sites happen to look
  alike. A shared helper earns its place when the shared thing must not
  drift.

## Rationale

1. **Duplicated facts drift silently.** Nothing in the compiler, the
   type checker, or the test suite knows that two files are supposed to
   agree. The drift shows up as a wrong answer at runtime, in the lane
   that is hardest to test.
2. **The marker/lane-word pairing is the dangerous case.** A steer line
   satisfying a follow-up poll would tell the parent a follow-up was
   applied when it was steered. That is exactly the failure that two
   independent copies of the lane table would eventually produce.
3. **A refusal the caller cannot interpret is a failure in disguise.**
   "Cannot deliver" has several causes with several fixes. Three
   slightly different texts for two causes already existed; the third
   copy had dropped a clause.
4. **A second value for one tunable misleads the maintainer.** The
   30s/10s pair would have been "fixed" by editing whichever copy the
   maintainer happened to read.
5. **A schema is a promise.** An advertised parameter that does
   nothing teaches the caller that the parameter exists on this tool.

## Consequences

- A change to the lane table (a new marker, a new lane, a changed log
  shape) is a change to `subagents/control-inbox.ts` only. The runner,
  the client, and the action pick it up.
- A change to the request grammar, the directory layout, or the
  exactly-once claim rule stays in `subagents/control-inbox.ts`. The
  overlay's `ui/inbox-state.ts` reads the consumed count through
  `countConsumedFiles` rather than re-deriving the layout.
- The `bg_task` schema no longer advertises `message`. Steering lives on
  the `subagent` tool — that is ADR-0005's rule, and this ADR makes the
  schema agree with it.
- The two lane-apply functions in `subagents/runner.ts` are one
  function. A future third lane is an entry in the lane table.
- A new surface that needs the control channel asks the protocol module
  for the facts it needs. If the module cannot answer without a new
  export, the export belongs to the protocol module — not to the caller.
- The control-channel test fixtures build inboxes through the protocol
  API (`createControlInboxAt`, `submitControlRequest`) rather than
  hand-building the directory layout. A hand-built fixture is a copy of
  the layout, and a copy of the layout is what this ADR exists to
  prevent.

## Evidence

- `subagents/control-inbox.ts` — the lane table (`CONTROL_LANES`), the
  directory names (`CONSUMED_DIR`, `REJECTED_DIR`), the shared
  file-counting rule
  (`countConsumedFiles`), and the optional lock timeout on
  `submitControlRequest` / `closeControlInbox`.
- `subagents/control-client.ts` — `resolveControlInbox` and
  `REFUSAL_TEXT` (one wording per refusal cause); `CONTROL_DEADLINE_MS`
  (one value for the outcome-poll deadline).
- `subagents/runner.ts` — `applyLaneRequests` (one implementation for
  both lanes), parameterized by the lane from the protocol module.
- `ui/inbox-state.ts` — reads the delivered count through
  `countConsumedFiles`; no local copy of the file rule or the layout.
- `index.ts` — the `bg_task` schema no longer declares `message`; the
  duplicate local `InboxOp` type is gone (the one in
  `subagents/inbox-action.ts` is the only definition).
- The two lane-apply functions were byte-identical apart from the lane
  literal, the session method, and the log-line function
  (`runner.ts:506` and `runner.ts:537` before this change).

## Related

- ADR-0005 — parameter placement across tool surfaces. It decided
  *which tool* owns the mutating operations; this ADR decides *which
  module* owns the facts they use.
- `subagents/control-inbox.ts` — the protocol; one owner for the
  request shape, the lane table, the layout, and the atomic write.
- `subagents/control-client.ts` — the parent side; one wording per
  refusal cause, and the lane parse helpers read the marker and lane word
  from the protocol module rather than restating them.
- `subagents/runner.ts` — the child side; one lane-apply implementation.
- `ui/inbox-state.ts` — the overlay side; reads the protocol, does not
  restate it.
- `CODING_STANDARDS.md` §9 — the short form of this rule, for future
  authors who will not read this ADR first.

# ADR-0005: Parameter placement follows task applicability

Status: accepted (2026-11-12)
Scope: `task-orchestrator` extension — the `bg_task` and `subagent` tool surfaces

Does not amend any earlier ADR. It records a placement rule that the
control-channel work (commits `fdf1f47`, `044ee31`) established in
practice but left only in prose.

## Context

This extension exposes two task-management tools:

- **`bg_task`** manages *every* background task: shell commands and
  subagents alike. Its actions are `start`, `status`, `kill`, `list`,
  `cleanup`, `restart`, `wait`, `inbox`.
- **`subagent`** dispatches and, on this branch, also *controls*
  subagents. Its parameters include `id`, `op`, and `message`.

The control channel (the per-subagent file inbox that accepts `steer`,
`followup`, and `close` requests) is a property of a **subagent**, not of
a background task in general. Only subagent dispatches mint an inbox:
`dispatch/task-dispatch.ts` computes `wantsInbox`, and shell dispatches
do not get one. A shell task has no model turn to steer, no turn
boundary to interrupt, and no inbox path recorded on its dispatch blob.

This asymmetry creates a placement hazard. A management operation that
is only meaningful for one kind of task cannot live on the tool that
covers both kinds without being permanently half-functional: on the
wrong task kind it must either be refused at runtime or silently do
nothing. Both outcomes are worse than the operation not existing on
that tool, because the caller sees a parameter that *looks* general and
has to discover its limits through a failure.

The control channel hit this exactly. Steering first landed on
`bg_task action=inbox op=steer`, where it worked for subagents and was
refused for shell tasks — a parameter that appeared to be a general
background-task capability but was actually subagent-only. Commit
`fdf1f47` moved the mutating operations to the `subagent` tool and left
`bg_task action=inbox` read-only.

That fix was applied to the control channel alone. Nothing in the
repository records the *rule* that produced it, so the next parameter
proposal has no principled place to look. Without the rule, the natural
default is "add it to `bg_task`, since `bg_task` is the task-management
tool" — which is exactly the failure mode the fix removed.

## Decision

**A new management or control parameter is placed on the tool whose task
kinds it can legitimately act on.**

Concretely, for any new operation:

1. **Applies to every task kind** (shell and subagent) → `bg_task`.
   Examples that already live there: `status`, `kill`, `restart`,
   `wait`, `list`, `cleanup`.
2. **Applies to one task kind only** (subagent, or shell) → that kind's
   own tool. `subagent` is the only such tool today, and it owns the
   control channel: `op=read|steer|followup|close` with `id=` naming an
   already-dispatched background subagent.
3. **Applies to no task kind** → do not add it.

Two corollaries:

- **A general tool may expose a read-only view of a narrower tool's
  capability**, but never the mutating operations. `bg_task action=inbox
  op=read` is the sanctioned example: it keeps spec requirement 44
  working (a subagent dispatched by another extension or a chain link
  stays inspectable) without putting steering on a tool where steering
  is often invalid.
- **The mutating operation has exactly one home.** `bg_task action=inbox`
  refuses `steer`/`followup`/`close` and returns the exact `subagent`
  call to use instead. There is one way to steer, and it is stated in
  the tool's own description.

The rule is about **applicability**, not convenience. A parameter that
would work for most tasks but is invalid for some does not belong on the
general tool — "works most of the time" is the failure mode, not a
mitigation.

### Where the rule is recorded

The rule lives in three places, matching how ADR-0001's seam budget is
recorded in ADR-0004 plus `CODING_STANDARDS.md` §2:

1. **This ADR** — the decision and its rationale.
2. **`CODING_STANDARDS.md`** — a short §9 stating the rule for future
   authors who will not read this ADR first.
3. **A mechanical check** — a test that fails when the two tools' control
   surfaces overlap in a mutating operation. Without this the rule is
   prose, and prose does not survive the next feature.

## Rationale

1. **A parameter that cannot act is a lie in the schema.** The model's
   view of a tool is its schema. `op=steer` on `bg_task` advertises
   "you can steer background tasks", and the truth — "you can steer
   background *subagents*, and only those that have an inbox" — is
   several sentences away, in prose the caller may not read before
   calling. Refusing at runtime is better than a silent no-op, but it
   still costs the caller a failed call to learn something the schema
   could have told it.

2. **The failure is not symmetric.** When a parameter is misplaced, the
   cost lands on the task kind that cannot use it. On `bg_task`, that
   kind is shell commands — the majority of background tasks. A caller
   who reads the schema reasonably concludes that steering works on
   background tasks generally, then discovers otherwise through a
   refusal. Placing the operation on `subagent` makes the narrowing
   structural: you cannot reach the shell-task case at all, because the
   tool that owns steering only accepts subagent ids.

3. **The mutating operation should live where the thing is created.**
   `subagent` is the tool that creates subagents. A caller steering a
   subagent is, in the general case, the same caller that dispatched it
   and holds the same mental model of the run. The `subagent` tool's
   description already explains dispatch semantics, background behavior,
   and chain ordering; the control channel's `id=`/`op=`/`message=`
   parameters belong in that same mental context, not split across two
   tools whose docs must then be reconciled.

4. **One home avoids drift.** Two tools offering the same mutating
   operation means two schema entries, two descriptions, two refusal
   paths, and two places to change when the protocol evolves. The
   `subagents/inbox-action.ts` module already demonstrates the right
   shape for shared logic: one implementation (`runInboxAction`),
   dispatched to by two callers, with only the *surface* differing.
   When the surfaces are genuinely different — one mutating, one
   read-only — one implementation with two entry points is still
   correct; the mistake is exposing both mutating paths.

5. **Read-only cross-tool visibility is legitimate and useful.** The
   reason `bg_task action=inbox op=read` survives is real, not
   defensive: spec requirement 44 says the capability is a property of
   the *subagent*, not of one dispatch path. A subagent dispatched by a
   chain link or another extension must remain inspectable by a caller
   holding only a `bg_task` view. Removing the read path would trade a
   real capability for tidiness.

## Consequences

- The `subagent` tool is the only place a caller steers, queues a
  follow-up, or closes a control inbox. `bg_task action=inbox` is a
  status view. Any future proposal for another mutating
  background-task operation must first answer: *does this apply to
  shell tasks?* If no, it does not go on `bg_task`.
- A parameter that applies to only some task kinds is not "put on both
  tools". Putting it on both would create the drift the rule exists to
  prevent. Pick the narrow owner.
- The rule is a placement decision, not an API freeze. A future change
  that gives shell tasks a control inbox (for example, a genuinely
  steerable non-model worker) would move the boundary: `steer` would
  then apply to every task kind and would move to `bg_task`. That
  change would be a new ADR, not a quiet edit.
- The `subagent` tool's `id=`/`op=`/`message=` parameters have a
  second job: `id=` alone switches the call from *dispatch* to
  *control*. That dual role is acceptable because the control target is
  always a subagent, but it does mean the `subagent` tool has two
  modes rather than one. This is a known cost, recorded here so it is
  not rediscovered as a surprise.
- The mechanical check is **not part of this ADR's landing**. The
  decision is accepted on its own merits; the check lands as a separate
  verifiable step, so a failure in the check never blocks the
  documented intent. This mirrors how ADR-0001's budget was separated
  from the gate that enforces its *quality* — "the gate enforces the
  quality of the seam, not its size".

## Evidence

- **The inbox is subagent-only.** `dispatch/task-dispatch.ts` gates inbox
  minting behind `wantsInbox`; shell dispatches skip it. The minted path
  is `<bgTasksTmpDir()>/agent-<sessionHash12>-<pueueId>.inbox/`
  (`mintRunControlInbox`, `subagents/control-inbox.ts`), recorded on the
  dispatch blob as `controlInbox` (`model/dispatch-entry.ts`).
- **The runner refuses to start without an inbox.**
  `subagents/runner.ts` reads `PI_AGENT_INBOX` and exits with "PI_AGENT_INBOX
  is not set — refusing to start an unsteerable runner" when it is
  absent. A steerable task is therefore a runner, and a runner is a
  subagent.
- **The placement fix.** Commit `fdf1f47` ("make subagent tool the
  primary control-channel surface") added `subagents/inbox-action.ts`
  (shared `runInboxAction` / `parseInboxOp`) and moved `op=steer`,
  `op=followup`, `op=close` onto `subagent` with `id=` and `message=`.
  `bg_task action=inbox` became read-only: `index.ts` refuses a
  mutating op with the exact `subagent id=pueue:42 op=steer
  message="..."` call to use instead.
- **The refusal is not silent.** `index.ts` — `bg_task action=inbox is
  read-only. Use the subagent tool to steer: subagent id=<id>
  op=<op> message="..."`.` The refusal names the correct call.
- **The read path exists for a stated reason.** The `subagent` tool's
  own description records it: "Only background subagents have an inbox —
  a foreground subagent or a shell task cannot be steered." Spec
  requirement 44 ("the capability is a property of the subagent, not of
  one dispatch path") is what keeps `bg_task action=inbox op=read`.
- **Spec stories that match the rule.** Story 25 ("a steering action on
  a task that is not a subagent to be refused with a clear reason") and
  story 37 ("a background subagent to still be killable and restartable
  through the existing `bg_task` actions, so that steering does not
  introduce a second lifecycle") together say the same thing this ADR
  says: control operations are subagent-specific, lifecycle operations
  are not.
- **Implementation shape.** `subagents/inbox-action.ts` is SDK-free and
  takes the task, the delivery lookup, and the log reader as inputs, so
  both callers share one implementation without either owning the
  protocol. The protocol itself has one owner
  (`subagents/control-inbox.ts`), per spec story 46.

## Related

- Spec: `docs/specs/subagent-control-channel.md` — "The user surface is
  tool actions first" (the surface this ADR places), plus stories 25,
  37, and 44.
- `extensions/task-orchestrator/CODING_STANDARDS.md` — §9 carries the
  rule in the form future authors will actually read; §2 carries
  ADR-0001's and ADR-0004's seam budget, the precedent for pairing an
  ADR with a standards line and a gate.
- `extensions/task-orchestrator/subagents/inbox-action.ts` — the shared
  implementation both surfaces call.
- `extensions/task-orchestrator/subagents/control-inbox.ts` — the
  protocol; one owner for request shape, validation, atomic write, and
  consumption.
- ADR-0001 (no broad pi-SDK abstraction), ADR-0002 (`/subtask` forks the
  live session), ADR-0003 (`/subtask` blank fallback), ADR-0004 (runner
  joins the SDK seam) are unaffected: none of them decide where a
  management parameter lives.

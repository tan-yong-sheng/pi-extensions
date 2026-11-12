# ADR-0005: Parameter placement follows task applicability

Status: accepted (2026-11-12)
Scope: any tool surface where a general tool and a narrower tool cover overlapping task kinds

Does not amend any earlier ADR. It records a placement rule for management and control parameters that the control-channel work established in practice but left only in prose.

## Context

When two tools cover overlapping sets of task kinds — one general, one narrower — a management or control parameter has a placement problem:

- If it lives on the general tool, callers see a parameter that *looks* broadly applicable but may be invalid on some task kinds. It must be refused at runtime or silently no-op there — both worse than not existing.
- If it lives only on the narrower tool, the narrowing is structural: callers cannot even reach the invalid case.

The task-orchestrator extension hit this with its control channel (`steer`/`followup`/`close`). The `bg_task` tool covers every background task (shell and subagent alike), but the control inbox is minted only for subagents — a shell task has no model turn to steer. Steering first landed on `bg_task action=inbox op=steer`, where it worked for subagents and was refused for shell tasks: a parameter that appeared general but was actually subagent-only. Commit `fdf1f47` moved the mutating operations onto the `subagent` tool and left `bg_task action=inbox` read-only.

That fix was applied to the control channel alone. Nothing recorded the rule that produced it, so the next parameter proposal has no principled place to look.

## Decision

**A management or control parameter is placed on the tool whose task kinds it can legitimately act on.**

For any new operation:

1. **Applies to every task kind a tool covers** → that tool.
2. **Applies to only some task kinds** → the tool that owns those kinds, and only that tool.
3. **Applies to no task kind** → do not add it.

Two corollaries:

- **A general tool may expose a read-only view of a narrower tool's capability, but never the mutating operations.** Read-only cross-tool visibility is legitimate; mutating operations have exactly one home.
- **The mutating operation has exactly one home.** Two tools offering the same mutating operation means two schema entries, two descriptions, two refusal paths, and two places to change when the protocol evolves. One shared implementation can serve both surfaces; the mistake is exposing both mutating paths.

The rule is about **applicability**, not convenience. A parameter that works for most tasks but is invalid for some does not belong on the general tool — "works most of the time" is the failure mode, not a mitigation.

### Where the rule is recorded

The rule is currently recorded in two places:

1. **This ADR** — the decision and its rationale.
2. **`CODING_STANDARDS.md`** — a short section stating the rule for future authors who will not read this ADR first.

A third location is **planned, not yet in place**: a mechanical check — a test that fails when two tools' surfaces overlap in a mutating operation. Without it the rule is prose, and prose does not survive the next feature. That check lands as a separate change; until it does, this ADR and the standards section are the whole of the rule's enforcement.

## Rationale

1. **A parameter that cannot act is a lie in the schema.** The model's view of a tool is its schema. A mutating parameter on a general tool advertises broad applicability; the truth — "valid for some task kinds only" — lives in prose the caller may not read before calling. Refusing at runtime is better than a silent no-op, but still costs the caller a failed call to learn something the schema could have told it.

2. **The failure is not symmetric.** When a parameter is misplaced, the cost lands on the task kind that cannot use it — typically the majority of what the general tool handles.

3. **The mutating operation should live where the thing is created.** The tool that creates a subagent, a shell command, or a worker is where its control parameters belong: that is where the caller holds the mental model of the run.

4. **Read-only cross-tool visibility is legitimate and useful.** A capability dispatched by another path must remain inspectable from a general tool's view. Removing the read path trades a real capability for tidiness.

## Consequences

- Any future proposal for a mutating operation must first answer: *does this apply to every task kind the tool covers?* If no, it goes on the narrower tool, not the general one.
- A parameter that applies to only some task kinds is not "put on both tools." Pick the narrow owner.
- The rule is a placement decision, not an API freeze. A future change that broadens a capability's applicability moves it to the general tool — that is a new ADR, not a quiet edit.
- The mechanical check is **not part of this ADR's landing**. It lands as a separate verifiable step, so a failure in the check never blocks the documented intent.

## Evidence

- **The control channel is subagent-only.** `dispatch/task-dispatch.ts` gates inbox minting behind `wantsInbox`; shell dispatches skip it. Only subagent dispatches record an inbox path on their dispatch blob.
- **The runner refuses to start without an inbox.** `subagents/runner.ts` reads `PI_AGENT_INBOX` and refuses when absent — a steerable task is therefore a runner, therefore a subagent.
- **The placement fix.** Commit `fdf1f47` moved `op=steer`, `op=followup`, `op=close` onto the `subagent` tool with `id=` and `message=`. `bg_task action=inbox` became read-only, refusing mutating ops with the exact `subagent` call to use instead.
- **The refusal is not silent.** `index.ts` — `bg_task action=inbox is read-only. Use the subagent tool to steer: subagent id=<id> op=<op> message="..."`.
- **Spec stories match.** Story 25 (a steering action on a task that is not a subagent is refused with a clear reason) and story 37 (a subagent's lifecycle stays on the existing `bg_task` actions) both confirm: control operations are task-kind-specific, lifecycle operations are not.
- **Implementation shape.** `subagents/inbox-action.ts` is SDK-free and shared by both callers: one implementation (`runInboxAction`), two surfaces, one mutating path. The protocol itself has one owner (`subagents/control-inbox.ts`), per spec story 46.

## Related

- Spec: `docs/specs/subagent-control-channel.md` — "The user surface is tool actions first."
- `extensions/task-orchestrator/CODING_STANDARDS.md` — carries the rule in the form future authors will read.
- `extensions/task-orchestrator/subagents/inbox-action.ts` — the shared implementation both surfaces call.
- `extensions/task-orchestrator/subagents/control-inbox.ts` — the protocol; one owner for request shape, validation, atomic write, and consumption.
- ADR-0006 — one owner per protocol fact. It decides *which module* owns the facts the mutating operations use; this ADR decides *which tool* owns the operations.
- ADR-0001 through ADR-0004 are unaffected: none of them decide where a management parameter lives.

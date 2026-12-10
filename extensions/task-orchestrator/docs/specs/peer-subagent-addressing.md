# SPEC: one addressable namespace for sessions and subagents

Related research: `/tmp/pi-claude-messaging-gap-research.html` (live probes against
five Pi sessions, 2026-11-28). Related spec: `subagent-control-channel.md`.
Status: ready-for-agent.

## Problem Statement

Pi has two messaging tools and two address spaces. `peer` addresses Pi
sessions; `subagent` addresses Pueue tasks owned by one session. Nothing maps
one to the other.

Three concrete failures follow from that split:

1. **A name printed by `peer` cannot be used as a `peer` target.** The
   listing shows `01a22246 [8915bd41]`. Sending to `01a22246` fails with
   `not_found: No live peer matches "01a22246"`. `resolveTarget()` treats a
   bare 6–32 hex string as an *instanceId prefix* before it ever compares
   peer names, and instanceIds are random 32-hex values that never begin
   with a session id. Only the full UUID, `name [ref]`, or a full 32-hex
   instanceId resolve. Every user copies the name out of the listing and
   every user gets a refusal.
2. **A parent cannot name its own running subagent.** The parent's
   subagents are Pueue ids (`pueue:42`); the child's peer registration is
   keyed by a session UUID the parent never sees. To steer a child as a
   peer, the parent must discover that UUID by reading the peer registry on
   disk — a private file format, not a tool.
3. **A peer cannot name a subagent, and a subagent cannot name a peer.**
   `peer send target=42` fails (no such peer); `subagent id=01a22246` fails
   (no such task). The two tools' target grammars share no vocabulary.

For comparison, Claude Code's `SendMessage` reaches subagents, teammates
and sessions from one tool with one address space. It does *not* support
subagent↔subagent messaging — a subagent is a participant, not a peer — so
that is not a gap worth chasing. The gap is that Pi's two participants
cannot be named across the boundary.

## Solution

Make the session and the subagent one addressable set, with one grammar, in
the tools that already exist.

- Fix target resolution so an exact name, id, or instanceId always wins
  over a prefix guess. (Shipped in PR #217, commit `7289a82`; live-verified.)
- One grammar owner. `peer/target-resolver.ts` holds the tiers
  (`sessionTiers`) and their order (`resolveTarget`), and the delivery
  service (`peer/service.ts`) and the control channel
  (`subagents/subagent-peer-target.ts`) both call into it — `matchSession`
  for a session-only match, `resolveTarget` with `sessionForms: "exact"`
  where a task id must outrank a numeric instance-id prefix. A target that
  works in one surface therefore works in the other. (Shipped in the
  `peer-identity-and-errors` slices; see
  `docs/specs/peer-identity-and-errors.md`, stories 33-40 and 50.)
- Record the peer instanceId a dispatched subagent registers under, in the
  dispatch record the parent already keeps, so a parent can resolve
  `pueue:42` to that child's peer identity — and so a child can resolve
  its own parent.
- Teach `peer send` to accept a Pueue-style subagent id, and `subagent`
  to accept a peer session id, by routing both through the same resolution
  table.
- Expose the mapping where it is useful: `peer peers` gains a marker for
  peers that are live subagents of the calling session, and `subagent`
  gains a listing of its session's children with their peer ids.

The design keeps the two transports separate — a Unix socket per session
versus a file-based control inbox per Pueue task — and puts the mapping
above them. No new transport, no change to the Pi SDK, no new daemon.

## User Stories

1. As a user, I want a name copied from the peer listing to work as a send
   target, so that I can reply to a session without hunting for its UUID.
2. As a user, I want an unambiguous peer to be addressable by `name [ref]`,
   so that two sessions with similar names cannot be confused.
3. As a user, I want a subagent I dispatched to be addressable by its
   Pueue id, so that I can steer it the same way I steer a session.
4. As a user, I want a session to be addressable by its short name in the
   `subagent` tool, so that one tool can reach both kinds of participant.
5. As a user, I want the peer listing to mark which peers are my own
   running subagents, so that I can tell my children from my colleagues.
6. As a user, I want the subagent listing to show each child's peer id,
   so that I can address it as a peer when the subagent tool is the wrong
   tool.
7. As a user, I want a subagent to be able to message its parent session
   by name, so that a scout can hand a finding back mid-run.
8. As a user, I want an error message that names the valid target forms,
   so that a failed send teaches me the grammar instead of just refusing.
9. As a user, I want an ambiguous prefix to be refused with the candidate
   list, so that I do not silently message the wrong session.
10. As a user, I want the resolution rules to be identical for `peer send`
    and `subagent`, so that the grammar does not depend on which tool I
    reach for.
11. As a user, I want a peer message to a subagent to land as a steer
    mid-run, so that the correction reaches the child before it finishes.
12. As a user, I want a peer message to a session to be delivered as a
    steering message, so that it interrupts the next turn rather than
    waiting.
13. As a user, I want the existing short-name refusal to keep working for
    genuinely unknown targets, so that typos are still caught.
14. As a user, I want a subagent that has exited to be reported as gone
    rather than as an unknown target, so that I can tell a finished child
    from a wrong id.
15. As a user, I want the peer registry to keep its current file format,
    so that running sessions do not break when the extension updates.
16. As a developer, I want the session-to-subagent mapping recorded at
    dispatch time, so that no runtime discovery is needed to resolve it.
17. As a developer, I want the mapping to survive a subagent restart of
    the same Pueue task, so that a steered child keeps its identity.
18. As a developer, I want the resolution logic in one module, so that the
    two tools cannot drift apart.
19. As a developer, I want the cross-tool routing to be testable without a
    live Unix socket, so that the tests stay fast and deterministic.
20. As a developer, I want the mapping written where the dispatch record
    already lives, so that no new persistence layer is introduced.
21. As a user, I want `peer peers` to keep listing every session, so that
    the cross-tool change does not narrow the existing view.
22. As a user, I want the "who else is working here" presence line to keep
    naming sessions only, so that presence does not become noisy with
    every subagent.
23. As a user, I want a peer message that names a subagent to show the
    subagent's task label, so that I know which child answered.
24. As a user, I want a peer message from a subagent to show its task
    label, so that I know which child is talking.
25. As a user, I want a child to be able to address any live peer, not
    only its parent, so that two children can consult a colleague.
26. As a user, I want two children to be able to message each other by
    peer id, so that a hand-off between specialists does not need a human.
27. As a user, I want the child-to-child path to work without a second
    transport, so that there is one thing to reason about.

## Implementation Decisions

- **Fix `resolveTarget()` before anything else, and land it separately.**
  Exact matches (name, id, instanceId) are checked first; the hex-prefix
  branch applies only when no peer carries the wanted name. The prefix
  branch stays, because instanceId prefixes are still a legitimate target.
  Shipped in PR #217 as `7289a82`; the test "a hex session name resolves as
  a target, not as an instanceId prefix" fails on the old code and passes
  on the new, and "an exact name wins over a competing instanceId prefix"
  pins the precedence when both rules match.
- **Do not add a second transport.** The session↔subagent mapping is a
  *resolution* concern, not a transport concern. The peer socket and the
  control inbox stay as they are.
- **Record the child's peer identity at dispatch.** The dispatch path
  already captures the session id, the Pueue id, and the task preview. The
  child's peer registration (instanceId, session id, name) is what makes it
  addressable; the parent records that triple when the child registers and
  reads it back for resolution. The child already inherits
  `PI_AGENT_INBOX`, so the parent-to-child edge has a working channel; the
  missing piece is the child's *peer* identity reaching the parent's map.
- **One resolution module, two entry points.** `peer send` and `subagent`
  id/steer resolve through the same function. The function answers a
  question — "which live participant is this?" — and returns a route, not a
  payload.
- **Routes are: session, subagent, or unknown.** A session route uses the
  peer socket. A subagent route uses the control inbox, delivering the
  message as a mid-run steer so the correction lands before the next
  tool call.
- **Presence stays session-only.** The presence injection lists sessions;
  marking subagents in the `peers` listing is enough, and adding children
  to the presence line would be noise.
- **Peer identity is not a new concept.** The child already registers as a
  peer today (verified live). The change makes that registration *usable*
  from the parent, not new.

## Testing Decisions

- **Test external behaviour, not implementation.** The assertions are on
  what a caller can observe: what `list()` returns, what `send()` resolves
  to, and what a receiver receives. Internal map shapes are not asserted
  directly.
- **Existing seam to prefer: `peer/peer-native.test.ts`.** It already
  drives two real `PeerService` instances against a temp agent dir over
  real Unix sockets, and already contains the new name-resolution test.
  The cross-tool cases extend that file rather than adding a new harness.
- **Existing seam for the child: `subagents/control-inbox.test.ts` and
  `subagents/subagent.test.ts`.** These already exercise the parent→child
  control path; the child-to-peer cases extend them.
- **Prior art:** the `describe("peer service end to end")` block in
  `peer/peer-native.test.ts` is the model — two services, one temp dir,
  real sockets, cleanup in `afterEach`.
- **One new test file is acceptable** if the cross-tool dispatch mapping
  cannot be exercised without a Pueue daemon; the live probes used
  `PI_AGENT_INBOX` plus a real Pueue task, which is the pattern to copy
  when a test genuinely needs one.
- **Verification order:** targeted `bun test extensions/task-orchestrator/peer/`
  first, then the extension's full suite. Note that 101 pre-existing
  failures in the full suite are unrelated to this work (they reproduce on
  an unmodified tree) and must not be treated as regressions.

## Out of Scope

- Any change to the Pi agent SDK, `AgentSession`, or the extension API.
  Upstream Pi has no cross-session addressing (verified against
  `packages/coding-agent`); every capability here is extension-level.
- Subagent↔subagent messaging as a *first-class* protocol. It works by
  virtue of both children being peers, and that is the end of it — no
  dedicated child-to-child channel, no address book.
- Making subagents appear in the presence injection line.
- Claude Code parity for its own sake. Claude Code does not support
  subagent↔subagent messaging either; parity is not the goal, usability is.
- Any change to the peer registration file format (`REGISTRATION_VERSION`
  stays 2).
- Replacing the control inbox or the peer socket with a shared transport.
- `pi-cross-session` npm package behaviour (removed from `settings.json`
  in the working tree; unrelated to this spec).

## Further Notes

- The live probes that produced this spec: pueue:3152–3157 and pueue:3160.
  A child runner launched with `--tools peer` registers as a peer, sees
  every live peer, and successfully messaged its parent — but only by
  full UUID, never by the short name shown in the listing.
- `resolveTarget()` currently also serves `name [ref]` syntax, which
  survives this change untouched.
- The dispatch path already knows the Pueue id and the parent session id,
  so the mapping is a *record*, not a discovery problem. That is the
  cheapest possible implementation of "subagent as peer".
- `subagent op=followup` (end-of-run queueing) and `op=steer` (mid-run)
  map onto the same route with different delivery timing; the route
  carries the timing, not the tool.
- The peer registry is keyed by session-scoped identity with a
  `sha256(agentDir)` namespace, so peer discovery is already
  directory-scoped — no extra scoping work is needed for the cross-tool
  map.

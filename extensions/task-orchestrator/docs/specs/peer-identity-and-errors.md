# SPEC: peer identity, error surface, and one target grammar

Related research: peer messaging forensics over 8 days of Pi session traces
(177 session files, 77 sessions using the peer tool, 517 peer tool calls,
209 inbound peer messages), run 2026-12-03. Related spec:
`peer-subagent-addressing.md` (shipped as #216 / PR #217). Related ADRs:
ADR-0006 (one owner per protocol fact), ADR-0010 (presence), ADR-0011
(ambiguity errors name the branch and cwd), ADR-0013 (one registry).
Status: ready-for-agent.

## Problem Statement

The peer subsystem works. It delivered 208 confirmed messages across 77
sessions in 8 days. What it does badly is its edges: the moment a second
session shares a display name, or a tool call fails, the agent on the other
end gets text it cannot act on. Five measured defects, all at the boundary:

1. **Display names are not unique by construction.** An unnamed session
   registers `sessionId.slice(0, 8)`. Pi session ids are uuidv7, so the
   first 8 hex characters are the top 32 bits of a millisecond timestamp -
   the same 65.5 second window produces the same name. 34 display names
   collided across 30 days of session files, and every one of them was
   inside a single uuidv7 window. The multi-agent bursts where peer
   messaging matters most are exactly the moments that collide: three
   sessions started together, three identical names.

2. **Every surface that prints a peer prints the bare name.** The `peer`
   listing, the presence join/leave/snapshot lines, and the
   `peer-collision` write warning all render `peer.name` alone. Two live
   peers with the same name are indistinguishable in all three. Measured
   live during the forensics run: one presence line announced
   `01a25801`, `01a25801`, `01a25801` as three separate joins. The same
   defect made a write-collision warning read
   `peer-collision: session "01a2369b" wrote ...` to a session that had not
   written the file - it named a different session that happened to share
   its name.

3. **A peer tool failure is labeled as a `bg_task` failure.** `errorResult`
   hardcodes `bg_task error: `, and the `peer` tool uses the same helper.
   Every peer refusal an agent saw read `bg_task error: send requires
   target`, sending the agent to fix the wrong tool. The same helper
   answers a missing parameter without naming it: `send requires target`
   does not say the parameter is `target`, and does not repeat the accepted
   target forms that `refusal-text.ts` already exists to teach (#223).
   5 of 221 sends failed this way.

4. **The `summary` schema advertises a limit the wire does not honor.** The
   `peer` tool schema allows 400 characters; `isMessage` rejects a summary
   over 200 code points; `messageSummary` truncates to 200 anyway. Three
   sends failed schema validation on summaries of 512, 531 and 657
   characters, and every summary between 200 and 400 was silently
   truncated. The advertised contract teaches an agent a limit that does
   not exist.

5. **Two modules carry the same target grammar.** The session-matching core
   - the `name [ref]` regex, the bare-hex instance-id prefix rule, and the
   exact-identifiers-beat-prefixes precedence that PR #217 fixed for the
   route resolver - is duplicated in `peer/service.ts` and
   `peer/target-resolver.ts`. They agree today by careful copying, and
   they disagree in what they show: one renders candidates with branch and
   cwd, the other with subagent ids. The next grammar fix has to be made
   twice or the two surfaces drift apart again, which is the failure
   `peer-subagent-addressing.md` was written to end.

A sixth, smaller gap: nothing tells a receiving agent that an inbound peer
message may be stale. 14 sessions in 8 days received peer mail that had
queued while they were closed, delivered before their first user prompt, 22
messages in total, with no hint that the world may have moved on since it
was written. `PEER_AUTHORITY` warns that a peer is not the user; it does not
warn that a peer is not current.

## Solution

Six changes, all at the boundary, none touching the transport:

1. **A fallback peer name is unique among live registrations.** When no
   session name is set, the registration derives the name from the session
   id prefix as it does today, and, if a live peer already holds that name,
   appends a discriminator derived from the registering peer's own ref and
   grows it until the name is unique. An explicit session name is never
   rewritten.
2. **A shared name is rendered disambiguated everywhere.** A name carried by
   more than one live peer renders as `name [ref]` on every agent-facing
   surface; a uniquely held name keeps rendering bare.
3. **The peer tool owns its error surface.** Peer failures say `peer error:
   `, missing parameters name the parameter and repeat the accepted target
   forms. The parameter validation and error formatting move out of the
   tool body into a pure module that the tool calls.
4. **The schema advertises the limit the wire honors.** `summary` caps at
   200 characters, and its description says the value is a one-line
   preview.
5. **One session-matching core.** The matching predicate that answers "which
   session is this target?" moves into the shared resolver module; the
   route resolver and the delivery resolver both call it. Their candidate
   sets stay different, because a live registry and a participant snapshot
   are different facts.
6. **The authority text says peer mail can be stale.** One sentence added to
   the text appended to every inbound peer message.

## User Stories

### Unique fallback names

1. As a session started without a name, I register a peer name derived from
   my session id prefix, exactly as today, when no live peer holds it.
2. As a session started without a name in the same uuidv7 window as another
   session, I register a name that differs from that session's, so
   `peer send target=<my name>` reaches me and not an ambiguity refusal.
3. As a session whose user set a name, my name is never rewritten to make
   it unique - a deliberate name is the user's choice.
4. As a peer, I can tell from a name chosen at registration that the name
   is stable for the life of the registration, so a name copied from a
   listing keeps working.
5. As a session registering a fallback name, the discriminator is derived
   from my own instance ref, so the resulting name stays a plain token the
   target grammar already accepts.
6. As a session registering a fallback name, the uniqueness check runs
   against live registrations only, so a dead peer's name is reusable.
7. As a session registering a fallback name, the name reads as the session
   id prefix followed by the discriminator, so a human can still recognize
   which session it is.
8. As a session registering a fallback name, a name collision that survives
   the check (two registrations racing) still degrades to the
   disambiguated rendering below, never to two indistinguishable rows.

### Disambiguated rendering

9. As an agent reading the `peer` listing, I see `name [ref]` for every peer
   whose name is shared by another live peer, so no two rows are identical.
10. As an agent reading the listing, I see bare names for uniquely named
    peers, so disambiguation costs no noise when there is nothing to
    disambiguate.
11. As an agent reading a presence join line, a shared name arrives as
    `name [ref]`, so three sessions joining together are three distinct
    names in one line.
12. As an agent reading a presence leave line, the same disambiguation
    applies, so I can tell which of two same-named peers left.
13. As an agent reading a presence snapshot, shared names are
    disambiguated, so the snapshot is a usable address list.
14. As an agent receiving a `peer-collision` write warning, the named
    session carries its ref when its name is shared, so a session that did
    not write the file is never named as if it had.
15. As an agent reading a not-found refusal, the live-peer name list is
    disambiguated the same way, so a name printed there is directly usable
    as a target.
16. As an agent reading an ambiguity refusal, candidates keep the existing
    `name [ref]` form with branch and cwd (ADR-0011), unchanged.
17. As an agent receiving an inbound peer message, the header keeps the
    sender's name, session id and runtime ref it already carries, so a
    shared name is resolvable from the message itself.
18. As a maintainer, the disambiguation rule lives in one function, so a new
    surface cannot invent its own formatting.
19. As a maintainer, whether a name is shared is computed from the live peer
    set already read for the surface, so disambiguation costs no extra
    registry read.

### Peer error surface

20. As an agent whose `peer` call fails, the message begins `peer error: `,
    so I fix the peer call and not a background task.
21. As an agent whose `bg_task` call fails, the message still begins
    `bg_task error: `, unchanged.
22. As an agent that omitted `target`, the error names the parameter and
    repeats the accepted target forms, so one refusal teaches the grammar.
23. As an agent that omitted `message`, the error names the parameter.
24. As an agent that passed an unknown action, the error names the action
    and the accepted actions, as today.
25. As an agent whose target did not resolve, the refusal keeps the
    existing `not_found` wording and live-peer list, with disambiguation
    from story 15.
26. As a maintainer, parameter validation and error formatting are pure
    functions over the parameters, so they are testable without a live
    peer service.
27. As a maintainer, the tool body in `index.ts` keeps only SDK wiring, so
    the SDK touch stays confined as `CODING_STANDARDS.md` requires.

### Summary contract

28. As an agent writing a `summary`, the schema rejects a value over 200
    characters, so I learn the real limit instead of losing the tail
    silently.
29. As an agent writing a 200-character `summary`, the value survives to the
    wire unchanged.
30. As an agent writing a 250-character summary after this change, the
    refusal is a schema error, not a wire failure or a silent truncation.
31. As a maintainer, the schema cap and the wire cap are stated in one
    place, so the next change to either cannot leave them apart.
32. As an agent, the `summary` description says it is a one-line preview,
    so I do not treat it as a second message field.

### One target grammar

33. As an agent sending to `name [ref]`, both the route resolver and the
    delivery resolver match the same peer.
34. As an agent sending to a full session uuid, both resolvers match.
35. As an agent sending to a bare 8-character name that is also a valid
    instance-id prefix, the exact name wins in both resolvers (PR #217
    behavior preserved).
36. As an agent sending to an instance-id prefix, both resolvers match the
    same peer.
37. As an agent whose target matches two sessions, the refusal is one
    wording with the same candidate form regardless of which resolver
    answered.
38. As an agent sending a numeric or `pueue:` target, the route resolver
    still reaches a subagent, unchanged.
39. As a maintainer, the matching predicate is one exported function, so a
    grammar change is one edit and both surfaces move together.
40. As a maintainer, the delivery resolver keeps its own registry read and
    the route resolver keeps its own participant snapshot, so the
    consolidation does not merge two different facts into one.

### Stale mail

41. As an agent receiving a queued peer message, the appended authority text
    says the message may be stale and should be checked against current
    state before acting on it.
42. As an agent receiving a fresh peer message, the same authority text
    applies, so there is one wording and no delivery-time branch.
43. As a maintainer, the staleness sentence does not weaken the existing
    permission-laundering warning, and the two read as one authority
    paragraph.

## Implementation Decisions

**Fallback name derivation.** At registration, when `getSessionName()`
returns nothing, the name is the first 8 characters of the session id. The
registration then checks the live peer set (after pruning dead peers); while
another live peer holds exactly that name, it appends `-` plus a growing
prefix of the new peer's ref (4 characters, then 6, then 8) and re-checks.
An explicit session name is used verbatim, never rewritten. The peer name is
fixed for the life of the registration, as today; there is no rename path.

**Shared-name rendering.** A name is shared when two or more live peers
carry it, counting the requesting session itself. Rendering goes through one
function that takes the live peer list and the name being printed and
returns either the bare name or `name [ref]`, where ref is the same
8-character instance ref the listing already prints. The surfaces that adopt
it: the `peer` listing rows and the "This session:" header, presence join,
leave and snapshot lines, the `peer-collision` warning, and the live-peer
list inside a not-found refusal. Ambiguity candidates already print
`name [ref]` with branch and cwd and are left alone.

**Error surface.** The shared error helper takes the tool name, so `bg_task`
keeps `bg_task error: ` and `peer` produces `peer error: `. Parameter
validation for the peer tool moves into a pure module next to the peer
modules and returns either nothing or a refusal string built from
`TARGET_FORMS`; the tool body wraps it into a tool result. The module covers
the missing-parameter and unknown-action checks only - the action dispatch,
outbox and service calls stay in the tool body.

**Summary cap.** The `summary` parameter caps at 200 characters and its
description states it is a one-line preview. The wire cap stays at 200 code
points; `messageSummary` keeps truncating because it is the last-resort
normalizer for values that did not come through the tool.

**Matching core.** The session-matching predicate - exact name, full uuid,
full instance id, `name [ref]`, instance-id prefix, and the precedence that
exact identifiers beat prefixes - moves into the shared resolver module as
one exported function over a session participant list. The route resolver
calls it and keeps its subagent branch. The delivery resolver calls it and
keeps its registry read, its dead-peer prune, and its `notFoundRefusal`
call. Refusal wording stays with the surface that raises it: the route
resolver's candidate list and the delivery resolver's branch+cwd candidates
are different facts and stay different.

**Staleness sentence.** Added to `PEER_AUTHORITY`, so it rides on every
inbound peer message through the existing single-append path. No new
delivery state, no timestamp arithmetic, no per-message branch.

## Testing Decisions

Three seams, all existing. No new harness.

**Seam A - service and registry on a temp agent dir.** The
`peer-native.test.ts` pattern: two real `createPeerService` instances against
a temp agent dir, plus `createPeerRegistry` where a peer set is needed
without sockets. Covers fallback-name uniqueness (stories 1-8), shared-name
rendering in the listing (9-10, 19), the collision warning label (14), the
not-found live-peer list (15), and the delivery half of the matching core
(33-37, 40).

**Seam B - pure grammar and text.** Direct unit tests on the shared
resolver module and the refusal text, following `target-resolver.test.ts`.
Covers the matching predicate and its precedence (33-39), the refusal
wording (37), and the peer parameter validation module (22-26).

**Seam C - the tool schema.** Import the extension's default export with a
fake `pi` object, capture the registered tools, and `Value.Check` the `peer`
tool's parameters, following `docs-rendering.test.ts`. Covers the summary cap
(28-32) and that the peer tool's schema still accepts the documented target
forms.

What a test can and cannot see: the two error-label changes (20-21) are
covered through the pure error helper in Seam B. The one behavior without a
seam is the registration race that survives the uniqueness check (story 8);
it is covered by the rendering fallback, tested in Seam A, and not by a
concurrency test.

Kill rule carried over: the write-collision warning keeps its documented
30% read-within-60s experiment rule in `peer/collision.ts`. Disambiguating
its label (story 14) does not reset or extend that experiment.

## Out of Scope

- **Reply correlation and `peer wait`.** No request/response pairing, no
  way to block on a reply. 66 of 208 confirmed sends in the sample got no
  reply; whether that is a gap or correct silence needs its own research.
- **Presence cost.** Presence consumed roughly 198k tokens across 791k
  characters in 8 days, more than twice the peer messages themselves. The
  fix is batching or a redesign of the presence loop, not a rename.
- **Presence dedup by display name.** Presence keys on session id while
  displaying `peer.name`, so reloads leave duplicate rows in snapshots and
  join lines (44 of 831 snapshot entries, 175 of 2059 join entries). Unique
  fallback names remove the dominant source; the leftover is the reload
  window and belongs with the presence redesign.
- **`message` maximum length in the schema.** The schema sets no cap, the
  wire caps at 1M characters. Rare enough to leave; noted here so it is a
  known gap rather than an oversight.
- **New addressing forms.** No change to subagent targets, agent-name stems
  or run references.
- **`GLOSSARY.md`.** Not created; the vocabulary in these specs is stable
  enough that `extensions/docs/agents/domain.md` allows proceeding silently.

## Further Notes

**Why the name collision is structural, not rare.** A Pi session id is
uuidv7: 48 bits of millisecond timestamp, then version, then random. The
first 8 hex characters are timestamp bits only, so any two sessions started
within 65.5 seconds share a name. This is not a flaky coincidence to be
retried; it is a naming rule that fails exactly when a user opens several
working copies at once, which is the pattern the peer tool exists for. The
discriminator fix keeps the recognizable prefix and adds only the random
part the prefix never had.

**Measured baseline.** Over the 8-day window: 517 peer tool calls (221 send,
217 peers, 73 inbox, 6 outbox), 209 inbound peer messages, send outcomes 208
confirmed / 5 not_found / 5 missing target / 3 schema failures / 1 stopped.
31 of 48 sending sessions got at least one reply. Those are the numbers this
spec is trying to move: schema failures to zero, missing-parameter failures
to zero, and duplicate-name rows to zero.

**Live reproduction.** During the forensics run, one presence line announced
three separate joins under the single name `01a25801`, and a
`peer-collision` warning named `01a2369b` to a session of that name that had
not written the file. Both are one condition: a display name that is not
unique, printed bare.

**Docs to update with the change.** `peer-diagnosis.md` carries the priority
table this spec came from; its items on the summary cap, the error prefix and
the missing-target message move to done. `peer-subagent-addressing.md` gains
a line saying the matching core is now shared rather than copied, and that
the grammar owner is one function in one module.
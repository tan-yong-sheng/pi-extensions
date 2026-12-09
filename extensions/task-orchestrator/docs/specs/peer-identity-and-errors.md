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
end gets text it cannot act on. Five measured boundary defects and one
smaller gap:

1. **Fallback display names can collide.** An unnamed session registers
   `sessionId.slice(0, 8)`. Pi session ids are uuidv7, so the first 8 hex
   characters are the top 32 timestamp bits; sessions in the same aligned
   65.536-second bucket get the same fallback name. 34 fallback names
   collided across 30 days of session files, all within one uuidv7 bucket.
   Multi-agent bursts can therefore start several sessions with the same
   name.

2. **Peer identity is rendered inconsistently.** The `peer` listing already
   includes a ref on every row. Presence join/leave/snapshot lines and
   `peer-collision` warnings print only `peer.name`, so two live peers with
   that name are indistinguishable there. During the forensics run, one
   presence line announced `01a25801` three times as separate joins. A
   write-collision warning also read `peer-collision: session "01a2369b"
   wrote ...` to a session of that name that had not written the file.

3. **A peer tool failure is labeled as a `bg_task` failure.** `errorResult`
   hardcodes `bg_task error: `, and the `peer` tool uses the same helper.
   Every peer refusal an agent saw read `bg_task error: send requires
   target`, sending the agent to fix the wrong tool. The same helper
   answers a missing parameter without naming it: `send requires target`
   does not say the parameter is `target`, and does not repeat the accepted
   target forms that `refusal-text.ts` already exists to teach (#223).
   5 of 221 sends failed this way.

4. **The `summary` schema advertises a larger limit than the wire honors.**
   The `peer` tool schema allows 400 characters; `isMessage` rejects a
   summary over 200 code points; `messageSummary` truncates to 200 anyway.
   A 201-400 code-point summary can pass the tool schema and then be
   truncated. The schema should expose the wire's 200-code-point limit so
   every accepted summary has one clear contract.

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

1. **Fallback names are made unique when a collision is observed.** An
   unnamed session starts with its session-id prefix; if a live peer already
   holds it, registration appends a discriminator from its own ref. This is
   best-effort under concurrent registration. Explicit session names are
   never rewritten.
2. **Shared names are disambiguated on every name-only surface.** A name
   carried by more than one live peer renders as `name [ref]`; a unique name
   stays bare. The listing retains the ref in structured data for every
   peer.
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
   my session id prefix, exactly as today, when no live peer with that name
   is observed during registration.
2. As a session started without a name in the same uuidv7 bucket as another
   session, I add a discriminator derived from my instance ref when that
   peer is observed, so `peer send target=<my name>` reaches me without an
   ambiguity refusal. Concurrent registrations may still race; shared-name
   rendering below must keep any such collision distinguishable.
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
   whose name is shared by another live peer, with a ref long enough to
   distinguish peers whose first 8 instance-id characters also collide.
10. As an agent reading the listing, I see bare names for uniquely named
    peers; the structured result retains each full `instanceId` and a ref
    long enough to address the peer.
11. As an agent reading a presence join line, a shared name arrives as
    `name [ref]`, so three sessions joining together are three distinct
    names in one line.
12. As an agent reading a presence leave line, the departing peer is included
    in the name-count set with the remaining live peers and this session, so
    I can tell which same-named peer left.
13. As an agent reading a presence snapshot, shared names are
    disambiguated against the other live peers and this session, so the
    snapshot is a usable address list.
14. As an agent receiving a `peer-collision` write warning, the named
    session carries a ref long enough to distinguish it when its name is
    shared, so a session that did not write the file is never named as if it
    had.
15. As an agent reading a not-found refusal, the live-peer name list is
    disambiguated the same way, so a name printed there is directly usable
    as a target.
16. As an agent reading an ambiguity refusal, every session candidate uses
    `name [ref]` with a ref long enough to distinguish it, branch context
    when available, and cwd, following ADR-0011.
17. As an agent receiving an inbound peer message, the header keeps the
    sender's name, session id and runtime ref it already carries, so a
    shared name is resolvable from the message itself.
18. As a maintainer, the disambiguation rule lives in one function, so a new
    surface cannot invent its own formatting.
19. As a maintainer, whether a name is shared is computed from a participant
    set that includes this session, listed peers, and the event peer where
    relevant (such as a peer leaving), so disambiguation does not depend on
    whether a surface's listing excludes self.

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

28. As an agent writing a `summary`, the schema rejects more than 200 Unicode
    code points, so I learn the real limit instead of losing the tail
    silently.
29. As an agent writing a 200-code-point `summary`, including astral
    characters, the schema and wire accept the same value.
30. As an agent writing a 250-code-point summary after this change, the
    refusal is a schema error, not a wire failure or a silent truncation.
31. As a maintainer, the schema, normalizer and wire validation use one
    `MAX_SUMMARY_CODE_POINTS` constant, so their cap cannot drift.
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
37. As an agent whose target matches two sessions, both resolvers use the
    same ambiguity prefix and session-candidate form: `name [ref]`, branch
    context when available, and cwd, following ADR-0011. A route that also
    matches subagents may list those candidates too.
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

**Fallback name derivation.** Inside peer registration, when
`getSessionName()` returns nothing, start with the first 8 characters of the
session id. After pruning dead peers, check the live registry; if another
peer already holds that exact name, use the display-ref prefix logic below
(starting at 4 characters, extending until distinct) and apply a short
generated suffix made from that disambiguating prefix. This is best-effort
under concurrent registration; a race may leave the same fallback name on
two peers, which the display-ref rule handles. Explicit session names stay
verbatim. Names remain fixed for the life of a registration; there is no
rename path.

**Display identity.** One exported helper takes a peer identity and the
complete live participant set, including self, and returns the bare name or
`name [ref]`. A name is shared when at least two live registrations carry it;
for a leave event, the departing peer counts even though it is no longer
live. For a shared name, the ref starts with `peerRef`'s 8-character prefix
and extends until it distinguishes every same-name peer, up to the full
32-character `instanceId`; a full-id collision is an integrity failure.
Apply it to
status rows, the "This session:" header, presence join/leave/snapshot lines,
`peer-collision` warnings, ambiguity candidates, and names in not-found
refusals. Structured `peer` results retain the full `instanceId` and the
same usable ref. Ambiguity candidates use one formatter with branch context
when available and cwd (ADR-0011); the route resolver may also list matching
subagents.

**Error surface.** The shared error helper takes the tool name, so `bg_task`
keeps `bg_task error: ` and `peer` produces `peer error: `. Parameter
validation for the peer tool moves into a pure module next to the peer
modules and returns either nothing or a refusal string built from
`TARGET_FORMS`; the tool body wraps it into a tool result. The module covers
the missing-parameter and unknown-action checks only - the action dispatch,
outbox and service calls stay in the tool body.

**Summary cap.** Define `MAX_SUMMARY_CODE_POINTS = 200` once in
`protocol.ts`; use it for the schema's `maxLength`, `messageSummary`
normalization, and wire validation. The schema and wire count Unicode code
points, including astral characters. `PeerOutbox.submit` normalizes a
summary with `messageSummary` and `cleanLine` before storing it, and
`loadPending` applies the same normalization when reading persisted rows;
an empty cleaned result falls back to the first message line. Over-cap
model input is a schema error in this change. The description says the
field is a one-line preview.

**Matching core.** One exported session-matching function in the shared
resolver handles exact names, full UUIDs, full instance ids, `name [ref]`,
instance-id prefixes, and exact-identifier precedence. Session participants
carry cwd and Git context when available. Both route and delivery
ambiguities use one formatter and the same `name [ref]`, branch-context,
and cwd candidate form (ADR-0011); a route may also list matching
subagents. Each resolver keeps its participant source, subagent matching,
pruning, and not-found behavior.

**Staleness sentence.** Added to `PEER_AUTHORITY`, so it rides on every
inbound peer message through the existing single-append path. No new
delivery state, no timestamp arithmetic, no per-message branch.

## Testing Decisions

Three seams, all existing. No new harness.

**Seam A - service and registry on a temp agent dir.** The
`peer-native.test.ts` pattern: two real services against a temp agent dir,
plus `createPeerRegistry` for cases without sockets. Covers fallback-name
selection and suffix growth (stories 1-8), status rendering and retained
structured refs (9-10, 19), shared names and refs that share their first 8
characters (11), collision warnings (14), not-found lists (15), and delivery
matching (33-37, 40).

**Seam B - presence, grammar and text.** `presence.test.ts` covers shared
names on joins, snapshots, and leaves, including the local session and the
departing peer in the comparison set (11-13, 19). Direct tests following
`target-resolver.test.ts` cover matching precedence (33-40), the shared
ambiguity prefix and candidate form with branch context and cwd (16, 37),
and pure peer parameter validation (22-26).

**Seam C - the tool schema.** Import the default export with a fake `pi`,
capture registered tools, and `Value.Check` the peer parameters, following
`docs-rendering.test.ts`. Check the shared cap at 200 code points with ASCII
and astral input and reject 201 code points (28-32).

The peer error helper is covered in Seam B. A registration race is not
promised to produce unique fallback names; duplicate names in the participant
set are covered by the shared-rendering tests.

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
first 8 hex characters are the top 32 timestamp bits, so sessions in the
same aligned 65.536-second bucket share a fallback name. This is not a flaky
coincidence to be retried; it is a naming rule that fails when a user opens
several working copies in one bucket. The discriminator keeps the
recognizable prefix and adds the random part the prefix never had.

**Measured baseline.** Over the 8-day window: 517 peer tool calls (221
send, 217 peers, 73 inbox, 6 outbox), 209 inbound peer messages, and 208
confirmed send receipts. The earlier per-outcome tally does not reconcile
with the 221 sends, so this spec omits that breakdown pending a trace-level
recount. 31 of 48 sending sessions got at least one reply. The target
outcomes are: one 200-code-point summary contract, no silent summary
truncation, useful missing-parameter errors, and no indistinguishable
same-name rows.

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
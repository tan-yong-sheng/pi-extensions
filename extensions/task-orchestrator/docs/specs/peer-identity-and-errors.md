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
   65.536-second bucket get the same fallback name. Across the last 30 days
   of session files, 34 fallback names each collided, covering 73 sessions
   in 34 distinct uuidv7 buckets. Multi-agent bursts can therefore start
   several sessions with the same name.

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
   holds it, registration appends a discriminator grown from its own
   instance ref until the name is unique among live peers, excluding the
   registering session itself. This is best-effort under concurrent
   registration. Explicit session names are never rewritten.
2. **Shared names are disambiguated wherever a name is printed without a
   guaranteed ref.** The `peer` listing and the status header already print
   `name [ref]` for every peer and keep doing so, with a ref long enough to
   distinguish same-name peers. Presence lines, collision warnings,
   not-found lists and ambiguity candidates print the bare name when it is
   unique and `name [ref]` when it is shared.
3. **The peer tool owns its error surface.** Peer failures say `peer error:
   `, missing parameters name the parameter and repeat the accepted target
   forms. The parameter validation and error formatting move out of the
   tool body into a pure module that the tool calls.
4. **The schema advertises the limit the wire honors.** `summary` caps at
   200 code points, and its description says the value is a one-line
   preview.
5. **One session-matching core.** The matching predicate that answers "which
   session is this target?" moves into the shared resolver module; the
   route resolver and the delivery service both call it. Bare `pueue:`
   targets remain reserved for subagent runs, while explicit peer identities
   and caller-specific subagent eligibility stay distinct.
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
5. As a session registering a fallback name, the discriminator is a growing
   prefix of my own instance id, so the resulting name stays a plain token
   the target grammar already accepts and two sessions cannot derive the
   same suffix from the same base by accident.
6. As a session registering a fallback name, the uniqueness check runs
   against live registrations other than myself, so a dead peer's name is
   reusable and my own earlier registration never counts as a collision.
7. As a session registering a fallback name, the name reads as the session
   id prefix followed by the discriminator, so a human can still recognize
   which session it is.
8. As a session registering a fallback name, a name collision that survives
   the check (two registrations racing, or every prefix length taken) still
   degrades to the disambiguated rendering below, never to two
   indistinguishable rows.

### Disambiguated rendering

9. As an agent reading the `peer` listing, every row keeps its existing
   `name [ref]` form, with a ref long enough to distinguish it from every
   live peer and any exact-name or task-id match that would intercept a bare
   ref.
10. As an agent reading the status header, the "This session:" line keeps
    its existing `name [ref]` form and uses the same target-safe ref.
11. As an agent reading a presence join line, a shared name arrives as
    `name [ref]` and a unique, target-safe name stays bare, so sessions
    joining together under one name remain distinct.
12. As an agent reading a presence leave line, the departing peer is counted
    in the name set together with the remaining live peers and this
    session, so I can tell which same-named peer left.
13. As an agent reading a presence snapshot, shared names are
    disambiguated against the other live peers and this session, so the
    snapshot is a usable address list.
14. As an agent receiving a `peer-collision` write warning, the named
    session carries a target-safe ref when needed, so a session that did not
    write the file is never named as if it had.
15. As an agent reading a not-found refusal, the live-peer name list uses
    the same safe formatting rule, so a printed name remains a usable
    target even when it resembles target syntax.
16. As an agent reading an ambiguity refusal, every session candidate uses
    `name [ref]`, even when its name is unique, with a ref that distinguishes
    all candidates and branch context when available plus cwd, following
    ADR-0011.
17. As an agent receiving an inbound peer message, the header keeps the
    sender's name, session id and runtime ref it already carries, so a
    shared name is resolvable from the message itself.
18. As a maintainer, one helper computes target-safe refs and identity
    labels, while the ambiguity formatter always appends a ref, so a new
    surface cannot invent its own formatting.
19. As a maintainer, whether a name needs disambiguation is computed from a
    participant set that includes this session, listed peers, and the event
    peer where relevant (such as a peer leaving), so the result does not
    depend on whether a surface's listing excludes self.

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
    characters, the schema accepts it and the wire carries its normalized
    form: `cleanLine` removes terminal escape sequences whole, replaces
    control and format characters with spaces, collapses and trims
    whitespace, then clamps by code points. The order is the behaviour: if
    the control characters were replaced first, `ESC [ 31 m` would degrade
    to ` [31m` and that residue would survive as text. A ZWJ emoji sequence
    is therefore changed during normalization.
30. As an agent writing a 250-code-point summary after this change, the
    refusal is a schema error, not a wire failure or a silent truncation.
31. As a maintainer, the schema, `messageSummary`, wire validation and the
    persisted-row read use one `MAX_SUMMARY_CODE_POINTS` constant, so their
    cap cannot drift.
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

### Target-format edge cases

41. As an agent whose peer name is `team [abcdef12]`, the name-only display
    adds my ref, producing `team [abcdef12] [my-ref]`, so the resolver parses
    the final suffix as my ref and preserves the full name.
42. As an agent whose short ref is all decimal digits, my ref grows until
    it includes a hex letter; a full 32-character instance id is an exact
    session identity and wins before numeric task matching. If an exact
    session name shadows every bare prefix, the qualified `name [ref]` form
    remains a usable target.
43. As an agent reading a child-task peer annotation, I see the same
    target-safe ref as in the peer listing, so a ref collision cannot make
    the child annotation route to another session.
44. As an agent with an instance-id prefix `123abcde` when a live subagent's
    name starts with `123abcde`, the peer-send route and subagent control
    route choose the session prefix before the agent-name stem; an ambiguous
    session prefix stays an ambiguity refusal rather than falling through.
45. As an agent targeting a bare numeric task id, the route resolves the
    task after exact session identities and before a session prefix; an
    explicit session `name [ref]` still targets that session.
46. As an agent targeting a session name that itself resembles the
    `name [ref]` form, the formatter appends one final ref and the shared
    parser treats everything before that final ref as the exact session
    name.

### Stale mail

47. As an agent receiving a queued peer message, the appended authority text
    says the message may be stale and should be checked against current
    state before acting on it.
48. As an agent receiving a fresh peer message, the same authority text
    applies, so there is one wording and no delivery-time branch.
49. As a maintainer, the staleness sentence does not weaken the existing
    permission-laundering warning, and the two read as one authority
    paragraph.

### Reserved task target namespace

50. As an agent targeting a peer whose exact name is `pueue:42`, the bare
    `pueue:42` form stays reserved for a task and does not match that peer;
    I use `pueue:42 [ref]`, its full UUID or its full instance id instead.

## Implementation Decisions

**Fallback name derivation.** Inside peer registration, when
`getSessionName()` returns nothing, start with the first 8 characters of the
session id. After pruning dead peers, check the live registry for that exact
name, excluding the registering session's own identity (its `instanceId` and
session id, so a reload never collides with its own earlier registration).
If the name is taken, try `base-<prefix>` where `base` is that 8-character
prefix and `<prefix>` is a growing prefix of the registering session's
`instanceId`, starting at 4 characters and extending one character at a
time up to the full 32; the first candidate no live peer holds wins. If
every length up to 32 is taken, keep the full-length suffix and accept the
shared name. This is best-effort under concurrent registration; a race may
leave the same fallback name on two peers, which the display rule handles.
Explicit session names stay verbatim. Names remain fixed for the life of a
registration; there is no rename path.

**Display identity and refs.** One exported `peerRefFor` helper takes a
session and the complete live session set and computes the shortest
instance-id prefix starting at 8 characters that uniquely identifies that
session. It extends the prefix to avoid another session's instance-id
prefix or an exact session name intercepting the bare ref. A prefix made
only of decimal digits is extended until it includes a hex letter, avoiding
the numeric task-id form; a full 32-character instance id is an exact
session identity and is checked before numeric task ids. If an exact session
name shadows every bare prefix, the qualified `name [ref]` form remains
usable. Every renderer uses this helper, including child-task annotations.

The peer listing and "This session:" header keep their current
`name [ref]` form for every peer. For presence, collision warnings and
not-found lists, `formatPeerIdentity` prints a bare name only when it is
unique in the participant set and does not match the reserved
`name [hex-ref]` syntax; otherwise it appends the ref. A leave event
includes the departing peer in that set even though it is no longer live.
Ambiguity candidates use a separate `formatTargetCandidate` that always
prints `name [ref]`, even for a unique name, and chooses refs that
distinguish every session candidate. It adds branch context when available
and cwd (ADR-0011); a route may also list matching subagents. The qualified
parser consumes the final ` [ref]` suffix, preserving a literal name such
as `team [abcdef12]` before it. Structured `peer` results retain the full
`instanceId` and the ref.

**Error surface.** The shared error helper takes the tool name, so `bg_task`
keeps `bg_task error: ` and `peer` produces `peer error: `. Parameter
validation for the peer tool moves into a pure module next to the peer
modules and returns either nothing or a refusal string built from
`TARGET_FORMS`; the tool body wraps it into a tool result. The module covers
the missing-parameter and unknown-action checks only - the action dispatch,
outbox and service calls stay in the tool body.

**Summary cap.** Define `MAX_SUMMARY_CODE_POINTS = 200` once in
`protocol.ts`; use it for the schema's `maxLength`, `messageSummary`
normalization, wire validation, and the persisted-row read. The schema and
wire count Unicode code points, including astral characters: the repo's
TypeBox `maxLength` guard counts code points (`CodePointCount` in
`node_modules/typebox/build/guard/unicode/unicode.mjs`), and `isMessage`
already counts code points, so 200 astral characters pass and 201 code
points fail. At send time, `messageSummary` calls `cleanLine`, which
removes terminal escape sequences whole, then replaces Unicode control and
format characters (`Cc` and `Cf`, including ZWJ) with spaces, collapses
whitespace, trims it, and clamps by code points. Thus the wire summary is
normalized, and a ZWJ emoji sequence can change. The schema rejects model
input over the cap before send, so this normalization does not silently
truncate an over-cap model summary.

One case does lose text, and it is bounded to a line: a string control - a
truncated `ESC ]` in a hostile or cut-off value - ends at its own end of
line, so the rest of that line goes with it. The lines after it survive. A
peer chooses that text, so the alternative is to let it choose how the
reader's terminal renders everything after it. A truncated CSI is tighter:
it ends at its first final byte, so only its own introducer and parameters
are lost, never the text that stopped it.

`PeerOutbox` normalizes a provided summary with `cleanLine` at submission
and persisted-row read, using the same 200-code-point cap. If the cleaned
value is empty, derive the fallback summary from the first message line
with `messageSummary`. The
inbound pending queue (`loadPending`) already rejects a blank, ill-formed or
over-cap summary before replay and keeps doing so - it rejects rather than
normalizes, because a queued row is a received message, not a request.
Over-cap model input is a schema error in this change. The description says
the field is a one-line preview.

**Matching core and precedence.** One exported session-matching function
in the shared resolver handles exact names, full UUIDs, full instance ids,
`name [ref]`, instance-id prefixes, and exact-identifier precedence. Both
the peer delivery service and the route resolver use it for session
identities. An explicit full UUID, full instance id or qualified
`name [ref]` is an exact session identity; an unqualified target beginning
with `pueue:` is reserved for a subagent and cannot match an exact bare
session name. The peer-send and control-channel routes supply their own
subagent participants and availability to the shared target resolver,
which applies this order: (1) explicit exact session identity; (2) an
unqualified `pueue:` subagent target, with no fallback to a peer name; (3)
an exact bare session name outside the reserved `pueue:` namespace; (4) an
unprefixed numeric task id; (5) a matching session instance-id prefix; (6)
an unprefixed subagent name stem. Thus exact session identities win over
task ids, numeric task ids win over session prefixes, and session prefixes
win over agent-name stems. If a prefix matches multiple sessions, return the
session ambiguity rather than falling through to a stem. The delivery
service only matches peer sessions; it never resolves task ids or
unprefixed subagent name stems, and it rejects bare `pueue:` targets as
peer names. Session participants carry cwd and Git context when available.
The ambiguity formatter always prints session candidates as `name [ref]`
with branch context when available and cwd (ADR-0011); a route may include
subagent candidates when its own participant set matches. The routes keep
their own task snapshots, subagent eligibility, pruning and not-found
behavior; delivery keeps its registry read.

**Staleness sentence.** Keep `PEER_AUTHORITY` as an exported constant in
`peer/inbound-peer.ts` and pass it through the existing `index.ts` binding.
The single-append path carries it on every inbound peer message. This keeps
the canonical text directly testable without new delivery state, timestamp
arithmetic or per-message branches.

## Testing Decisions

Three seams, all existing. No new harness.

**Seam A - service, registry and child ids on temp inputs.** The
`peer-native.test.ts` pattern: two real services against a temp agent dir,
plus `createPeerRegistry` for cases without sockets. Covers fallback-name
selection and suffix growth, including the self-exclusion rule (stories
1-8), listing and header rendering with target-safe refs (9-10), collision
warnings (14), not-found lists (15), peer-delivery session matching and
reserved bare `pueue:` handling (33-37, 50), route and control-channel
precedence including session-prefix versus subagent-stem overlap (38-40,
44-45), child-task annotations using the extended ref (43), and outbox rows
read back from disk with an over-cap or blank summary normalized (31).

**Seam B - presence, grammar, text and tool boundary.** `presence.test.ts`
covers shared names on joins, snapshots, and leaves, including the local
session and the departing peer in the comparison set (11-13, 19). Direct
tests following `target-resolver.test.ts` cover matching precedence,
including exact identity versus task id, session-prefix versus
subagent-stem overlap, and the reserved `pueue:` namespace in both route
and control-channel paths (33-40, 44-46, 50), route-only subagent matching
from caller-specific task participants,
the shared ambiguity prefix and always-qualified candidate form with branch
context and cwd (16, 37), safe refs when names collide with target syntax
or a task id (41-42, 46), and pure peer parameter validation (22-26). The
existing `inbound-peer.test.ts` seam asserts that exported `PEER_AUTHORITY`
contains both the stale-state sentence and the permission-laundering
warning, and that `peerMessageCustom` appends it once (47-49). One test per
registered tool (`bg_task` and `peer`) drives a failing call through the
captured tool and asserts the error prefix, so the label cannot regress at
the boundary (20-21).

**Seam C - the tool schema.** Import the default export with a fake `pi`,
capture registered tools, and `Value.Check` the peer parameters, following
`docs-rendering.test.ts`. Check the shared cap at 200 code points with ASCII
and astral input, accept 200 astral characters and reject 201 code points.
Check `messageSummary` normalization for control characters, format
characters such as ZWJ, repeated whitespace, trimming, and output clamping
(28-32). The order of that pipeline is part of the behaviour and is
asserted in `peer/clean-line.test.ts`, together with the one case that
loses text: a sequence that never terminates ends at its own end of line
and takes the rest of that line with it (29). The escape grammar itself
is `stripTerminalSequences` in `extensions/lib/output-limits.ts`, tested
in its own `output-limits.test.ts`; the SDK's pi-tui ships a weaker
function of the same name, which `ui/message-section.ts` uses, so a
reader looking for the grammar must not assume the two are one.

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
- **New addressing forms.** No new subagent target forms, agent-name stem
  syntax or run references. Precedence changes only when a session prefix
  overlaps a subagent stem, as specified in story 44.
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
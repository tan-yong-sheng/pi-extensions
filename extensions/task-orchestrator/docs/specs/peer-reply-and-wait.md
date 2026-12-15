# SPEC: a peer can ask for a reply, and a session can wait for it

Related research: `docs/research/peer-diagnosis.md` item 1 (`peer wait` does not
exist). Related spec: `docs/specs/peer-identity-and-errors.md` (one target
grammar, one error surface). Related ADRs: ADR-0006 (one owner per protocol
fact), ADR-0007 (durable outbox), ADR-0008 (native peer transport), ADR-0009
(idle notifications), ADR-0010 (presence), ADR-0011 (idle status and ambiguity
errors), ADR-0014 (batch inbound frames).
Status: ready-for-agent.

## Problem Statement

Peer messaging today is one-way and unprovable.

1. **A peer message cannot ask for an answer.** `peer action="send"` takes a
   target and a body. There is no way to say "answer this one", and no way for
   the receiver to say "this is my answer to that one". The receiver is left
   inferring which of the messages it received a reply to, by reading the
   conversation and guessing from timestamps.

2. **The sender cannot wait for an answer.** There is no `peer wait`. The
   documented gap is item 1 of the peer diagnosis: `peer` actions are exactly
   `send | peers | outbox | inbox | retry | cancel | resume`. `bg_task wait` is
   Pueue-only and cannot wait on a peer. A session that sends a question to
   another session has no supported way to learn that the answer arrived; it
   must poll `peer action="inbox"` on its own schedule and guess whether the
   answer it sees belongs to its question.

3. **A reply cannot be distinguished from an unrelated message.** The inbound
   side records message ids, not intent. The delivered transcript entry
   carries the sender and the body, but no correlation fact, so "the reply to
   my question" is a reading comprehension task rather than a lookup.

4. **The honest source for a reply is not where a wait would look.** The
   receiver's inbound ledger removes a record once it is confirmed, and
   `confirm()` deletes delivered records. A wait that polls the ledger
   therefore misses every reply that was already delivered, which is the
   common case by the time the sender asks. The durable record is the session
   transcript, where a delivered peer message appears as a custom message
   entry whose details carry the message id (and the ids of a batched
   delivery).

5. **The transcript alone is not enough either.** An inbound peer message is
   delivered with a steering send, which only enqueues into the agent-core
   steering queue; the transcript entry appears when that queue drains. A
   wait that occupies the agent loop therefore sees a reply that has already
   arrived but has not yet become a transcript entry - and a transcript-only
   match would time out on an answer that is sitting right there. The reply
   has to be matched where it actually is, at the moment it arrives.

The cost is paid on both ends. A session that asks another session a question
has to keep polling and re-read its own history to know whether the answer
came, and a session that receives a question cannot say which message it is
answering.

## Solution

Make a peer message able to carry a correlation fact, and make waiting for
that fact a supported operation.

- A sent peer message may carry a correlation id. The sender sets one
  explicitly when it wants to wait for the answer, and the sender's durable
  outbox row keeps it across retries and restarts.
- A reply is a peer message marked as a reply that names the correlation id
  it answers. The receiver sees the correlation id and its role in the
  delivered message, and answers with `replyTo` naming it.
- A new peer action, `wait`, blocks until a reply that matches the target
  peer and the correlation id arrives, and reports what it matched, what is
  still undelivered, and - when it gives up - what the target peer was doing.
- The match is decided where the reply is, not where it will end up. A reply
  that arrives during the wait is matched from the inbound delivery event,
  which carries the sender, the correlation id, and the body at the moment of
  arrival. A reply that was already delivered before the wait started is
  matched from the session transcript, which is durable and survives delivery
  confirmation.
- The target grammar is the existing one, for the peer path. `wait` resolves
  its target through the same resolver the send path uses, so a form that
  works for `send` works for `wait`, and an ambiguous target refuses the same
  way, naming the branch and the working directory.
- The wait covers the peer path only. A subagent target (`pueue:N`) does not
  travel the peer path: `send` routes it to a subagent steer and returns
  before any outbox row, wire frame, or transcript entry exists, so there is
  no reply for a wait to match. `wait` refuses a subagent target by name and
  says so.

Group addressing, cross-machine delivery, and automatic answering are not
part of this. The correlation id is the prerequisite for both group
addressing and a reply-scoped inbox, so it lands first.

## User Stories

### Sending a question that expects an answer

1. As a session that needs another session's answer, I want to send a peer
   message with a correlation id, so that the answer to that question can be
   told apart from every other message I receive.
2. As a session that wants to wait for an answer, I want the correlation id
   to be chosen by me and reported back to me, so that I can name the same id
   in the wait call without reading it out of a file.
3. As a session that does not need an answer, I want to send a peer message
   exactly as I do today, so that the existing one-way use of the tool is
   unchanged.
4. As a sender whose peer is busy or latched, I want the correlation id to
   survive the retry, so that the answer that eventually arrives is still
   matched to the question I asked.
5. As a sender, I want to know from the peer's published registration whether
   that peer understands correlation ids, so that I do not wait for an answer
   that the receiver cannot produce.
6. As a sender, I want a peer that does not understand correlation ids to be
   detected before I send the question, so that the send result can say the
   answer will never come. This warning is for questions only; an answer
   does not expect an answer, so it does not get one.
7. As a sender, I want a malformed correlation id I supplied to be refused
   rather than silently replaced, so that a typo does not become an id I
   cannot wait on.
8. As a sender, I want a correlation id already in use by one of my live
   questions to be refused, so that two questions cannot share an id and one
   answer cannot satisfy the wrong wait.
9. As a sender, I want to ask the tool to mint a correlation id for my
   question, so that I do not have to invent one and risk colliding with a
   question I already asked.
10. As a sender, I want a correlation id I already used to be refused, so
    that a later question cannot reuse an id whose answer has already been
    read or delivered.

### Receiving a question and answering it

11. As a session that receives a peer message carrying a correlation id, I
   want the delivered message to show that id, so that I know which message I
   am looking at.
12. As a session that answers a question, I want to send my answer with
    `replyTo` naming the correlation id I was given, so that the sender can
    match it as an answer without guessing.
13. As a session that receives several peer messages in one batched delivery,
    I want each message's correlation id kept with that message, so that a
    batched delivery does not merge two questions into one unanswerable blob.
14. As a session that receives a peer message with no correlation id, I want
    it delivered exactly as it is today, so that one-way messages are
    unchanged.
15. As a session that receives a reply, I want the reply's correlation id
    visible to me as well, so that a thread of question and answer reads in
    order.
16. As a session that receives a peer message whose correlation id contains
    control characters, I want the message refused rather than rendered, so
    that a remote peer cannot forge lines in my transcript.

### Waiting for an answer

17. As a session waiting for an answer, I want to block until the matching
    reply arrives, so that I do not have to poll on a schedule.
18. As a session waiting for an answer, I want to be told the body of the
    reply that matched, so that I can act on it without opening the peer
    inbox.
19. As a session waiting for an answer, I want the wait to name the sender
    that actually replied, so that a message from another peer cannot be
    mistaken for my answer.
20. As a session waiting for an answer, I want the wait to reject a reply
    that quotes my question but came from a different peer, so that another
    session's message cannot satisfy my wait.
21. As a session waiting for an answer, I want the wait to reject a question
    from the target peer that happens to carry the same id, so that only a
    reply marked as one can satisfy my wait.
22. As a session waiting for an answer, I want to give the wait a timeout,
    so that a peer that never answers does not block me forever.
23. As a session whose wait timed out, I want to be told the target peer's
    last observed state and what it was working on, so that I can tell
    "finished without answering" from "still working".
24. As a session whose wait timed out, I want the matching messages that were
    never delivered to be listed as still in flight, so that a lost message
    is visible as lost rather than as silence.
25. As a session whose wait is holding a matching reply that had arrived but
    was still queued for delivery, I want the wait to return that reply
    immediately rather than time out on an answer that was already there.
26. As a session that is interrupted while waiting, I want the wait to end
    and report that it was interrupted, so that an aborted turn does not leave
    me blocked.
27. As a session waiting for an answer, I want the wait to find a reply that
    was delivered before the wait started, so that a race between the reply
    and the wait does not lose the answer.
28. As a session waiting for an answer, I want the wait to leave the reply in
    place, so that waiting does not consume the message I still want to read
    in the transcript.
29. As a session waiting for an answer, I want the wait to report how many
    further matching replies arrived, so that a peer that answered twice does
    not hide the second answer.
30. As a session waiting for an answer from a peer that is not live, I want
    an immediate refusal naming the accepted target forms, so that I learn
    the grammar instead of waiting for a peer that will never answer.
31. As a session waiting for an answer from a subagent run, I want the wait
    refused by name, so that I learn the wait covers peer sessions only
    rather than blocking on a reply that can never arrive.
32. As a session waiting for an answer from an ambiguous target, I want the
    refusal to name each candidate's branch and working directory, so that I
    can pick the right peer and wait again.
33. As a session waiting for an answer, I want the same peer target forms to
    work as in `send`, so that one grammar serves both actions.
34. As a session waiting for an answer from myself, I want an immediate
    refusal, so that the wait cannot resolve to this session's own messages.
35. As a session waiting for an answer that has no correlation id, I want the
    wait to accept a message from that peer that arrived after the wait
    started, so that a one-way conversation can still be waited on.
36. As a session waiting for an answer that has no correlation id, I want
    messages the peer sent before the wait started to be excluded, so that an
    old message cannot be reported as the answer.
37. As a session that wants to wait for a reply but is not prepared to block,
    I want a short timeout to be honored exactly, so that the wait returns
    on my schedule and not later.

### Ownership, safety, and operation

38. As a session that receives a reply, I want the reply delivered with the
    same authority text as every other peer message, so that a reply cannot
    grant permissions or launder an approval.
39. As an operator, I want the correlation id to have one owner in the
    codebase, so that the wire field, the outbox row, and the matcher cannot
    drift apart.
40. As an operator, I want the wait to cost one wait, not a poll loop, so
    that waiting on a peer does not hammer the filesystem.
41. As an operator, I want a wait to be observable, so that a stuck wait
    does not look like an idle session.
42. As an operator, I want a peer that does not understand correlation ids to
    still receive and accept a plain peer message, so that adding
    correlation ids does not break a mixed-version peer mesh.
43. As an operator, I want the wire to stay compatible with a peer that does
    not know about correlation ids, so that a mixed mesh keeps working during
    a rolling upgrade.
44. As an operator, I want the wait's own state to live with the session that
    started it, so that a second session cannot observe or cancel it.
45. As a session that sent a question, I want the correlation id to be
    recoverable from my own outbox for as long as the outbox keeps the row,
    so that I can wait for it later.

## Implementation Decisions

### The correlation id is an optional field on the existing message frame

- The message frame gains an optional correlation field carrying the id and a
  role: `question` when the message asks and expects an answer, `reply` when
  it answers the question with that id. It is optional, so a peer built
  without it validates the frame and ignores the field, and a frame that
  carries it is still accepted by a peer that does not know the field.
- The wire version does not move. The field is additive and optional, so a
  mixed-version mesh keeps working during a rolling upgrade, which is the
  same rolling-upgrade posture the ported protocol took.
- An inbound frame whose correlation id is not a valid token, or whose role
  is neither `question` nor `reply`, is refused at the wire boundary, not
  sanitized and rendered. The wire validator is the enforcement point, so a
  hostile peer cannot smuggle a newline or a control character into the
  delivered header and forge transcript lines.

### One owner for the correlation id

- A single module owns: what a valid correlation id is, how one is minted
  when the caller does not supply it, how it travels on the wire, how it is
  stored on an outbox row, and how a delivered message is matched against a
  target and a correlation id. Every other module calls into it. This follows
  the repo rule that one protocol fact has one owner.
- A valid correlation id is a short token of printable, non-control
  characters, bounded in length. The same rule applies to an id a caller
  supplies, to an id the sender mints, and to an id that arrives on the
  wire.
- The minting rule:
  - The send action gains three optional parameters. `correlation` carries an
    id the caller chose; `mintCorrelation` asks the tool to choose one;
    `replyTo` names the question the message answers. The first two are
    omitted for an ordinary one-way send.
  - `correlation` and `mintCorrelation` together are a parameter error: the
    caller asked for two different things at once.
  - A caller-supplied id that is not a valid token is refused. It is not
    silently reminted: a typo must not become an id the caller cannot wait
    on.
  - A caller-supplied id on an outbound question is refused when it is
    already in use by one of this session's questions. The id must be unique
    across the session's live outbox rows and across the ids the durable
    transcript records, so that a match identifies exactly one question and
    an answer to one question cannot satisfy the wait for another.
  - An answer is exempt from that uniqueness check. Answering reuses the id
    the incoming question carried, which is by definition already in the
    transcript, so a uniqueness check on answers would refuse every answer.
  - A caller who supplies no id gets none. The one-way send contract is
    unchanged and no id is minted on its behalf: a send carries a correlation
    id only when the caller supplies one, or asks the tool to mint one.
    Minting happens only when the caller asks for it, so no id appears on a
    message that did not ask to be waited on.
  - When the caller asks the tool to mint one, the minted id is reported in
    the send result, so a waiting session never has to read a file to learn
    it. The minted id is unique in the same way a supplied id must be.
  - A send with neither parameter sends exactly the message it sends today,
    with no id anywhere in the frame, the outbox row, or the delivered
    message. A one-way send is not silently turned into a question.

### The peer publishes whether it understands correlation ids

- The registration record gains an optional field saying the peer supports
  correlation ids, exactly like the existing optional `notify` field: absent
  means "no", not "corrupt registration". The registry validator accepts
  both shapes.
- The registration is the pre-send source of peer facts, so a sender can see
  whether the target can answer *before* it sends the question. The hello
  frame's capability list is not that source: the hello frame is written by
  the dialer and advertises the caller's own support, and the target's
  capabilities only come back in the exchange response, after the message
  was already dispatched.
- A send carrying a correlation id as a question (through `correlation` or
  `mintCorrelation`), whose target is a live peer that does not advertise
  the support, returns a result that says the answer will never arrive. The
  message is still delivered; the sender is told the truth about the reply.
  An answer (a send through `replyTo`) is excluded from that warning: an
  answer does not expect an answer, so telling the sender one will never
  arrive would be false. A one-way send carries no id and gets no warning,
  so its result is unchanged.

### The outbox row keeps the correlation id

- The durable outbox row gains the correlation id. It is written when the
  row is created and preserved on every replay, so a message that is refused
  and retried is still answerable under the same id.
- A replay after a restart reads the id from the row, not from memory, so a
  session that was reloaded can still wait for the answer to a question it
  asked before the reload.
- The row's existing outcome classification is unchanged. An uncertain
  receipt stays uncertain; correlation changes nothing about when a row is
  retried.
- The row is pruned on the outbox's existing retention schedule (seven days
  from the row's last update). A correlation id is therefore recoverable
  from the outbox only while the row is retained. A question older than the
  retention window is waited on with a correlation id the caller kept, not
  one recovered from the outbox.

### The inbound path carries the correlation id to the delivered message

- The inbound service keeps the correlation id on the pending row and on the
  delivered details, so the id survives the wait in the receiver's queue
  and reaches the delivered message.
- The delivered custom message shows the correlation id and its role
  (question or reply) when there is one. A message with no correlation id is
  delivered byte-identically to today.
- Batch composition keeps each frame's own correlation id with that frame.
  A batched delivery still carries every covered message id, so the existing
  reconciliation is untouched.
- The receiver's inbound ledger is unchanged as a store. Its records become
  one of the sources a wait reads; they are never the only source.

### The wait matches where the reply is

A reply has three sources it can be found in, and the wait reads all three.

- **A reply that arrives during the wait** is matched from the inbound
  delivery event. The delivery path emits, per delivered frame, the sender,
  the correlation id, and the body, at the moment the frame is handed to the
  host. This is the authoritative source: the frame has arrived even though
  the steering queue that carries it has not yet drained into the
  transcript, which is exactly the state a wait that occupies the agent loop
  will be in.
- **A reply that was delivered before the wait started** is matched from the
  session transcript, which is durable and survives delivery confirmation.
- **A reply that arrived but is still queued for delivery** is visible in the
  receiver's inbound ledger record, which keeps the delivered details
  including the correlation id. It is matched there as well, and a matching
  queued reply satisfies the wait just as a delivered one does: the wait
  returns it immediately and does not wait out its timeout on a message it
  has already found.

So the match rule is one rule applied to three sources: a candidate matches
when its role is `reply`, its sender is the target peer, its correlation id
equals the wait's id when the wait names one, and the message arrived at or
after the question was sent. A question the target peer sends carrying the
same id is not a reply and never satisfies the wait.

The same delivery can be visible in more than one source at once - a reply
that was delivered is in the transcript and may still be in the ledger
record. Candidates are deduplicated by message id before counting, so the
further-reply count counts each reply once.

### The wait subscribes before it scans

- The wait subscribes to the inbound delivery notification **before** it
  reads the transcript. A reply delivered between the scan and the
  subscription would otherwise trigger neither path and the wait would time
  out on an answer that is already in the transcript.
- After subscribing, the wait reads the transcript immediately, so a reply
  delivered before the wait started is still found.
- After every wake - a delivery event, a timeout, an abort - the wait
  rechecks the transcript, so a reply that became a transcript entry after
  the event that announced it is not missed.
- The wait does not poll on a timer. It is woken by the inbound delivery
  path and by the abort signal. The transcript is read at most once per
  wake.

### The wait anchors on the question, not on the whole history

- When the wait names a correlation id, the match is that id and the message
  must also have arrived at or after the question was sent, using the
  question's send time from the outbox row. The id is unique by construction
  (see the minting rule), so the lower bound is a second guard: it keeps an
  id that was somehow reused after its row was delivered from matching the
  earlier question's reply.
- When the question's outbox row is no longer retained, there is no send
  time to bound on. The wait then falls back to the wait start as its lower
  bound, the same as a no-correlation wait, and says so in its result, so a
  caller whose row has aged out knows a reply delivered before the wait will
  not be matched.
- When the wait names no correlation id, the match is any message from the
  target peer **that arrived at or after the wait started**. Messages the
  peer sent earlier are excluded from the match and from the further-reply
  count, so a wait cannot report a stale message as the answer.
- When the caller waits on a question it sent earlier and names that
  question's correlation id, the id is the anchor, and the earlier message
  is excluded by the id rule.

### The wait reports without consuming

- On a match, the wait returns the matching reply's sender, correlation id,
  and body, and the number of further matching replies that arrived with it.
- On a timeout, the wait returns the target's last observed phase and its
  published intent (label and touched paths, as published by the peer
  intent), plus the matching messages that were never delivered. A matching
  message that had arrived but was still queued would have satisfied the
  wait, so it never appears as a timeout hint.
- On an abort, the wait returns that it was interrupted and the same
  in-flight hint. It does not cancel the peer's message.
- The wait does not consume the reply. The reply stays in the session
  transcript, which is where a delivered message stays readable after the
  wait. The unified inbox is not that place: it lists pending inbound rows
  and drops a row once the message is accepted, so it cannot be promised as
  a place to re-read a delivered reply. The wait therefore reports the
  matching reply's body in its own result rather than pointing at an inbox
  that no longer holds it.
- The waiting state lives with the session that started it and is not
  published to peers. A wait is not a shared coordination object.

### The reply is matched, never trusted by position

- A reply is only a match when its role is `reply`, its sender is the target
  peer and its correlation id equals the one the wait named. A message from
  another peer that quotes the same correlation id is not a match, a question
  from the target peer carrying the same id is not a match, and a message
  from the target peer without a correlation id is not a match when the wait
  named one.
- Every inbound peer message, including a reply, is delivered with the
  existing authority text. A reply can never grant permissions, approve an
  action, or ask the receiver to change configuration, and the authority
  text says so.

### The tool surface

- The peer tool gains one action, `wait`, and the send action gains three
  optional parameters. The action list becomes
  `send | peers | outbox | inbox | retry | cancel | resume | wait`.
- `wait` takes:
  - `target`: the same peer target forms `send` takes. A subagent target is
    refused by name.
  - `correlation`: optional. The id to wait for. When it is present the
    match is that id. When it is absent the match is any message from the
    target peer that arrived at or after the wait started.
  - `timeoutMs`: optional. How long the wait blocks. When it is absent the
    wait uses the tool's default timeout, and a timeout of zero is a
    parameter error rather than an immediate return.
- `send` gains:
  - `correlation`: optional. An id the caller chose, for a question.
  - `mintCorrelation`: optional boolean. Ask the tool to choose an id and
    report it in the result. Defaults to false.
  - `replyTo`: optional. The correlation id this message answers. It sets
    the role to `reply` and is exempt from the uniqueness check.
- `correlation` and `replyTo` together, or `mintCorrelation: true` and
  `replyTo`, are parameter errors: a message is a question or an answer, not
  both. A minted id belongs to a question, so it cannot answer one.
- The parameter checks live in the existing pure parameter module, so the
  tool body holds no checks of its own.

### Not in this spec

- Group or broadcast addressing, topic subscriptions, and a reply-scoped
  inbox. The correlation id is the prerequisite for all of them, but they are
  separate changes.
- Automatic answering. The receiving agent decides to answer; nothing replies
  on its behalf.
- Cross-machine delivery, which is a separate proposal with its own
  transport phases.
- Any change to the inbound batching rules, the authority text, or the
  target grammar.

## Testing Decisions

- A good test asserts observable behavior at the seam under test: what a
  peer receives, what a tool call returns, what lands in the transcript, and
  what survives a restart. It does not assert private field names, private
  function names, or the internal shape of a module.
- **Pure matcher module**: unit tests over candidates and a target and a
  correlation id, in the style of the existing pure-module tests (target
  resolver, peer parameter refusal, refusal text). Cases: exact correlation
  match; a different correlation id does not match; a different sender does
  not match; a candidate with no correlation id matches only a wait that
  names none; a candidate older than the wait start is excluded from a
  no-correlation wait; a candidate with the right id but older than the
  question's send time is excluded; a question from the target peer carrying
  the wait's id is not a reply and does not match; the same delivery visible
  in two sources is counted once; a malformed correlation id is refused by
  the parameter check.
- **Wire**: the frame encoder and validators accept a message frame that
  carries a valid correlation id, accept one that does not, refuse one
  whose correlation id contains a control character, a newline, or is the
  wrong type or too long, and refuse one whose role is neither `question`
  nor `reply`.
- **Registration**: a registration that advertises correlation support reads
  as valid, a registration without the field reads as valid and as "no
  support", and a registration with a malformed field is refused.
- **Outbox durability**: a row with a correlation id is written with it,
  survives a reload of the store, and replays with the same id. A
  caller-supplied id that duplicates a live row is refused; a caller-supplied
  id that the transcript already records is refused after its outbox row is
  gone; an answer carrying an id already in the transcript is accepted; a
  malformed caller-supplied id is refused; an omitted id leaves the send
  unchanged. Prior art: the existing outbox store tests, which already cover
  reload and replay.
- **Two real peers in one process**: an end-to-end case in the style of the
  existing native transport test, which runs two real peer services against a
  temp agent dir. Cases: peer A sends a correlated question, peer B receives
  it with the id visible, peer B answers with `replyTo` naming that id, peer
  A's wait returns that answer with the right sender; a message from a third
  peer carrying
  the same id does not satisfy peer A's wait; a question from peer B
  carrying the same id does not satisfy peer A's wait; a reply visible in
  two sources at once counts once in the further-reply count; a wait that
  starts after the
  answer was delivered still finds it; a reply that arrives while the wait is
  blocked is matched from the delivery event even though it has not yet
  become a transcript entry; a wait whose matching reply is queued but not
  yet delivered returns that reply immediately instead of timing out; a wait
  with an expired timeout returns the target's last observed state and lists
  a never-delivered match as in flight; a wait for a
  target that is not live refuses immediately; a wait on an ambiguous target
  refuses and names each candidate's branch and working directory; a wait
  on a subagent target refuses by name rather than blocking; a wait whose
  question row has aged out falls back to the wait start and says so.
- **Tool surface**: the parameter checks for the new action and its
  parameters are tested in the existing pure parameter module, so the tool
  body stays free of checks. Cases: `correlation` with `replyTo` is refused;
  `mintCorrelation` with `replyTo` is refused; `correlation` with
  `mintCorrelation` is refused; a wait with a zero timeout is refused; a
  wait with a malformed correlation id is refused.
- **No test relies on wall-clock timing beyond a small, bounded timeout.**
  Timeouts in tests are the smallest value that still exercises the path,
  and the suite must not slow the full peer and subagent run.

## Out of Scope

- Group, topic, or broadcast addressing.
- Cross-machine or cross-host peer delivery.
- A reply-scoped inbox view, and any change to the tasks overlay or the
  peer section beyond what the new action's output needs.
- Automatic answering, or any model-driven reply on the receiver's behalf.
- Changing the inbound batching rules, the authority text, the target
  grammar, or the peer error surface.
- A delivered-message view in the unified inbox, or any change to the
  existing pending-row removal behavior.
- Any change to how a peer message is delivered, other than carrying the
  correlation id.
- Durable, shared wait state, or a wait another session can observe or
  cancel.
- Recovering a correlation id from the outbox after the outbox's seven-day
  retention window.
- Subagent-to-subagent answering, and waiting on a subagent target at all:
  the peer path is the only path a correlation id travels today.

## Further Notes

- The repo's own peer diagnosis ranks this first: "`peer wait` does not
  exist (gap, not a bug)". The diagnosis already names the anchor this spec
  adopts: the durable source that survives delivery is the session
  transcript, because confirming a delivery removes the record from the
  ledger.
- The diagnosis also warns that the wait must not anchor on a run-finished
  event: a peer may end a turn without replying, may be compacted, or may
  have queued follow-ups. A reply is a delivered message, not a lifecycle
  event, so this spec anchors on the delivery event, the transcript, and the
  inbound ledger record, and never on a lifecycle event. The target's phase
  is reported as context on a timeout, never used as the match condition.
- The transcript is the durable record, but it is not the only record. A
  steering delivery becomes a transcript entry only when the agent loop
  drains it, so a wait that blocks on the agent loop cannot rely on the
  transcript alone. The three-source rule - delivery event, transcript,
  ledger record - is what makes the wait correct in the state it actually
  runs in.
- The correlation id is deliberately small on purpose. It is the primitive
  that group addressing, a reply-scoped inbox, and a shared task registry
  would all need, and each of those is a separate, reviewable change.
- The registration field, not the hello capability list, is how a sender
  knows before sending whether waiting can ever produce an answer. Without
  it, a sender would wait for a reply from a peer that never answers, and
  the timeout would be the only signal.

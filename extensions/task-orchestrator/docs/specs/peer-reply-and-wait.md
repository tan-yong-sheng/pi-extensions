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
- A reply is a peer message that names the correlation id it answers. The
  receiver sees the correlation id in the delivered message, and passes it
  back when it answers.
- A new peer action, `wait`, blocks until a reply that matches the target
  peer and the correlation id arrives, and reports what it matched, what is
  still undelivered, and - when it gives up - what the target peer was doing.
- The reply is matched against the session transcript, which is durable and
  survives delivery confirmation. The receiver's inbound ledger supplies the
  "still undelivered" hint, never the answer.
- The target grammar is the existing one. `wait` resolves its target through
  the same resolver the send path uses, so a form that works for `send` works
  for `wait`, and an ambiguous target refuses the same way, naming the branch
  and the working directory.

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
5. As a sender, I want a peer that does not understand correlation ids to be
   detectable before I ask a question, so that I know whether an answer will
   ever come back.
6. As a sender, I want a peer message to state that it expects an answer only
   when the receiving peer advertised support for it, so that I never wait
   for an answer that the receiver cannot produce.

### Receiving a question and answering it

7. As a session that receives a peer message carrying a correlation id, I
   want the delivered message to show that id, so that I know which message I
   am looking at.
8. As a session that answers a question, I want to send my answer naming the
   correlation id I was given, so that the sender can match it without
   guessing.
9. As a session that receives several peer messages in one batched delivery,
   I want each message's correlation id kept with that message, so that a
   batched delivery does not merge two questions into one unanswerable blob.
10. As a session that receives a peer message with no correlation id, I want
    it delivered exactly as it is today, so that one-way messages are
    unchanged.
11. As a session that receives a reply, I want the reply's correlation id
    visible to me as well, so that a thread of question and answer reads in
    order.

### Waiting for an answer

12. As a session waiting for an answer, I want to block until the matching
    reply arrives, so that I do not have to poll on a schedule.
13. As a session waiting for an answer, I want to be told the body of the
    reply that matched, so that I can act on it without opening the peer
    inbox.
14. As a session waiting for an answer, I want the wait to name the sender
    that actually replied, so that a message from another peer cannot be
    mistaken for my answer.
15. As a session waiting for an answer, I want the wait to reject a reply
    that quotes my question but came from a different peer, so that another
    session's message cannot satisfy my wait.
16. As a session waiting for an answer, I want to give the wait a timeout,
    so that a peer that never answers does not block me forever.
17. As a session whose wait timed out, I want to be told the target peer's
    last observed state and what it was working on, so that I can tell
    "finished without answering" from "still working".
18. As a session whose wait timed out, I want the undelivered matching
    messages listed as still in flight, so that a lost message is visible as
    lost rather than as silence.
19. As a session that is interrupted while waiting, I want the wait to end
    and report that it was interrupted, so that an aborted turn does not leave
    me blocked.
20. As a session waiting for an answer, I want the wait to find a reply that
    was delivered before the wait started, so that a race between the reply
    and the wait does not lose the answer.
21. As a session waiting for an answer, I want the wait to leave the reply in
    place, so that waiting does not consume the message I still want to read
    in the inbox.
22. As a session waiting for an answer, I want the wait to report how many
    matching replies arrived, so that a peer that answered twice does not
    hide the second answer.
23. As a session waiting for an answer from a peer that is not live, I want
    an immediate refusal naming the accepted target forms, so that I learn
    the grammar instead of waiting for a peer that will never answer.
24. As a session waiting for an answer from an ambiguous target, I want the
    refusal to name each candidate's branch and working directory, so that I
    can pick the right peer and wait again.
25. As a session waiting for an answer, I want the same target forms to work
    as in `send`, so that one grammar serves both actions.
26. As a session waiting for an answer from myself, I want an immediate
    refusal, so that the wait cannot resolve to this session's own messages.
27. As a session waiting for an answer that has no correlation id, I want the
    wait to accept any message from that peer, so that a one-way conversation
    can still be waited on.
28. As a session that wants to wait for a reply but is not prepared to block,
    I want a short timeout to be honored exactly, so that the wait returns
    on my schedule and not later.

### Ownership, safety, and operation

29. As a session that receives a reply, I want the reply delivered with the
    same authority text as every other peer message, so that a reply cannot
    grant permissions or launder an approval.
30. As an operator, I want the correlation id to have one owner in the
    codebase, so that the wire field, the outbox row, and the transcript
    matcher cannot drift apart.
31. As an operator, I want the wait to cost one wait, not a poll loop, so
    that waiting on a peer does not hammer the filesystem.
32. As an operator, I want a wait to be observable, so that a stuck wait
    does not look like an idle session.
33. As an operator, I want a peer that advertises no correlation support to
    still receive and accept a plain peer message, so that adding
    correlation ids does not break a mixed-version peer mesh.
34. As an operator, I want the wire to stay compatible with a peer that does
    not know about correlation ids, so that a mixed mesh keeps working during
    a rolling upgrade.
35. As an operator, I want the wait's own state to live with the session that
    started it, so that a second session cannot observe or cancel it.
36. As a session that sent a question and never waited, I want the
    correlation id to be recoverable from my own outbox, so that I can wait
    for it later.

## Implementation Decisions

### The correlation id is an optional field on the existing message frame

- The message frame gains an optional correlation id field. It is optional,
  so a peer built without it validates the frame and ignores the field, and
  a frame that carries it is still accepted by a peer that does not know the
  field.
- The hello frame's capability list gains one entry meaning "this peer
  understands correlation ids". The capability string that identifies the
  wire as a whole is not renamed or changed; it is compared exactly by peers.
- The wire version does not move. The field is additive and optional, so a
  mixed-version mesh keeps working during a rolling upgrade, which is the
  same rolling-upgrade posture the ported protocol took.

### One owner for the correlation id

- A single module owns: what a valid correlation id is, how one is minted
  when the caller does not supply it, how it travels on the wire, how it is
  stored on an outbox row, and how a transcript entry is matched against a
  target and a correlation id. Every other module calls into it. This
  follows the repo rule that one protocol fact has one owner.
- The minting rule: a caller-supplied id is accepted when it is a short,
  printable, unambiguous token; otherwise the sender's outbox mints one.
  The minted id is reported to the caller in the send result, so a waiting
  session never has to read a file to learn it.
- The matching rule: a transcript entry counts as a match when its sender is
  the target peer and, when the wait names a correlation id, the entry's
  correlation id equals it. When the wait names no correlation id, any
  message from that peer matches.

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

### The inbound path carries the correlation id to the transcript

- The inbound service keeps the correlation id on the pending row and on the
  delivered details, so the id survives the wait in the receiver's queue
  and reaches the delivered message.
- The delivered custom message shows the correlation id when there is one.
  A message with no correlation id is delivered byte-identically to today.
- Batch composition keeps each frame's own correlation id with that frame.
  A batched delivery still carries every covered message id, so the existing
  reconciliation is untouched.
- The receiver's inbound ledger is unchanged as a store. The ledger's
  inflight rows become the "still undelivered" hint for a wait; they are
  never the source of an answer.

### The wait is a blocking peer action

- The peer tool gains an action, `wait`. Its parameters are a target, an
  optional correlation id, and an optional timeout.
- The action resolves its target through the existing target resolver, with
  the same tiers and the same ambiguity and not-found refusals as the send
  path. A wait on this session's own identity is refused.
- The wait first scans the session transcript for a matching delivery, so a
  reply that arrived before the wait started is found. If there is no match,
  it subscribes to the inbound delivery notification and waits for the next
  matching delivery, or for the timeout, or for the abort signal.
- The wait does not poll on a timer. It is woken by the inbound delivery path
  and by the abort signal. The transcript is read at most once per wake.
- On a match, the wait returns the matching reply's sender, correlation id,
  and body, and the number of further matching replies that arrived with it.
- On a timeout, the wait returns the target's last observed phase and its
  published intent (label and touched paths, as published by the peer
  intent), plus the matching messages that are still undelivered.
- On an abort, the wait returns that it was interrupted and the same
  undelivered hint. It does not cancel the peer's message.
- The wait does not consume the reply. The reply stays in the session
  transcript and in the unified inbox view.
- The waiting state lives with the session that started it and is not
  published to peers. A wait is not a shared coordination object.

### The reply is matched, never trusted by position

- A reply is only a match when its sender is the target peer and its
  correlation id equals the one the wait named. A message from another peer
  that quotes the same correlation id is not a match, and a message from the
  target peer without a correlation id is not a match when the wait named
  one.
- Every inbound peer message, including a reply, is delivered with the
  existing authority text. A reply can never grant permissions, approve an
  action, or ask the receiver to change configuration, and the authority
  text says so.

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
- **Pure matcher module**: unit tests over transcript entries and a target
  and a correlation id, in the style of the existing pure-module tests
  (target resolver, peer parameter refusal, refusal text). Cases: exact
  correlation match; a different correlation id does not match; a different
  sender does not match; a batched entry matches every id it covers; an
  entry with no correlation id matches only a wait that names none; a
  malformed correlation id is refused by the parameter check.
- **Wire**: the frame encoder and validators accept a message frame that
  carries a correlation id, accept one that does not, and reject a frame
  whose correlation id is the wrong type or too long. The hello capability
  list validates.
- **Outbox durability**: a row with a correlation id is written with it,
  survives a reload of the store, and replays with the same id. Prior art:
  the existing outbox store tests, which already cover reload and replay.
- **Two real peers in one process**: an end-to-end case in the style of the
  existing native transport test, which runs two real peer services against a
  temp agent dir. Cases: peer A sends a correlated question, peer B receives
  it with the id visible, peer B answers with the id, peer A's wait returns
  that answer with the right sender; a message from a third peer carrying
  the same id does not satisfy peer A's wait; a wait that starts after the
  answer was delivered still finds it; a wait with an expired timeout
  returns the target's last observed state and the undelivered hint; a wait
  for a target that is not live refuses immediately; a wait on an ambiguous
  target refuses and names each candidate's branch and working directory.
- **Tool surface**: the parameter checks for the new action and its
  parameters are tested in the existing pure parameter module, so the tool
  body stays free of checks.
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
- Any change to how a peer message is delivered, other than carrying the
  correlation id.
- Durable, shared wait state, or a wait another session can observe or
  cancel.
- Subagent-to-subagent answering, which the peer/subagent target grammar
  already routes but which this spec does not exercise.

## Further Notes

- The repo's own peer diagnosis ranks this first: "`peer wait` does not
  exist (gap, not a bug)". The diagnosis already names the anchor this spec
  adopts: the durable source that survives delivery is the session
  transcript, because confirming a delivery removes the record from the
  ledger.
- The diagnosis also warns that the wait must not anchor on a run-finished
  event: a peer may end a turn without replying, may be compacted, or may
  have queued follow-ups. A reply is a delivered message, not a lifecycle
  event, so this spec anchors on the transcript and the inbound delivery
  path only. The target's phase is reported as context on a timeout, never
  used as the match condition.
- The correlation id is deliberately small on purpose. It is the primitive
  that group addressing, a reply-scoped inbox, and a shared task registry
  would all need, and each of those is a separate, reviewable change.
- The capability entry for correlation support is how a sender knows whether
  waiting can ever produce an answer. Without it, a sender would wait for a
  reply from a peer that never answers, and the timeout would be the only
  signal.

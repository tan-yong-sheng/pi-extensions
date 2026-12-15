# ADR-0018: Queue a peer message while the receiver is mid-turn

Status: accepted (2026-12-03)
Scope: `task-orchestrator` extension — the inbound peer path
(`peer/protocol.ts`, `peer/service.ts`, `peer/unified-inbox.ts`,
`ui/message-section.ts`)

## Context

`peer/service.ts` tracked the receiver's phase (`idle` / `busy`) but the
phase never reached the delivery decision. `deliver()` asked only
`host.canSubmit()`, which is `() => !shuttingDown`, so a message that
arrived during the receiver's turn was submitted as a steer
immediately.

A steer lands in the middle of the turn the receiver is running. The
receiver's own answer is interrupted, the message is read out of context
(the receiver never finishes what it was doing first), and the delivered
text lands among the receiver's own tool calls rather than at a turn
boundary. The sender gets a truthful `"accepted"` receipt, so nothing
signals that the message interrupted a turn in progress.

The sender's durable outbox (ADR-0007) already retries a *refused*
message, but a steer is accepted, so the outbox never sees a problem
worth retrying. The refusal path existed for the latch, not for the
busy case.

## Decision

**A message that arrives while the receiver is busy is queued and
delivered when the receiver's turn ends. It is never handed to the
receiver as a steer mid-turn.**

1. `peer/service.ts` `deliver()` checks the phase before
   `host.canSubmit()`. A busy receiver pushes the row onto the existing
   pending queue with `busy: true`, records the ledger state `"queued"`
   and returns the `"queued"` receipt. The sender already treats
   `"queued"` as a durable row it does not need to replay.
2. The busy check sits above the `canSubmit()` check on purpose: a row
   that waits on a turn is not the same kind of wait as a row that waits
   on a latched receiver, and the two need different lifetimes.
3. `flushPendingOnce()` returns without submitting while the phase is
   `"busy"`. A flush that runs during a turn therefore never steers.
   The flush stays serialized (`flushChain`), so a flush that follows the
   turn's end finds an empty queue.
4. `agent_settled` sets the phase to `"idle"` and then flushes, so a
   queued row lands at the turn boundary. `agent_start` sets the phase to
   `"busy"`, which is why a row queued during the previous turn is never
   delivered into the next one.
5. A busy row survives longer than a plain queued row:
   `BUSY_HOLD_TTL_MS` (1 h) instead of `QUEUE_TTL_MS` (30 s). The turn may
   run long, and the sender already holds a `"queued"` receipt for the
   row, so the row must not die with the plain queue TTL. The latched
   row keeps its own, longer `LATCH_HOLD_TTL_MS` (24 h): it waits on the
   latch, not on a turn.
6. `PeerInbox.pending.rows` carries the new `busy` flag beside the
   existing `held` flag, so the inbox text and the overlay can say which
   wait a row is in: `held` renders as "held", `busy` as "queued:
   receiver busy, delivers when its turn ends".

Nothing else changes. The inbound batching window (ADR-0014) is
untouched: a queued row is still a single frame in the queue, and the
batch is composed at delivery time as before. `peer wait` is not part of
this ADR.

## Consequences

- A peer message never interrupts a turn in progress. The receiver reads
  it at the next turn boundary, in the order it arrived.
- Delivery is delayed by the length of the receiver's turn instead of
  being interrupted by it. A sender waiting on a reply waits longer, and
  the receipt says `"queued"`, not `"accepted"`.
- A row queued behind a busy receiver that never ends its turn expires
  after `BUSY_HOLD_TTL_MS`. The sender's outbox keeps its own copy of
  the row, so the message is not lost: the sender can still resend.
- `flushPending()` called by a host while the phase is busy is a no-op
  for delivery. The host's own flush at turn end is what lands the rows.

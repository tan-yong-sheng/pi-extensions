# ADR-0018: Queue a peer message while the receiver is mid-turn

Status: accepted (2026-12-03, amended same day after review)
Scope: `task-orchestrator` extension — the inbound peer path
(`peer/protocol.ts`, `peer/service.ts`, `peer/pending-hold.ts`,
`peer/inbound-peer.ts`, `peer/inbound-ledger.ts`,
`peer/unified-inbox.ts`, `ui/message-section.ts`, and the `peer` tool
description in `index.ts`)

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

A second, narrower race sat in the delivery layer: `inbound-peer.ts`
buffers frames for a 50 ms batching window (ADR-0014) and then calls
`pi.sendMessage(..., { deliverAs: "steer" })`. A turn that starts inside
that window still received the message as a steer, because the service's
phase check ran before the window closed.

## Decision

**A message that arrives while the receiver is busy is queued and
delivered when the receiver's turn ends. It is never handed to the
receiver as a steer mid-turn.**

1. `peer/service.ts` `deliver()` checks the phase before
   `host.canSubmit()`. A busy receiver pushes the row onto the existing
   pending queue with `hold: "busy"` (the single persisted hold
   discriminator in `peer/pending-hold.ts`; the inbox exposes it as the
   `busy` flag), records the ledger state `"queued"` and returns the
   `"queued"` receipt. The sender already treats `"queued"` as a durable
   row it does not need to replay.
2. The busy check sits above the `canSubmit()` check on purpose: a row
   that waits on a turn is not the same kind of wait as a row that waits
   on a latched receiver, and the two need different lifetimes.
3. `flushPendingOnce()` gates per row while the phase is `"busy"`: only
   latch-held rows may submit (they were released by `resume()` or
   `agent_start` into the turn that is starting); busy-held and plain
   rows stay queued for the turn end. Expiry pruning runs before the
   gate, so dead rows never count toward `MAX_PENDING` and a flush during
   a long turn still collects them.
4. The pending queue is shared, and it is rewritten whole on every
   arrival, so it is bounded on three axes: `MAX_PENDING` (50 rows in
   total), `MAX_PENDING_PER_SENDER` (5 rows from one sender, so one peer
   cannot starve the others for the length of the turn), and
   `MAX_PENDING_BYTES` (4 MB in total, so a peer cannot force an
   unbounded synchronous rewrite of the queue). A row that does not fit
   is refused with `"queue_full"`, which the sender already retries. The
   same per-sender cap is applied when a queue is restored from disk: a
   queue written before the cap existed is trimmed to it, so one sender
   cannot occupy the shared queue across a restart. The queue-wide row
   cap is enforced on restore too: a file with more rows than
   `MAX_PENDING` is truncated to it. The byte cap bounds
   NEW arrivals only: a restored row was already confirmed to its sender
   as `"queued"`, and the sender settles that receipt as sent, so dropping
   it on restore would lose the message for good. The same reasoning
   applies to the row-count caps: restored rows are exempt from
   truncation because their senders already hold a durable receipt.
   An oversized file (larger than `MAX_FRAME_BYTES`) is rejected before
   parsing and restores no rows; the cap applies to successfully parsed
   rows only.
5. A `"queue_full"` refusal is retryable, so the receiver does not keep
   the message in its dedup window. The admission policy exposes a
   `release` that removes the dedup record again; without it the sender's
   durable retry (which carries the same `messageId`) would be refused as
   a duplicate and the message would be lost instead of retried. The
   rate token stays spent: a refused frame still cost the receiver a
   parse, and refunding it would let a sender bypass the rate limit.
6. `agent_settled` sets the phase to `"idle"` and then flushes, so a
   queued row lands at the turn boundary. `agent_start` sets the phase to
   `"busy"`. `flushPending()` stays serialized through `flushChain`, so
   flushes never overlap; a flush that starts during a turn submits only
   the rows the per-row gate releases.
7. A busy row's TTL is measured from the end of the turn it waited on,
   not from arrival: `BUSY_HOLD_TTL_MS` (1 h) starts at the first
   busy→idle transition after the row arrived, stamped once on the row
   itself (`releaseAt`), so a later turn cannot restart its clock. A row
   restored from disk without a stamp anchors to the service start, so a
   restart is itself a delivery opportunity; such a restored row can still
   expire mid-turn, because it arrived before the current turn and has no
   delivery attempt pending in it. A row that arrived during the current
   turn cannot expire while that turn is still running. A plain row parked
   through a busy turn keeps the same `releaseAt` stamp, so its short queue
   TTL also runs from the turn boundary rather than from its arrival. The
   stamp is written after admission, so every row's byte count includes
   the stamp's room: the charged bytes are never below the bytes the row
   occupies on disk.
   While the inbound latch is on (`stopped`),
   a busy-held row is treated as latch-held — the latch supersedes the
   busy wait and it gets `LATCH_HOLD_TTL_MS` (24 h). That latch lifetime
   anchors at the moment the latch engaged (`latchedAt`), not at the
   row's arrival: a busy row that already waited on a turn is not charged
   that wait against the latch's day. A row that arrived while already
   latched keeps its arrival anchor. The row's persisted `hold` is never
   rewritten, so `resume()` hands it back as the busy row it always was.
   A plain queued row (no hold) keeps its short `QUEUE_TTL_MS` even
   while the latch is on: the latch stops delivery, but the row's
   lifetime is unchanged. If the latch outlasts the queue TTL, the row
   expires despite the sender's `"queued"` receipt — the sender's
   outbox retains the copy and can retry after `resume()`.
8. `peer/inbound-peer.ts` delivers with `deliverAs: "followUp"` instead
   of `"steer"`. While the receiver is streaming, the SDK queues the
   message on the agent's follow-up queue, which is drained only when the
   agent would otherwise stop — the turn boundary — so a turn that starts
   inside the 50 ms batch window still receives the message at its end,
   not mid-turn. While idle, `triggerTurn` still starts a run
   immediately. `"nextTurn"` was rejected: it never starts a run on its
   own, so an idle receiver's message would wait for an unrelated turn.
9. `PeerInbox.pending.rows` carries the `busy` flag beside `held`, and
   `peer/pending-hold.ts` keeps one persisted discriminator (`hold`)
   with the legacy `held: true` shape still loadable. A busy row renders
   as "queued: receiver busy, delivers when its turn ends"; a held row
   renders as "held".
10. The `peer` tool description no longer lists `busy` among the
   refusals that keep a sent row: a busy receiver answers `"queued"`,
   which the outbox already treats as durable.
11. The inbox prints a waiting row's body and summary through per-row
    bounds, so a long body or summary cannot consume the whole output cap
    and hide the rows after it. The bounds carry an explicit truncation
    marker.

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
  `BUSY_HOLD_TTL_MS` after the turn it waited on ends — or, for a row
  restored from disk without a turn-end stamp, `BUSY_HOLD_TTL_MS` after
  the service started, which can be mid-turn (item 7). The sender's
  outbox keeps its own copy of the row, so the message is not lost: the
  sender can still resend.
- A `followUp` enqueued in the narrow window between the agent loop's
  last drain and `agent_settled` is picked up at the end of the next run
  rather than immediately — a delayed delivery, never a mid-turn steer
  and never a loss.
- `flushPending()` called by a host while the phase is busy submits only
  latch-held rows; busy and plain rows land on the flush that follows the
  turn's end.

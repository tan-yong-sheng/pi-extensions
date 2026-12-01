# ADR-0014: Batch inbound peer frames into one delivery

Status: accepted (2026-12-02)
Scope: `task-orchestrator` extension — the inbound delivery path
(`peer/inbound-batch.ts`, `peer/inbound-peer.ts`)

## Context

Every inbound peer frame was delivered as its own custom message. A
peer that answers several questions in one turn, or several peers that
answer at the same moment, therefore produced one transcript entry, one
steer and one model round trip per frame — and repeated the PEER_AUTHORITY
block once per frame, in every one of those turns.

The cost is not just tokens. Each steer interrupts whatever the receiving
session was doing: the model reads N separate "Message from another Pi
session" blocks, holds N separate conversations in its head about who
said what, and answers them one at a time. The receiving session also
loses the fact that the frames were simultaneous, which is exactly the
context that decides whether the answers belong together.

The sender side already groups work: `subagents/lane-batch.ts` composes
several queued subagent requests into one message and bounds the group
by entry count and byte size. The inbound peer path had no equivalent,
because the batching has to happen at the receiver, and the receiver
sees one frame at a time.

## Decision

**Frames that arrive within a short window are delivered as one composed
message. A frame alone is delivered verbatim, byte-identical to the
previous path.**

1. `peer/inbound-batch.ts` owns the composition and is pure: given the
   frames and the authority text it returns the messages to deliver.
   `peerMessageCustom` moved here, so the single-frame shape has exactly
   one definition, shared by delivery and by re-injection.
2. `peer/inbound-peer.ts` `submit()` holds each frame for
   `PEER_BATCH_WINDOW_MS` (50 ms) and then delivers the buffered frames
   through `planPeerBatches`. A window of 0 disables batching, which is
   what the per-frame tests use.
3. A group is bounded by `PEER_BATCH_MAX_ENTRIES` (8) and by
   `PEER_BATCH_MAX_BYTES` (64 KB) of composed text. The bound groups
   frames; it never truncates one. A frame larger than the byte bound is
   delivered on its own.
4. A repeated `messageId` is delivered on its own. That is a sender
   retry: it keeps its own send, its own receipt and its own ledger
   record, so it never rides along in another frame's delivery.
5. Every frame keeps its own durable ledger record. The record holds the
   single-frame message, so a re-injection after a crash re-sends the
   frame on its own — the composed shape is a delivery-time concern, not
   a stored one.
6. The composed message carries every covered `messageId` in
   `details.messageIds`. The transcript scan reads that list, so one
   transcript entry confirms every frame of the batch.
7. A failed send fails every frame of the batch separately: each frame's
   submit promise rejects with the send error and each frame's record is
   dropped only under the rules that already applied to a single frame.
   `peer/service.ts` applies the shared-failure rule on top: a flush where
   every submission rejects counts as one failed round and does not
   increment each row's retry attempts, while a flush where at least one
   submission succeeds counts the rejected rows as individual failures.
   (a record this submission created, and no other send for the same id
   succeeded or is running). The peer outbox then retries each frame on
   its own.
8. The authority block appears once per delivery, at the end of the
   composed text.

## Consequences

- The single-frame path is unchanged: the same bytes reach the model, so
  nothing that depended on one message per peer message has to change.
- A burst costs one round trip instead of N. A frame now waits up to
  50 ms before it is delivered; the peer's receipt is answered when the
  send completes, so the wait is bounded by the window plus the send.
- Reconciliation stays per frame. The ledger, the expiry cap and the
  drop notifications all still speak in frame ids.
- A composed delivery is one transcript entry, so the session history
  shows "3 peer messages" as one entry. The ids inside its details are
  what a reader (or a scan) uses to tell the frames apart.

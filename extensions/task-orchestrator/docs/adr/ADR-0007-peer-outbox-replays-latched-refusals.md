# ADR-0007: A durable peer outbox replays latched refusals

Status: accepted (2026-11-25); transport and inbound-policy clauses superseded by ADR-0008 (2026-11-26). The outbox decision below stands.
Scope: `task-orchestrator` extension — outbound cross-session messaging to other Pi sessions

Does not amend any earlier ADR. It records where cross-session delivery
durability lives and which surface owns each fact. ADR-0006 (one owner per
protocol fact) still governs: this ADR names the owners.

## Context

`send_pi_message`, `list_pi`, and `peer_goal` come from the upstream
`npm:pi-cross-session` package, not from this extension. That transport
refuses a message when the receiver has latched after an observed
cancellation:

```
stopped: Observed cancellation; local user must run /cross-session-resume
(dropped messages never replay)
```

The latch is set inside the receiver (`cross-session.ts`, the `latch()`
helper) when a turn is aborted, when an `agent_settled` event is judged
unsafe, or when the turn signal aborts. It clears only when the local user
runs `/cross-session-resume` or the receiver starts a new process
incarnation. Nothing on the sender side can clear it.

Measured over four days of Pi sessions (2026-11-21 to 2026-11-25, 65
session files): 19 `send_pi_message` calls, 11 delivered, 8 refused with
that same text — roughly 42% of attempts lost the message body. The
refusals are not correlated with the receiver being busy: two idle peers
were refused while two other idle peers accepted. The content is lost, not
delayed; the receiving session re-derived the context instead.

The upstream transport already distinguishes outcomes by error code
(`busy`, `queue_full`, `rate_limited` are retryable; `timeout`,
`connection_closed`, `cancelled`, `transport_error`, `invalid_response`,
`invalid_receipt` mean the receipt is unknown and must never be
auto-retried), and it says explicitly that dropped messages never
replay. What it lacks is a sender-side durable queue that holds a message
until the receiver comes back.

## Decision

**Outbound peer delivery is a durable, replayable outbox owned by this
extension; the upstream transport stays the only transport; the inbound
policy stays upstream's.**

1. `peer/peer-outbox.ts` owns the outbound row: target, message, state
   (`pending` | `sent` | `confirmed` | `dropped`), attempt count, the
   `auto` flag, the last error, the next attempt time, and the claim
   lease. Rows live in a JSON file under the extension's shared tmp root
   (`bgTasksTmpDir()/peer-outbox.json`) and every state change is written
   synchronously, so a refusal cannot lose a message.
   Every mutation is an atomic read-modify-write (temp file + rename,
   serialized by a lock file), so two Pi sessions sharing the file cannot
   erase each other's rows. A row is claimed before it is sent, so the
   same row is never sent twice, and a failed write throws instead of
   being reported as durable.
2. The transport is injected. `index.ts` calls the upstream
   `send_pi_message` tool through `ctx.executeTool(...)` and adapts the
   tool-call outcome in `peer/peer-transport.ts`. The outbox never
   imports the Pi SDK, and no new tool name shadows `list_pi`,
   `send_pi_message`, or `peer_goal` — Pi's tool registry is a
   `Map.set` per name, so re-registering those names would silently
   replace the upstream package. The extension's own surface is a
   separate tool, `bg_peer_message` (actions `send` | `list` |
   `status` | `retry`), declared with `reachesTools: ["send_pi_message"]`
   so the loader knows it calls another tool.
3. Replay runs inside the tool call, not from a timer. Only a tool's
   `execute()` has `ctx.executeTool` — `ExtensionContext` and
   `ExtensionCommandContext` do not — so a background timer cannot reach
   the upstream transport. `bg_peer_message` therefore flushes the due
   rows on every invocation (before acting), which is why a row that was
   refused in an earlier session is delivered as soon as the peer
   accepts a later call.
4. Classification is by upstream error code, not by string matching on
   prose: `accepted` is confirmed, `submitted`/`queued` is sent (the
   receiver holds it), `busy`/`queue_full`/`rate_limited` and the latched
   `stopped` refusal stay `pending` with exponential backoff (1s base,
   5min cap), an unknown receipt stays `pending` with `auto: false` so it
   is never retried automatically, and anything else is `dropped`.
5. The latched `stopped` refusal is recognised as a latched refusal and
   kept: the receiver comes back when the operator resumes it or the
   process restarts, and the queued row is delivered then.
6. An interrupted send leaves the row `pending` with `auto: false`: the
   outcome is unknown, so only an explicit `retry` may send it again.
7. The inbound policy is upstream's, not ours. The receiver decides
   accept/refuse through its own `--cross-session-inbound` flag; this
   extension does not register an inbound listener and does not shadow
   that flag. A latched receiver is a receiver-side fact, and only the
   receiver's owner can clear it.

## What this does NOT say

- It does not change the upstream transport's contract, add a peer
  protocol, or reimplement `send_pi_message`.
- It does not promise delivery. A `confirmed` row means the receiver's
  host accepted the message, which is the strongest acknowledgement the
  upstream transport offers; it is not a receipt from a human.
- It does not make `/cross-session-resume` automatable. The latch stays
  upstream's; this ADR only stops the sender from throwing the message
  away.
- It does not add an inbound hold queue to this extension. The upstream
  transport owns inbound admission.
- It does not touch `peer_goal`, goal binding, or approval semantics.

## Rationale

The failure is a durability gap, not a transport bug: the transport
correctly reports that the receiver is latched, and the caller
correctly cannot fix it from the outside. What was missing is a place to
put a message that the receiver is not ready for. The extension already
owns exactly that pattern for background-task notifications — a
file-backed pending store and a settled outbox under the same tmp root —
so the peer outbox reuses a shape the codebase already keeps honest, and
the transport seam keeps it testable without a live Pi session.

Blocking (the upstream `busy` code) is treated the same way as latching:
both mean "not now", and both are solved by a durable row rather than by a
better argument to the caller.

The decision not to own inbound policy follows ADR-0006: the inbound
admission rule has one owner (the upstream transport), and a second
listener in this extension would be a second, divergent copy of the same
fact.

## Consequences

- A message to a latched or busy peer survives the refusal and is
  delivered later, instead of being lost.
- `peer/` grows two SDK-free modules plus a test file. The SDK-touch list
  in `CODING_STANDARDS.md` does not change: `peer/` imports no SDK.
- The outbox is a queue with backoff, so a long-latched peer produces
  periodic retries (capped at one attempt per 5 minutes per row).
- Rows are pruned only when they leave `pending` and age past 7 days;
  pending rows are never pruned, because an unplayed message is still
  the sender's obligation.
- Because the file is shared, two sessions can hold rows for the same
  peer. The claim lease (60s) keeps a row to one sender at a time; a
  session that dies mid-send releases the claim, and the row stays
  pending but not auto-retryable until an operator retries it.
- Uncertain receipts (`timeout`, `cancelled`, …) are never retried
  automatically, matching the upstream instruction to query status
  instead; an explicit `retry` re-arms them.

## Evidence

- Upstream latch and refusal:
  `[REDACTED-HOME]/.pi/agent/npm/node_modules/pi-cross-session/extensions/cross-session.ts`
  (`stopped` refusal with the "Observed cancellation" text; `busy`,
  `queue_full`, `rate_limited` refusals; `DeliveryError` code map).
- Four-day measurement over
  `[REDACTED-HOME]/.pi/agent/sessions/--home-[REDACTED-USER]-.pi-agent--/`
  (65 sessions, 19 sends, 8 refusals, all with the same text).
- Replay fixtures in `peer/peer-outbox.test.ts` cover the eight observed
  upstream outcome shapes.
- Registry constraint: Pi registers tools by name in a `Map.set`
  (`dist/core/agent-session.js`), so shadowing `send_pi_message` would
  replace the upstream package's implementation.

## Related

- ADR-0001 (no broad Pi SDK abstraction) — why the outbox is SDK-free.
- ADR-0006 (one owner per protocol fact) — inbound policy stays upstream.

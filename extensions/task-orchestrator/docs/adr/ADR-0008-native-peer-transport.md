# ADR-0008: The peer wire protocol is owned natively by this extension

Status: accepted (2026-11-26)
Scope: `task-orchestrator` extension — the peer transport, registration,
admission, and inbound delivery that ADR-0007 delegated upstream

Supersedes the transport and inbound-policy clauses of ADR-0007. The
outbox decision of ADR-0007 stands unchanged: `peer/peer-outbox.ts`
still owns the durable row, its classification still reads the same
outcome shapes, and `peer` is still the only peer surface.

## Context

ADR-0007 kept the upstream `npm:pi-cross-session` package as the only
transport because the extension had no socket code of its own and the
upstream refusal semantics were already correct. That package has since
been removed from `settings.json`: it is gone from every session, so
`send_pi_message`, `list_pi`, and `peer_goal` no longer exist anywhere.
The outbox's transport (`ctx.executeTool("send_pi_message", ...)`)
became a call to a tool that does not exist, which the classifier would
have reported as an uncertain receipt and then dropped.

The measured usage that justified porting only the messaging core
(2026-11-26, `cache/audit/tool-calls-raw.json`, 1135 sessions /
182,657 calls): `send_pi_message` 123, `list_pi` 95, `peer_goal` 5,
`bg_peer_message` 6. Goal binding, the mesh bridge, RPC, and the guard
flag are not ported; they can return as a follow-up if usage appears.

## Decision

**`peer/` owns the whole peer protocol natively, in SDK-free modules,
and connectivity is automatic: a session registers on `session_start`
and accepts inbound by default, with no flag or command required to
enable it.**

1. `peer/protocol.ts` is the wire contract, ported verbatim from
   `pi-cross-session@2.4.0` (MIT): frame shapes (`hello`, `message`,
   `response`), the registration record, the capability string
   (`cancel-safe-queue-v1`), every size and rate limit, `DeliveryError`
   codes and retryable set, and the validators.
   Two sessions running different versions of this extension still
   interoperate because the wire format did not change.
2. `peer/registry.ts` owns discovery: `~/.pi/agent/peers/<instanceId>.json`
   registrations (mode 0600, uid-checked, symlink-refused) plus the
   per-user runtime dir `/tmp/pi-peers-<uid>-<hash>` holding one unix
   socket per incarnation. `peer/link.ts` owns the socket: `vetSocket`
   re-checks the path, socket type, mode, and uid before connecting;
   `handleConnection` enforces one hello+message pair per connection,
   token equality, admission, and the receipt status set.
3. `peer/inbox.ts` owns admission: message-id and text-hash dedup inside
   a 30s window, a per-sender token bucket (30 burst, 0.5/s refill,
   256 senders), and the status ledger that evicts old non-queued rows.
   `peer/service.ts` owns the session incarnation: publish on start and
   every 30s heartbeat, phase tracking (`idle`/`busy`), the latched
   refusal after an observed cancellation, the pending inbound queue
   with its 30s TTL, and `send()` with target resolution, the 256-send
   budget, and receipt validation.
4. Connectivity is automatic. `session_start` builds the service and
   awaits `start()`; `agent_start`/`agent_settled` move the phase;
   `session_shutdown` stops the incarnation before the reload
   early-return so a reload never leaks a socket. `inbound` defaults to
   `accept`. There are no `/cross-session-*` commands and no inbound
   flag: recovery is the `peer action="resume"` tool action, which
   clears the latched refusal an operator must clear after an observed
   cancellation — it is a recovery action, not an enable switch.
5. The outbox transport is `peer/peer-transport.ts`
   `createNativePeerTransport`, an adapter from `PeerService.send` to
   the outbox's `PeerTransport`. A `DeliveryError` maps to
   `{status: code, error, retryable}`; `dropped_cancelled` maps to the
   same latched-refusal text the outbox already recognises, so a peer
   that is latched still keeps its rows instead of losing them. Any
   other throw maps to `transport_error` (retryable), never to a drop.
   `reachesTools` is gone: nothing calls another tool.
6. Inbound delivery posts `pi.sendMessage` with
   `customType: "peer-message"`, `deliverAs: "steer"`, and the same
   authority preamble upstream used, so a peer message still cannot
   grant permissions or approve actions.

## What this does NOT say

- It does not port `peer_goal`, the mesh continuation bridge, RPC, or
  the `cross-session-guard`/`inbound`/`rpc` flags. The goal binding the
  port once carried (`goalId` on frames, the `goal-scoped-peer-v1`
  capability, the bridge prefix guard) was removed: nothing ever set a
  goal id, so it was dead weight rather than a half-built feature.
  Measured usage does not justify them yet; adding them later is a new
  ADR, not an amendment here.
- It does not promise delivery. `confirmed` still means the receiver's
  host accepted the frame, the strongest acknowledgement the wire
  protocol offers.
- It does not make the latched refusal automatable. `peer
  action="resume"` remains a deliberate operator action; an observed
  cancellation still latches inbound until then.
- It does not change the outbox row format; queued rows from before the
  port still replay through the native transport.

## Rationale

The upstream package was a single point of failure the moment it was
uninstalled, and its remaining surface (goal binding, mesh, RPC, guard)
was unused. Owning the protocol removes a dependency whose only job was
to move bytes, and the ported limits are the ones already proven in
production upstream, so the risk is in the wiring, not the wire format.
Auto-connect follows the same rule as the rest of the extension:
sessions should be able to reach each other without an operator
remembering a flag, and the latch stays the only thing a human clears.

## Consequences

- The peer surface is one tool, `peer`, with seven actions:
  `send`, `peers`, `outbox`, `inbox`, `retry`, `cancel`, `resume`.
  `inbox` is the receiver-side read (latch state, pending queue,
  recent inbound statuses, admission stats) and `cancel` withdraws a
  queued outbox row; both are new in this revision.
- `peer/` grows four more SDK-free modules (`protocol`, `registry`,
  `link`, `service`) plus a native-transport adapter; `peer-native.test.ts`
  covers the wire round-trip between two real service instances on one
  agent dir. The SDK-touch list in `CODING_STANDARDS.md` does not change.
- Every session now listens on a unix socket under `/tmp/pi-peers-*`;
  `stop()` removes the socket and registration, and `session_shutdown`
  covers reload.
- A peer running an old build without this port cannot be reached (its
  registration is gone with the package), which is expected: the
  package is already uninstalled.
- Two Pi sessions sharing one `~/.pi/agent` still share one peers dir
  and one outbox file; the claim lease and the 60s liveness probe keep
  them honest.

## Evidence

- Upstream source ported from the published tarball
  `pi-cross-session-2.4.0.tgz` (`extensions/cross-session.ts`,
  `lib/contract.ts`, `lib/ipc-path.ts`), MIT licensed.
- Usage counts above from `cache/audit/tool-calls-raw.json`.
- `peer/peer-native.test.ts`: two `createPeerService` instances exchange
  a real message over a unix socket; duplicate `messageId` refused;
  `setInbound("refuse")` drops inbound; unknown target rejects;
  `inbox()` reports latch state and recent inbound statuses.
- `peer/peer-outbox.test.ts`: `cancel` withdraws a queued row and leaves
  confirmed rows untouched.
- `bun test task-orchestrator/`: 1253 pass; `lib/sdk-gate.ts` and
  `watch-sdk` pass.

## Related

- ADR-0001 (no broad Pi SDK abstraction) — `peer/` stays SDK-free.
- ADR-0006 (one owner per protocol fact) — the peer protocol now has
  exactly one owner, this extension; the inbound admission rule moved
  with it.
- ADR-0007 — outbox durability decision, still in force.

# ADR-0009: Peers push an idle notification on turn end

Status: accepted (2026-11-27)
Scope: `task-orchestrator` extension — the peer transport, registration,
and the `/tasks` overlay's Messages pane

Extends ADR-0008's native wire protocol with a one-shot `notify` frame
and bumps `WIRE_VERSION` to 2.

## Context

A peer that wants to hand work to another session must poll
`peer action="peers"` to learn when the target goes idle. The registry
already carries `status` and a 30 s heartbeat republishes it, but that
is a pull model: the waiting peer pays a tool call and up to a
heartbeat of latency for a fact the sender already knows at the moment
it happens (`setPhase("idle")`).

ADR-0008's connection lifecycle is hello -> one message -> one
response -> close. A notification that arrives *after* the connection
would have to hold a socket open per watcher, which is a much larger
change than the feature needs. Measured usage (ADR-0008) shows peers
are few and turn boundaries are the only moment that matters, so a
broadcast on transition is cheap.

## Decision

**On a transition to `idle`, the service sends a one-shot `notify`
frame to every peer in the registry. The receiver records the latest
notification per sender and surfaces it in `peer action="peers"`.**

1. `peer/protocol.ts` adds `NotifyFrame`
   `{ v: 2, type: "notify", requestId, kind: "idle" | "busy", at }`,
   bumps `WIRE_VERSION` to `2`, and adds `SUPPORTED_VERSIONS = [1, 2]`.
   `isHello`/`isMessage`/`isResponse` accept any `SUPPORTED_VERSIONS`
   member, so a v1 peer keeps working for one release; `isNotify`
   requires `v === 2`. Removing v1 acceptance is a follow-up ADR.
2. `peer/link.ts` handles `notify` like `message`: it is a one-shot
   frame on its own connection, answered with a `response` frame
   (`ok`) and then closed. No connection is held open.
3. `peer/service.ts` `setPhase("idle")` broadcasts `kind: "idle"` to
   every registry peer, deduplicated to at most one send per peer per
   60 s. Sends are best-effort: a `DeliveryError` is swallowed because
   the registry heartbeat remains the fallback signal.
4. The receiver's `onNotify` records `{ kind, at }` per sender
   instanceId in memory (bounded, last 100 peers) and `inbox()` /
   `peer action="peers"` expose it as `lastNotify`, so a waiting peer
   sees the transition without polling.

## What this does NOT say

- No targeted subscriptions ("tell me when *you* go idle"): the frame
  is a broadcast. If a future need for directed watches appears, that
  is a new ADR with a held connection or a registry flag.
- No `busy` notifications are sent today; `kind` carries both values
  so the frame shape does not change when a sender wants them.
- No persistence: `lastNotify` is in-memory and per-process. A restart
  loses it, which is acceptable because the registry heartbeat
  republishes `status` within 30 s anyway.
- No guarantee of delivery: fire-and-forget with an ack. A missed
  notify degrades to the pre-existing polling behaviour.

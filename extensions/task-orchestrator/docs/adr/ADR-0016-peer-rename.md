# ADR-0016: A rename reaches the peers

Status: accepted (2026-12-01)
Scope: `task-orchestrator` extension — the peer registration
(`peer/registry.ts`, `peer/service.ts`), the requested-name seam
(`peer/requested-name.ts`), the rename wiring (`peer/peer-rename.ts`),
and the session lifecycle wiring in `index.ts`

## Context

**The name goes stale.** The peer registration is written once at
`session_start` with the name the session had then. A session that the
user renames afterwards — `/name`, or `pi.setSessionName()` — keeps
publishing the old name until it restarts. Every peer reading the
registry sees a name that no longer matches the session's title bar.

## Decision

**A rename republishes the registration.** The registry keeps the
requested name and whether the user chose it, separately from the
published name. `session_info_changed` calls `PeerService.rename(name,
explicit)`, which re-derives the published name and rewrites the
registration. An explicit name is never rewritten by the derivation; a
derived name is re-derived against the live peers, so the discriminator
still separates it from a peer holding the same base.

The requested name moves into its own module, `peer/requested-name.ts`:
it owns the requested name and the rule that decides what is published.
The registry keeps the derivation and the collision check it already
had; the module keeps the choice between the chosen name and the
derived one.

A cleared name is not a rename: the session falls back to its derived
name, which the registry owns, so the event is ignored.

## Consequences

- A renamed session is found by its new name immediately, not after a
  restart. A peer already addressing the old name gets the usual
  "not found" refusal, and the new name resolves.
- The published name is derived, so the registration may carry a
  discriminator the user never typed. That was already true before the
  rename: the registry owned the derivation and the rename only moves
  when it is re-derived.
- The wire version, the registration protocol and the capability string
  are unchanged. A peer that does not know about the rename still reads
  a valid registration, because the name is an ordinary field.

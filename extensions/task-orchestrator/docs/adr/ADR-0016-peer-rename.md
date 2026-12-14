# ADR-0016: A rename reaches the peers

Status: accepted (2026-12-01)
Scope: `task-orchestrator` extension — the peer registration
(`peer/registry.ts`, `peer/service.ts`), the requested-name seam
(`peer/requested-name.ts`), the rename wiring (`peer/peer-rename.ts`),
and the session lifecycle wiring in `index.ts`

## Context

**The name goes stale.** The peer registration is written at
`session_start` with the name the session had then, and rewritten on
every heartbeat and state change — but always under that same name. A
session that the user renames afterwards — `/name`, or
`pi.setSessionName()` — keeps publishing the old name until it
restarts. Every peer reading the registry sees a name that no longer
matches the session's title bar.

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

**The session manager is the authority, not the event payload.** The
`session_info_changed` event carries the SDK's current name, but the
payload is not what decides: the handler reads
`ctx.sessionManager.getSessionName()`, which answers `undefined` when the
name was cleared and the current name otherwise. An event that carries no
name at all is an unrelated session-info change, not a clear - trusting
the payload would drop the name the user chose.

**A name read from the SDK is a chosen name.** Only the user puts a name
into the session: `/name`, `pi.setSessionName()`, `--name`. The derived
base never reaches the SDK, so a name read from the session manager is
explicit, and the rename republishes it as one. The derived name stays
derived - the clear below resets the explicit flag, so two sessions in
one uuidv7 bucket keep different names.

**A cleared name republishes the fallback name.** A session with no
chosen name publishes its derived name, which the registry owns. The
clear resets both the requested name and the explicit flag, so the
session stops publishing a name the user took away instead of latching
it forever. The fallback base is the session-id prefix the name was
derived from, and it reaches the registry alongside the starting name.

**The SDK seam stays in `index.ts`.** The lifecycle wiring is split: the
Pi subscription and the session context live in `index.ts`, and
`peer/peer-lifecycle.ts` stays SDK-free, because a type-only import
counts as a touch (CODING_STANDARDS.md). The handler reads the session
name through a structural type, so it needs no SDK type.

**A rename republishes the run identity.** The parent's control inbox
holds this run's peer identity under the name the parent addresses the
child by. A rename has to republish it, or the parent keeps the old
name and the named address no longer resolves.

## Consequences

- A renamed session is found by its new name immediately, not after a
  restart. A peer already addressing the old name gets the usual
  "not found" refusal, and the new name resolves.
- A derived published name may carry a discriminator the user never
  typed. That was already true before the rename: the registry owned
  the derivation and the rename only moves when it is re-derived.
  Explicit published names are not altered by collision derivation;
  they are still sanitized on the way out, so a name with control
  characters reaches the registration cleaned.
- The registration is not written once. Heartbeats and state changes
  rewrite it; only the *name* is initialized at `session_start`, and it
  is re-derived on every write.
- The wire version, the registration protocol and the capability string
  are unchanged. A peer that does not know about the rename still reads
  a valid registration, because the name is an ordinary field.

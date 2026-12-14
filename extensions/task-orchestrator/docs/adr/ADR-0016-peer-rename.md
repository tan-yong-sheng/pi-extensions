# ADR-0016: A rename reaches the peers

Status: accepted (2026-12-01)
Scope: `task-orchestrator` extension - the peer registration
(`peer/registry.ts`, `peer/service.ts`), `peer/requested-name.ts`,
`peer/publication.ts`, `peer/peer-rename.ts`

## Context

**The name goes stale.** The peer registration is written at
`session_start` and rewritten on every heartbeat and state change - but
always under the same name. A session the user renames afterwards keeps
publishing the old name until it restarts, so every peer reads a name
that no longer matches the session's title bar.

## Decision

**A rename republishes the registration.** The registry keeps the
requested name and whether the user chose it, apart from the published
name. `PeerService.rename(name, explicit)` re-derives the published name
and rewrites the registration; `PeerService.clearName()` drops back to
the fallback base. An explicit name is never rewritten by the
derivation; a derived name is re-derived against the live peers, so the
discriminator still separates it from a peer holding the same base. The
requested name lives in its own module, `peer/requested-name.ts`, and
what the session publishes lives in `peer/publication.ts`, so the
service only has to write a patch. The stored name is cleaned before it
is kept, at both entry points, so the collision check compares like with
like: an uncleaned candidate would never match a live peer, and two peers
could publish the same name.

**A cleared name is a cleared name.** `undefined`, `null` and a name
that cleans to nothing all mean the session carries no name: it was
never named, or the user cleared it. The cleaned name of such a name is
the shared "unnamed-session" literal, and pinning that as an explicit
name would publish the same address to every such session and never let
the derived name come back, so it clears the name like an empty one.

**A derived base is never pinned as explicit.** A name read from the
session manager is a chosen name - only the user puts a name into the
session - but the fallback base stays derived, so the clear above resets
the explicit flag and the derived discriminator comes back. The
fallback base is the name the session started under when that name was
derived, cleaned: an ID-less session returns to "pi" rather than to a
base derived from its synthetic id, so the base is passed in by the
caller that knows the real session id. The base is also cleaned before
the collision check, because the published name is the cleaned one, and
a base at the name limit gives up the room its discriminator needs so
the cleaning cannot truncate the discriminator away.

## Consequences

- A renamed session is found by its new name immediately; a peer still
  addressing the old name gets the usual "not found" refusal.
- A derived name may carry a discriminator the user never typed, as
  before: the rename only moves when the derivation re-runs. Explicit
  names are not rewritten by the derivation.
- The registry holds one requested name and one explicit flag. Both are
  cleared when the name is cleared, so a removed name never returns.

# ADR-0016: A rename reaches the peers

Status: accepted (2026-12-01)
Scope: `task-orchestrator` extension - the peer registration
(`peer/registry.ts`, `peer/service.ts`), `peer/requested-name.ts`,
`peer/publication.ts`, `peer/peer-rename.ts`, `peer/peer-lifecycle.ts`,
and the session lifecycle wiring in `index.ts`

## Context

**The name goes stale.** The peer registration is written at
`session_start` and rewritten on every heartbeat and state change - but
always under the same name. A session the user renames afterwards keeps
publishing the old name until it restarts, so every peer reads a name
that no longer matches the session's title bar.

## Decision

**A rename republishes the registration.** The registry keeps the
requested name and whether the user chose it, apart from the published
name. `session_info_changed` calls `PeerService.rename(name,
explicit)`, which re-derives the published name and rewrites the
registration; `PeerService.clearName()` drops back to the fallback base.
An explicit name is never rewritten by the derivation; a derived name is
re-derived against the live peers, so the discriminator still separates
it from a peer holding the same base. The requested name lives in its
own module, `peer/requested-name.ts`, and what the session publishes
lives in `peer/publication.ts`, so the service only has to write a
patch. The stored name is cleaned before it is kept, at both entry
points, so the collision check compares like with like: an uncleaned
candidate would never match a live peer, and two peers could publish the
same name.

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

**The session manager is the authority, not the event payload.** The
handler reads `ctx.sessionManager.getSessionName()`: the current name, or
`undefined` when it was cleared. An event with no name is an unrelated
session-info change, not a clear - trusting the payload would drop the
name the user chose. A cleared name returns to the fallback base and
resets the explicit flag, so the removed name never returns.

An absent session manager is not a cleared name: there is no authority
to read, so nothing is republished. An event for another session is
ignored too - during `/new` the new peer service is assigned before the
old one stops, so an event for the old session must not rename the new
one. The registry's own session id is the authority for that check, not
the registration: the registration is null until the service starts, and
the replacement service is assigned before it starts.

**The SDK seam stays in `index.ts`.** The Pi subscription and the session
context live there; `peer/peer-lifecycle.ts` stays SDK-free, because a
type-only import counts as a touch (CODING_STANDARDS.md).

**A name read from the SDK is a chosen name.** Only the user puts a name
into the session: `/name`, `pi.setSessionName()`, `--name`. The derived
base never reaches the SDK, so a name read from the session manager is
explicit, and the rename republishes it as one. The derived name stays
derived - the clear below resets the explicit flag, so two sessions in
one uuidv7 bucket are normally disambiguated by the derived
discriminator, subject to concurrent-write races.

**An unchanged name rewrites nothing.** The rename path rewrites the
registration file, so it runs only when the name changed, and the handler
reports whether it did. It remembers the last published name, seeded at
`session_start`; a replaced peer service starts a new cache, so the new
session's first rename is a rename.

**A rename republishes the run identity.** The parent's control inbox
holds this run's peer identity under the name the parent addresses the
child by. A rename has to republish it, or the parent keeps the old
name and the named address no longer resolves. It also republishes the
collision guard's qualification of the other peers, which reads this
session's own name in place.

**Only a changed identity republishes.** The identity is the name AND
the instance id: the peer service can be recreated and come back with a
new instance id under the same name. The publication is therefore
skipped when nothing changed, and the cache holds the whole identity,
not the name alone.

**A publication that failed is retried.** The identity is published
again on every status, so a rename that lost its write is republished
on the next heartbeat rather than being lost for the life of the
session. The failure is reported once per reason: a permanent fault
would otherwise put the same warning in front of the user on every
heartbeat.

**The registration is private to the user who wrote it.** A
registration names a live session and carries the token that session
accepts, so a directory that others can read is a directory that others
can forge. On POSIX the mode bits say so: the directory is 0700 and the
registration is 0600, and a registration that any group or other
permission bit makes readable is not read. Windows has no mode bits -
Node reports 0o666 for every regular file there - so the ACL does the
work: the registration directory is granted to the running user and the
accounts Windows needs (SYSTEM, Administrators), and a registration in a
directory that grants access to anybody else is not read. The accounts
are compared by SID, because `icacls` prints account names in the
display language of the machine, and a name in another language would
not be recognized as the same account. An account that cannot be
resolved is not the user, so the rule fails closed. The owner is checked
against the same allowlist: Windows gives the owner implicit WRITE_DAC,
so an owner that is not this user, SYSTEM or Administrators can rewrite
the DACL and read or forge registrations whatever the ACEs grant. An
unknown owner fails closed. The directory's owner is set to the running
user, because CREATOR OWNER is not an account: it stands for the owner,
so the grant is this user's only when the owner is.

**The published identity comes from the registration on disk.** A
registration write can fail - the directory is gone, the disk is full -
and the peers then keep the old registration while the session intends
a new one. An address published from the intended registration names a
peer nobody can resolve, so the identity is published from the
registration the peers can read back. The service keeps that copy, and
reports when the readable identity changes, so the identity is
republished then. The readable copy is the truth even when its name
differs from the intended one: a write that reached only the legacy
location, or a newer copy that disappeared while the older one stayed,
leaves the peers resolving the older name, and the published address
has to follow them. A write that reached the primary location alone
resolves as the new name, because that is the location the peers read
first. When nothing reads back at all, nothing is published: the
address is held back rather than naming a registration that is not
there, and the published identity is forgotten, so the next readable
registration is published again rather than taken for a no-op. The
session itself is unaffected: a failed write never takes it down.

## Consequences

- A renamed session is found by its new name immediately; a peer still
  addressing the old name gets the usual "not found" refusal.
- A derived name may carry a discriminator the user never typed, as
  before: the rename only moves when the derivation re-runs. Explicit
  names are not altered and every name is sanitized on the way out.
- The registry holds one requested name and one explicit flag. Both are
  cleared when the name is cleared, so a removed name never returns.
- Heartbeats and state changes still rewrite the registration, under the
  name it already carries. The wire version, the registration protocol
  and the capability string are unchanged.

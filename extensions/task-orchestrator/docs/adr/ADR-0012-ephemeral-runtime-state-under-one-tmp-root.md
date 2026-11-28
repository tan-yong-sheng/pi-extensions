# ADR-0012: Ephemeral runtime state lives under one tmp root

Status: accepted (2026-11-29)
Scope: `task-orchestrator` extension — the peer registry
(`peer/registry.ts`), the peer service wiring (`peer/service.ts`), and the
shared tmp root helper (`model/task-state.ts`)

## Context

The extension owned its runtime state in two places with two different
lifetimes.

`/tmp/pi-bg-tasks/` already held everything that dies with the machine:
pending message blobs, the settled outbox, group locks, prompt
directories, the peer outbox, the worktree registry. That is what
`bgTasksTmpDir()` (`model/task-state.ts:39`) is for, and its name says
it out loud.

Peer registrations did not. Each live session wrote
`<agentDir>/peers/<instanceId>.json` — under `~/.pi/agent`, the durable
Pi home — even though a registration describes a *running process*: it
is meaningless once the process is gone, and `/tmp` is cleaned at every
boot on this machine (`/usr/lib/tmpfiles.d/tmp.conf:11` marks `/tmp`
`D`, i.e. created and removed on boot). The socket directory
(`/tmp/pi-peers-<uid>-<ns>`) already lived in `/tmp`, so one peer had
its two halves in different roots: a registration in the durable home
and a socket in the temporary one.

That split has a second cost. The maintenance rule "where does a new
state file go?" had no single answer, so every new feature re-decided
it, and each decision is a chance to put a file in the wrong root — a
pending message queue that vanishes on reboot, or a session record
that clutters the user's home.

The user raised the consolidation explicitly: keep one root for
everything ephemeral, so the rule is one line and the layout is
inspectable in one place.

Two properties of the existing layout must survive the move:

**Identity is the agent dir, not the path.** The registry namespace is
`sha256(agentDir)` truncated to 12 hex chars (`peer/registry.ts:42`),
and the header comment is explicit: *"Identity is the agent dir, so
every session under one Pi home shares one namespace and never sees
peers from another home."* Two Pi homes on one machine must not see
each other's peers. Flattening `/tmp/pi-bg-tasks/peers/<instanceId>.json`
would merge those namespaces, and the failure mode is not an error —
it is a peer list showing strangers.

**Rolling upgrades mix two builds.** Nothing stops an old build and a
new build from running at the same time on one machine, and a move
that is only read-compatible in one direction makes them invisible to
each other. Both builds must write a location the other reads.

## Decision

**One tmp root for ephemeral state; `agentDir` keeps the durable
state.** Anything whose meaning ends when the owning process or the
machine ends lives under `bgTasksTmpDir()`. Anything that must outlive
a reboot stays in `agentDir`. `agentDir` is the *identity namespace*;
the tmp root is the *lifetime*.

The rule, stated once, answers "where does this new file go?" for
every future feature: a pending blob, a work item, a peer
registration, a group lock. If it is needed after a reboot, it is not
ephemeral and does not belong under the tmp root.

**Paths under the tmp root carry the namespace.** A path built from
the tmp root includes `sha256(agentDir)[:12]`, so the move preserves
the isolation the flat layout would have broken:

```
/tmp/pi-bg-tasks/peers/<ns>/<instanceId>.json      (this release)
/tmp/pi-bg-tasks/peers/<ns>/sockets/<id>.sock      (release after next)
/tmp/pi-bg-tasks/task-registry/<ns>/<workId>.json
```

`/tmp/pi-peers-<uid>-<ns>` is retired into that tree in the release
that drops the legacy fallback: the socket directory becomes
`peers/<ns>/sockets/`, so one peer again has both halves in one
place. **That move waits for the release that drops the legacy
fallback.** The socket path is not a private detail: a registration
advertises its socket, and *both* sides check it by equality
(`validPeer` requires `socketPath === socketPathFor(...)`, and
`vetSocketPath` refuses anything else). Move the socket directory and
an old build rejects the new build's registration, and vice versa —
the exact "zero peers visible" failure this ADR exists to prevent. The
socket directory is already under `/tmp`, so its lifetime is already
correct; only its location is still to be consolidated.

**Dual-read, dual-write for one release.** Reads look in the new
location and then in `<agentDir>/peers`; writes go to both; pruning
covers both; `removePeer` covers both. The legacy copy carries the same
socket path (the socket location did not move), so an older build
validates it with the same rule it uses today
(`validPeer` requires `socketPath === socketPathFor(instanceId)`).

The fallback is removed in the release after next, and that release
carries a test asserting the legacy read path is gone. One release of
two-location reads is cheap; skipping it opens a silent-failure
window on every upgrade, where both builds are healthy and neither can
see the other.

## Consequences

- `peer/registry.ts` gains `legacyBaseDir` and
  `legacyRegistrationPathFor`, and `readPeer` / `registeredPeers` /
  `writeRegistration` / `removePeer` span both locations.
- Peer registrations are written under both the shared tmp root and
  `<agentDir>/peers` while the legacy fallback remains. The legacy copy
  keeps this session visible to older builds; it stops being written
  when the fallback is removed. Until then, `<agentDir>/peers` is not
  stale state and must not be cleaned up by hand.
- `/tmp` is cleared at every boot on this machine, so peer
  registrations disappear across reboots. That is correct — a
  registration is a running process, and no process survives the boot.
  Work items that must survive a reboot keep their `boot_id` stamp and
  their own durability rules; peer registrations need no such stamp,
  because peer liveness already covers that case.

## Caveats

**`bgTasksTmpDir()` fails closed on a foreign-owned directory**
(`model/task-state.ts:66-68`): the directory is created by whoever
runs Pi first on the machine, and a second OS user gets a hard error
rather than a shared directory. Today that only breaks background
tasks; after this move it also breaks peers. This is correct for a
single-user machine, and it is now stated rather than discovered. A
per-uid root (`pi-bg-tasks-<uid>`) is the fix for multi-user machines
and is a separate migration, not part of this one.

**The tmp root is not a durable store.** Anything placed there is
assumed expendable. Work items that must outlive a reboot do not
belong under it without an explicit durability rule.

## Alternatives considered

- *Move everything, including sessions, under one root.* Rejected:
  sessions, agents, skills and config must survive a reboot, and
  moving them is not a relocation decision but a redesign of Pi's home.
- *A flat `/tmp/pi-bg-tasks/peers/` with no namespace subdirectory.*
  Rejected: it merges Pi homes, and the failure is a peer list showing
  strangers rather than an error.
- *Symlink `<agentDir>/peers` at the new location.* Rejected: the
  registry refuses symlinked directories (`ensurePrivateDir`), and a
  symlink would hide the dual-read behaviour that the rolling upgrade
  needs.
- *Move the socket directory only, leave registrations in `agentDir`.*
  Rejected: it keeps the two-halves-in-two-roots problem that prompted
  the change.

# ADR-0011: Idle notify carries a one-line status, and target ambiguity names branch and cwd

Status: accepted (2026-11-28)
Scope: `task-orchestrator` extension — the peer transport
(`peer/protocol.ts`, `peer/service.ts`, `peer/notify-status.ts`,
`peer/assistant-status.ts`, `peer/git-context.ts`,
`peer/target-resolver.ts`) and the session
lifecycle wiring in `index.ts`

## Context

ADR-0009 added a one-shot presence push: when a session's phase
transitions to `idle`, it tells its live peers so their presence view
updates without waiting for a message round-trip. The frame carries
only `kind` and `at`. A watching session can see *that* a peer went
idle, but not *what it did* — the one fact that actually matters when
deciding whether to message it.

The same session has a second, quieter gap. When two sessions share a
name, `resolveTarget` refuses with `Ambiguous session; use name [ref]`
and lists `name [ref]` pairs. The ref disambiguates, but the reader has
to open each candidate to learn which is which; the two are usually
told apart by directory or branch, and that is exactly what the error
withholds.

Both gaps are information, not authority: they describe the sender, they
do not ask the receiver to do anything.

## Decision

**A one-line status rides the idle notify.** `NotifyFrame` gains an
optional `status?: string`. `index.ts` tracks the first line of the
assistant's last text via `message_end` (`peer/assistant-status.ts`),
clears it on `agent_start`, and passes it to
`peerService.setPhase("idle", status)` at `agent_settled`. The frame
stays v2: the field is optional, so a peer that predates it keeps
validating the frame and simply ignores it.

The status is bounded at 200 code points (`NOTIFY_STATUS_MAX_CHARS`) and
validated in `isNotify`, so a hostile or buggy sender cannot push an
unbounded string into a peer's listing. `notify-status.ts` owns the
normalization, the frame construction and the rendering; `service.ts`
only stores and forwards.

**Ambiguity names branch and cwd.** `resolveTarget`'s ambiguous branch
delegates to `ambiguousSessionReason` in `peer/target-resolver.ts`, the
one formatter both the route resolver and the delivery service share. It
renders each candidate as `name [ref] branch@head cwd=...`. The branch
comes from the host's `gitContext` seam (`peer/git-context.ts`), a
cached synchronous `git rev-parse` probe with a 30s TTL. When the
delivery service matches a target it asks for the branch only once the
target is already ambiguous, so target matching spawns no git process
per registered peer. Other callers of `gitContext` — the peer listing,
inbound sender metadata and successful-send metadata — still use it.
When the cwd is not a repository the branch is simply absent and the
cwd still distinguishes the candidates.

## Consequences

- A peer's `lastNotify=idle@<iso>` row now reads
  `lastNotify=idle@<iso> "Shipped the idle status line"`, and the
  `peer action="inbox"` `notifies` rows carry the same `status`.
- `PeerService.setPhase` takes an optional second argument. Every
  existing caller passes one argument and is unaffected.
- `gitContext` is wired for the first time (`index.ts` passes
  `peerGitContext`). The peer listing's `git` field, which was declared
  but never populated, now appears on rows too.
- The git probe is synchronous and cached per cwd for 30s. An uncached
  probe spawns three `git rev-parse` calls (`--show-toplevel`, `HEAD`,
  `--abbrev-ref HEAD`, and the last two are skipped once the cwd proves
  not to be a repository). So a listing of N peers costs at most 3(N)
  calls per 30s, and in practice one set per distinct cwd, since peers
  in one worktree share it. Measured: ~4ms uncached, ~0.006ms cached.
- The child environment is scrubbed with `gitChildEnv()`. A Pi session
  started from a hook or a script inherits `GIT_DIR`, and git honours it
  over cwd — without the scrub every peer would report one repository's
  head and branch. `git-context.test.ts` pins this.
- The binary goes through `resolveExecutable({ names: ["git"], envVar:
  "GIT_BIN" })`, so `GIT_BIN` overrides it like every other tool in this
  extension. No git on the machine means no branch on any row, not an
  error.
- `peer-native.test.ts` is untouched; the new behavior is covered by
  `peer-status.test.ts`, `git-context.test.ts` and the existing
  end-to-end notify test.

## Alternatives considered

- **A separate `status` message type.** Rejected: it would need its own
  admission, dedupe and ordering rules, and it would arrive as a message
  the receiver must read rather than as presence. The notify frame is
  already the presence channel.
- **Deriving the status from the last inbound message.** Rejected: the
  receiver has no access to the sender's transcript, and the sender is
  the only side that knows what its turn did.
- **Wiring `gitContext` only for the ambiguity error.** Rejected as
  arbitrary: the seam exists for directory listings, and leaving it
  unwired kept the `git` field dead. Wiring it once serves both.
- **An async git probe.** Rejected: the registry, the listing and the
  inbox are synchronous by design (ADR-0008), and `git rev-parse` is
  milliseconds against a warm page cache.

# ADR-0013: Detect a peer collision, do not coordinate it

Status: accepted (2026-11-29)
Scope: `task-orchestrator` extension — the collision guard
(`peer/collision.ts`), the write-log path in the peer registry
(`peer/registry.ts`), and the tool hooks in `index.ts`

## Context

Two Pi sessions that share a working directory overwrite each other's
files. The corpus says so plainly: 54 recorded sessions contain a
literal `CONFLICT (content)` from a git merge, 34 of them while another
live session was in the same directory, and 7 inside the three days
after peer messaging shipped.

The mechanism is not exotic. A session reads a file, reasons about it,
and writes it back — minutes or hours later. In between, another
session changed the same file. The first session's write is stale, and
nothing in the toolchain says so.

A June swarm run makes the shape of the fix visible. Twelve agents
worked the same repository. Each one had its own working copy under
`/tmp/pi-agent-swarm-<id>`; the agents that stayed inside their copy
produced no path that another agent also wrote. The few that strayed
into the shared repository were exactly the colliders. Isolation
solves the problem, but isolation is a per-user habit, not something
the harness can enforce — Pi has no sandbox and no permission boundary
between sessions.

So: can the harness *detect* the collision? Peer messaging already
gives every live session the identity of the others (ADR-0008,
ADR-0010), and each session already knows every file it writes. If each
session publishes the paths it wrote, another session about to write
the same path can ask "did you touch this?" and warn before it
overwrites.

The peer tool is barely used yet — 75 of 2804 recorded sessions ever
called it, and most sends were probes. That cuts both ways: the
collision pain is real and mostly happens *without* peer messaging,
which is why the detection must not depend on the agent choosing to
send a message.

## Decision

Detect a collision and warn. Do not coordinate.

Every session publishes the paths it wrote to its own write log,
`<instanceId>.writes.json`, next to its peer registration in the shared
tmp root (ADR-0012). Before a `write` or `edit` tool runs, the guard
reads the other live peers' logs; when one of them wrote the same
normalized path inside the recency window, the agent gets one line:

```
peer-collision: session "alpha" wrote /srv/app.ts 12min ago — re-read before overwriting
```

The warning is delivered as a steer, so it lands in the agent's context
without starting a turn and without blocking the write. The agent
decides what to do.

Four rules make the experiment cheap and safe:

- **Path identity is `resolve(cwd, path)`, not `realpath`.** Two
  sessions that name the same file agree on that. `realpath` costs I/O
  per write and fails on a file that does not exist yet — exactly the
  moment a collision starts.
- **Sensitive paths never reach a log.** A denylist (`.ssh`,
  `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.config/gcloud`,
  `.config/gh/hosts.yml`, `.git-credentials`, `.netrc`, `.npmrc`,
  `.pypirc`, `.pgpass`, `*.env`, `*.pem`, `*.key`, `id_rsa*`,
  `terraform.tfstate`, `*.tfstate`, `*.jks`, `*.ovpn`,
  `*_credentials.json`, `/etc/shadow`, …) is applied at *record* time,
  so a denied path is never written and no peer can learn that it
  existed. It is a sample of credential homes, not a guarantee — the
  log holds only paths that passed it, and the denylist is a module
  constant, no configuration. A denied SEGMENT is a directory name, so
  it follows the filesystem: macOS and Windows resolve paths
  case-insensitively and `.SSH` is the same home as `.ssh` there, while
  on Linux it is a different directory and an ordinary one. A denied
  FILE name and suffix are folded everywhere: `.ENV` is a secret file
  wherever it lives. A denied file NAME matches the file itself, not a
  directory that happens to carry the name: `credentials` as a directory
  is ordinary, and only the file is secret. The file name is the last
  segment under either separator, so `keys\id_rsa` names the same file
  as `keys/id_rsa` does. A credential home that lives inside a shared
  directory (`~/.config/gcloud`, `~/.config/gh/hosts.yml`,
  `~/.docker/config.json`) splits the same way: its directory follows
  the filesystem and its file name folds everywhere. The file inside a
  home ends the path, for the same reason a denied file name does: a
  directory named `hosts.yml` is not the credential, so a path under it
  is not the secret.
- **The guard is all or nothing.** `BG_TASKS_PEER_COLLISION=0` turns it
  off completely — no log, no warning. Half-on would write logs nobody
  reads.
- **Warnings are rate limited.** Three per (path, peer) and ten per
  session. A warning that repeats stops being read.
- **Every matching peer is named.** A write warns once per live peer
  that wrote the same path inside the window — not just the first one
  found — so three sessions on one file produce three warnings.

### The kill rule

This is an experiment, not a feature. It ships with the falsification
already written down:

> If fewer than 30% of the warnings are followed by a read of the same
> path within 60 seconds, delete the feature.

Both counts live in the session's own write log (`stats.warned`,
`stats.reread`), so the metric needs no new endpoint and no new file.
A third counter, `stats.overwritten`, keeps the honest cases apart: a
warning whose warned write completed without a preceding read is an
overwrite, not a response, and only a *successful* read counts as
`reread` — a failed read is not the agent engaging with the warning.
Counters are cumulative across guard rebuilds, because they persist in
the log the moment they change.

## Consequences

- A session that ignores the warning behaves exactly as it does today.
  The remedy is advisory, so its value depends on the agent acting on
  it — that is precisely what the kill rule measures.
- Writes performed through the `bash` tool are invisible to the guard.
  Only the `write` and `edit` tools are observed. This is a known gap,
  not an oversight.
- A symlinked path and its target count as different files. Resolving
  symlinks would make the identity correct and the check expensive.
- The write log holds absolute paths. Every live peer can read them.
  The denylist bounds what that means; it does not make the log private.
- The write log lives and dies with the peer registration: it is
  removed when the peer unregisters and when `pruneDeadPeers` reaps a
  dead one, so a crashed session leaves no path list behind.
- The guard adds one file read per write (cached for five seconds) and
  one small file write per write.

## Alternatives considered

- **A shared work registry with ownership and claims.** Stronger, and
  it solves the "who owns this file" question that a warning does not.
  Rejected for now: the registry is a second coordination surface with
  its own state to keep consistent, and the measurement to justify it
  does not exist yet.
- **Block the write instead of warning.** A blocked write turns a
  warning into a deadlock when the other session has already exited.
- **Realpath-based identity.** Correct, but it costs I/O on every write
  and cannot resolve a file that does not exist yet.
- **Content hashing to detect identical writes.** Hashing the file
  body would let the guard skip a warning when both sessions wrote the
  same content — but it reads the whole file and stores a fingerprint
  of user content in a shared location. Path plus timestamp is enough
  for the experiment.
- **Detect only sessions in the same working directory.** Cheaper (no
  write log at all), but it misses the case that matters most: two
  sessions in different directories writing the same absolute path.

## Caveats

- The experiment needs roughly a week of real use to produce a
  trustworthy denominator. A verdict from a day of use is noise.
- The 30% threshold was chosen before the first measurement. If the
  observed number lands far from it, the honest reading is that the
  threshold was wrong, not that the feature failed.

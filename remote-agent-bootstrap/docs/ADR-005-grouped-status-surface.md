# ADR-005: The status surface is organised by product group

## Status

Accepted — implemented in `status.sh`, `deploy.sh`, `lib/components.tsv`,
`scripts/probe.sh` and `scripts/check-components.sh` (2026-11-13).

Amended 2026-11-15: the `tailscale` group's wide table gains an `ONLINE`
and a `HEALTH` column, and the overview's `tailscale` cell can read
`DEGRADED`. See "Changes of 2026-11-15: tailscale control-plane health"
below.

## Changes of 2026-11-15: tailscale control-plane health

The tailscale group's state column lied once. On 2026-11-15 a sandbox sat
for hours with a wedged tailscaled: the process answered `tailscale status`
with exit 0 and `BackendState=Running`, while its long-poll to the control
plane had died (`map response long-poll timed out`, `Self.Online=false`,
non-empty `Health[]`) and every Serve HTTPS request timed out. The status
read `OK` because the state was `Running`. A dashboard that says OK during
an outage is worse than one that is down.

So the group reads two more fields from the same `tailscale status --json`
it already fetches, and the columns change:

| Group | Columns |
|---|---|
| `tailscale` | `PRESENT`, `TAILSCALE_IP`, `STATE`, `ONLINE`, `HEALTH` |

`VERSION` gives way to `HEALTH`: the version is a fact about the install,
the health entries are facts about the connection, and the wide table is
what the operator reads during an incident. The version stays in the
per-component probe mode for tooling that wants it.

The overview cell gains a state:

- **`tailscale`** — `OK` when the node is running, `Self.Online` is true
  and `Health[]` is empty; `DEGRADED` when the process is up but the
  control connection is not (`Online=false` or a non-empty `Health[]`);
  `AUTH` when the node needs a login; `MISSING` when Tailscale is not
  installed.

The same fields gate pairing: `scripts/t3-pair.sh` refuses to mint a token
on a node whose control connection is wedged (ADR-015's principle, applied
one step later — do not spend a token on an endpoint that cannot answer).
That gate is ADR-015's to describe; this ADR records only the status
change.

## Context

`status.sh` reported one overview column and one drill-down per *component*.

The registry in `lib/components.tsv` held eleven components:

```
tailscale  magpie  magpie-daemon  provider  agent-routing
t3  pi  extensions  ext-deps  dotfiles-repo  dotfiles
```

Three problems came out of that shape.

**The overview was unreadable.** Eleven columns plus `HOST`, `PROV` and
`SSH` is fourteen columns of mostly one-word cells. The operator had to
squint at it to answer the only question that matters at a glance: is this
host healthy?

**The drill-downs overlapped, and overlapped inconsistently.** The `magpie`
drill-down already showed the provider, the daemon, the agents and the sync
signature — so `status.sh provider` and `status.sh magpie-daemon` showed
strictly less. The `pi` drill-down showed the extension count, and
`status.sh extensions` showed the same number in a different shape. The
operator who learned `status.sh magpie` had learned three drill-downs and
did not know it.

**Some components were not components at all.** `dotfiles-repo` and
`dotfiles` are two halves of one thing: the synced tree, and the `~/.config`
mirror derived from it. Nothing tells the operator that they belong
together, and a `DOTREPO` column next to a `DOTFILES` column invites the
reading that they are independent.

The same instinct was already visible in the deploy path. Every opt-out
flag (`--no-t3`, `--no-magpie-daemon`, `--no-coding-agent`,
`--no-ext-deps`) skipped exactly one registry row, so the set of components
on a target was the registry minus whatever the operator remembered to pass
on the command line. A target could come up with the Magpie daemon missing
and nothing in the deploy output said the target was incomplete.

## Decision

### 1. Five top-level product groups

Every component belongs to exactly one group, and every group has a
drill-down.

| Group | Components |
|---|---|
| `tailscale` | `tailscale` |
| `magpie` | `magpie`, `magpie-daemon`, `provider`, `agent-routing` |
| `t3` | `t3` |
| `pi` | `pi`, `extensions`, `ext-deps` |
| `dotfiles` | `dotfiles-repo`, `dotfiles` |

The groups are the products an operator thinks in. `magpie` is one product
with a CLI, a daemon, a provider and a routing configuration; the operator
does not think of those as four things to check.

### 2. The overview carries one column per group

```
HOST               SSH      tailscale magpie   t3       pi       dotfiles
------------------ -------- --------- --------- -------- -------- --------
instabox           UP       OK        OK       OK       OK       DRIFT
```

Six columns. The overview answers "is this host healthy" and the
drill-downs answer "why not".

`PROV` is gone. Provenance — whether a host is provider-managed or the
operator's own — is a property of the target's identity, not of its
health. It was a column that was almost always `manual`.

### 3. One wide table per group

Each group drill-down is a single table with one row per host, carrying
every fact the group's components own.

| Group | Columns |
|---|---|
| `tailscale` | `PRESENT`, `TAILSCALE_IP`, `STATE`, `ONLINE`, `HEALTH` |
| `magpie` | `PRESENT`, `PROVIDER`, `DAEMON`, `ROUTING`, `VERSION`, `SYNC/MODEL` |
| `t3` | `PRESENT`, `SERVICE`, `MODE`, `VERSION` |
| `pi` | `PRESENT`, `EXTENSIONS`, `DEPENDENCIES`, `MISSING`, `RUNTIME`, `VERSION` |
| `dotfiles` | `REPO`, `SYNC`, `DRIFTED` |

The `pi` group reports extensions as `have/expected` and dependencies as
`have/total`, because a bare count does not say whether the target holds
what was sent. The `dotfiles` group separates the synced tree (`REPO`) from
the mirror derived from it (`SYNC`, `DRIFTED`), which is the distinction the
old `DOTREPO`/`DOTFILES` pair made awkward.

### 4. The narrow names are removed, not aliased

`status.sh provider`, `status.sh magpie-daemon`, `status.sh agent-routing`,
`status.sh extensions`, `status.sh ext-deps` and `status.sh
dotfiles-repo` are no longer drill-downs.

They are not aliased to their group either. An alias would give the
operator a command whose output is a strict subset of the group's wide
table, and the two would drift the moment a group gained a column. Instead,
passing one of those names fails with the group that now owns it:

```
'provider' is no longer a drill-down; it is part of the 'magpie' group.
Run './status.sh magpie' for the wide table that includes it.
```

The exit code is 2, the same as a usage error, so a script that passed one
of the old names fails loudly instead of silently doing something else.

### 5. Group summary states

A group's overview cell is `OK` only when every fact the group owns is
healthy.

- **`tailscale`** — single component, so its own status: `OK`, `AUTH` when
  the node needs a login, `MISSING` when Tailscale is not installed.
  Amended 2026-11-15: `DEGRADED` when the process is up but the control
  connection is wedged; see the amendment above.
- **`magpie`** — `OK` when the provider tests healthy, the daemon is up and
  agent routing has found the key agents. `FAIL` when the provider or the
  daemon is broken. `PARTIAL` when the group is up but routing is not.
  `MISSING` when Magpie is not installed.
- **`t3`** — single component: `OK` when the CLI is installed.
- **`pi`** — `OK` when the runtime is installed, the extensions tree is
  present and every binary dependency is on the target. `PARTIAL` when the
  runtime is there but the extensions or a dependency is not. `FAIL` when
  the runtime is installed and nothing else is.
- **`dotfiles`** — `OK` when the tree is synced and the `~/.config` mirror
  matches it. `DRIFT` when the mirror does not match. `PARTIAL` when one of
  the two is present without the other. `MISSING` when neither is.

### 6. A deploy is deterministic

The four per-component opt-out flags are removed:

| Flag | Replacement |
|---|---|
| `--no-t3` | none. T3 is always installed. |
| `--no-magpie-daemon` | none. The daemon is always installed. |
| `--no-coding-agent` | none. A coding agent is always installed. |
| `--no-ext-deps` | none. The binary dependencies are always installed. |

`--coding-agent <name>` stays: it selects an agent, it does not opt out of
one. `--library` stays: it is additive, not an opt-out. (Planned; not yet
implemented — `deploy.sh` has no `--library` flag yet.)

The registry's install specs lose their flag suffix, so a spec is now
`script:<name>` or `archive:<path>` and nothing more.

The reason is the same reason the grouping exists. An opt-out makes the
installed set a function of the command line, and the command line is not
recorded anywhere. Two targets deployed from the same registry could hold
different components, and the only trace of the difference was in the shell
history of whoever ran the deploy. A target that cannot take a component
now fails the deploy instead of coming up half-configured.

`--no-ext-deps` deserves a specific note, because its absence is a safety
fact rather than a preference. `dcg` is the destructive-command guard, and
without it the guard **fails open**: every command is allowed on the target
and nothing warns. An opt-out flag for it was a way to lose that warning
silently. The `pi` group's `DEPENDENCIES` column reports it instead.

### 7. The registry gains a `group` column

```
key|label|group|probe_mode|kind|install|notes
```

Every row names its group. `scripts/check-components.sh` verifies that
every group has both a `group:<name>` probe mode and a `status.sh`
drill-down, on top of the component-level checks it already did. A
component in no group, or a group with no drill-down, fails the build.

### 8. Group probe modes

Component probe modes stay: they are the data sources, and other tooling
may read them. Group probe modes are added as `group:<name>` and are what
the drill-downs read, so one remote round trip per host serves a whole wide
table.

## Consequences

- The overview is one screen wide on a normal terminal.
- One drill-down per product means the operator learns five commands instead
  of eleven.
- The narrow names fail with a message that says where the detail went.
  Scripts that passed one of them break, loudly, with exit code 2.
- The deploy is deterministic. The same registry produces the same target
  every time, and a partial install is a failed deploy rather than a
  successful one with a hole in it.
- The registry is one column wider and the parity check is one check
  stricter. Both are cheap, and both are mechanical.
- The `dotfiles` component is no longer inspect-only. `dotfiles-sync.sh`
  mirrors the synced payload (`dotfiles/.config/X` → `~/.config/X`) during
  the deploy, so a freshly deployed target reports `OK` rather than
  `PARTIAL`/`DRIFT`, and `uninstall.sh` removes the mirrored files before
  removing the payload that names them.

## Alternatives Considered

### Keep the narrow drill-downs as aliases to their group

Rejected. An alias produces output that is a strict subset of the wide
table, and the two drift the moment a group gains a column. The operator
would have two commands for the same product, one of them always poorer.

### Keep the narrow drill-downs as their own tables, and add groups alongside

Rejected. That is the current state plus more, and it doubles the number of
tables the operator has to choose between without removing the ambiguity
about which one to use.

### One column per component in the overview, drill-downs only for groups

Rejected. The overview column set is the problem, not the drill-downs. A
fourteen-column overview stays a fourteen-column overview.

### Keep the opt-out flags

Rejected, for the reason in decision 6: the installed set becomes a function
of the command line, and nothing records it. The operator has said the
deploy should be deterministic, and this is the change that makes it so.

### Fold `dotfiles-repo` and `dotfiles` into one component

Rejected. They are genuinely two facts — the payload and the mirror — and a
single component would have to report both anyway. Grouping them keeps both
facts without pretending they are one.

## Verification

- `scripts/check-components.sh` passes on the new registry.
- `bash -n` on `status.sh`, `deploy.sh`, `scripts/probe.sh` and
  `scripts/check-components.sh`.
- `status.sh --help` and `status.sh --list` show the groups and the
  components each one owns.
- Each of the five group drill-downs renders its wide table.
- Each of the six removed names fails with exit code 2 and names its
  group.
- `deploy.sh --help` no longer lists any opt-out flag, and a `--dry-run`
  deploy shows every registry row being installed.

# ADR-016: Fleet sync carries the library only; provider and agent routing stay kit-driven

## Status

Proposed — design settled by experiment on 2026-11-22, not yet implemented.

Extends ADR-001 (minimal rewrite using Magpie native commands), which replaced
the hand-written Magpie configuration with native commands but left the fleet
on a one-time deploy. Sharpens PLAN.md §3 ("Magpie native sync replaces the
hand-written Magpie config"), which named the trust-boundary decision but did
not yet have the evidence to fix the boundary.

## Context

The kit installs Magpie on every fleet machine and then configures it by hand:

- `scripts/provider.sh` registers the hub gateway as provider `remote-magpie`
  (`id=hub`), handing the gateway key to `magpie` as an argument.
- `scripts/agent-routing.sh` points six agents at `hub/group/router-coding`.
- `lib/components.tsv` carries both as separate rows (`provider`,
  `agent-routing`), so either can be retired independently.

Magpie has since shipped native sync (`magpie s3`, `magpie webdav`) that keeps
"providers, settings, profiles, agents' models and the library the same on
every computer". The obvious next step is to let the fleet pull that state
instead of the kit pushing it.

The constraint that governs the design is the user's: **provider credentials
and subscriptions must never be replicated to a cloud VM.** Cloud machines
reach models through the laptop's gateway (`remote-magpie`), so the laptop
holds every API key and the VM holds none.

Two questions had to be answered before any code:

1. Does `keys=no` keep a synced provider's `key=` field? If it did, the hub
   provider could travel with the sync and `provider.sh` could be deleted.
2. Can agent bindings travel with the sync? If they could, `agent-routing.sh`
   could be deleted too.

## Evidence

All four facts below were verified on the live install (`magpie 0.1.4673`,
CLI at `~/.local/bin/magpie`) on 2026-11-22. The first used a local,
reversible round-trip; the rest are read from `magpie --help` output and the
kit's own scripts.

### 1. `keys=no` strips the gateway key

`magpie backup --no-keys` and `magpie backup` were run in a scratch `HOME`
holding one custom provider shaped exactly like the hub registration
(`url=…`, `key=…`, `id=hub`). Each backup was restored into a second scratch
`HOME`:

| Backup | Restored provider reports |
|---|---|
| `magpie backup` | `key  sk-T…cdef` |
| `magpie backup --no-keys` | `key  none needed` |

So `--no-keys` removes **every** provider's `key=` field, including the gateway
key a VM needs to reach the hub. `magpie s3 set keys=no` documents the same
stripping ("providers go without their API keys"), and the binary carries one
`internal/backup.withoutKeys` implementation behind both paths. I did not run
a live `s3` sync to confirm; the backup round-trip above is the evidence, and
it is the same stripping rule.

The test backups were deleted afterwards.

### 2. Agent bindings differ per machine role

The control machine binds its agents to its **own** group:

```
pi           Pi  magpie/group/router-coding  ·  thinking low
claude       Claude Code  group/router-coding
codex        Codex  group/router-coding
```

The kit binds fleet machines to the **hub's** group:

```bash
# scripts/agent-routing.sh
for agent in pi claude codex opencode dsh hermes; do
  magpie "$agent" hub/group/router-coding
done
```

`group/router-coding` and `hub/group/router-coding` are different strings. If
the `agents` section synced laptop → VM, it would overwrite the VM's
`hub/group/router-coding` with `group/router-coding`, which does not resolve
on the VM. Every agent would break.

### 3. Group definitions ride inside the `providers` section

`magpie groups` lists `group/router-coding` and its members
(`group/agg-deepseek`, `codex/gpt-6-luna`, `devin/swe-2-flash:medium`, …).
`magpie s3 preview` reports group changes under **providers** ("changed group
Aggregation - Decision Model"), and `magpie s3 set` has no `groups` key — its
toggles are `providers, settings, profiles, keys, agents, library, memory,
usage, sign-ins`. Groups cannot be synced without syncing providers.

### 4. The section toggles and `follow` semantics

From `magpie s3 set --help` (identical for `webdav`):

```
providers, settings, profiles, agents, library, memory
            no: that part stays as it is on each computer, never brought in nor sent up
```

```
magpie s3 follow on|off   on: this computer takes the server's setup on every sync and sends
                          none of its own; a change made here is replaced, a copy kept in the
                          sync folder. off: both ways, as before
```

`keys=no` is documented as "providers go without their API keys, and each
computer keeps its own" — which, per evidence 1, includes the gateway key.

## Decision

**Fleet machines sync the library only, read-only. Provider registration and
agent routing stay in the kit.**

Concretely, a fleet node is configured as a downstream of the control
machine's sync store with every section except `library` disabled:

```
magpie s3 on s3://<bucket>/<prefix> access-key-id=… [endpoint=…] [path-style=yes]
magpie s3 set providers=no settings=no profiles=no agents=no memory=no usage=no sign-ins=no library=yes
magpie s3 follow on
magpie s3 now
```

(`follow` and `auto` are separate subcommands, not `s3 set` keys.)

This yields:

| Concern | Owner after this ADR |
|---|---|
| Skills, MCP servers, instructions | magpie `library` sync (continuous, native) |
| `remote-magpie` provider + gateway key | `scripts/provider.sh` (kit, over SSH) |
| Agent → `hub/group/router-coding` bindings | `scripts/agent-routing.sh` (kit) |
| Pi extensions, hooks, subagents, dotfiles | `git archive` via `extensions` / `dotfiles*` rows (unchanged) |
| Provider API keys, subscriptions, groups | never leave the control machine |

`providers=no` is the credential boundary, and it is **stronger than
`keys=no`**: the providers section is never brought in nor sent up, so the VM
neither receives the laptop's 42 providers nor pushes its own `remote-magpie`
registration into the shared store.

`agent-routing` and `provider` remain as the `provider` and `agent-routing`
rows of `lib/components.tsv`. No component is deleted by this ADR.

## Consequences

**What changes**

- A new component (proposed name `magpie-sync`) runs the `s3 on` / `s3 set` /
  `s3 follow` / `s3 now` sequence on the target, idempotently, from
  `[services.magpie.sync]` config. It is additive: deploy installs it, and the
  existing `provider` and `agent-routing` steps are untouched.
- Skills, MCP servers and instructions stop being one-time deploy artefacts and
  become continuously synced state.

**What does not change**

- The credential posture. The VM still holds exactly one secret-bearing
  provider (the hub) and no provider API keys.
- Pi's hooks and subagents. magpie's library carries exactly three categories —
  instructions, MCP servers, skills — and has no hooks or subagents command, so
  those keep flowing through the `git archive` of `extensions/` and
  `dotfiles/`. One transport per tool, deliberately (PLAN.md §3).
- Tailscale, T3 pairing, and the magpie daemon install, none of which magpie
  sync covers.

**Open pilot checks (must pass on one VM before fleet rollout)**

1. **MCP secrets.** `library` includes MCP server configurations, which can
   embed API keys or tokens in their `env`. `keys=no` strips provider keys
   only, not MCP config secrets. Inspect what the synced MCP entries carry
   before enabling `library=yes` on a machine that must not hold credentials.
2. **`magpie s3 preview`** on the pilot must show only `library` changing.
3. **`magpie pi`** on the pilot must still resolve `hub/group/router-coding`
   after sync, proving the `agents=no` boundary held.

## Alternatives considered

**Full replica (`providers`, `keys`, `agents`, `library`).** Rejected. It
replicates every cloud API key to every VM (sealed, but replicated), which is
exactly what the user forbade, and per evidence 2 it would break agent routing
by overwriting `hub/group/router-coding` with `group/router-coding`.

**`keys=no` with providers enabled.** Rejected. Per evidence 1 it strips the
hub provider's gateway key, so the VM could not reach the control machine at
all.

**A separate sync prefix or bucket for the fleet.** Attractive for
defence-in-depth (the fleet store would physically contain no provider keys),
but magpie holds one sync target per machine, so the control machine could not
write both its own store and a fleet store without a second magpie instance.
`providers=no` already guarantees the section is never read; revisit if a
second transport becomes available.

**Keep everything kit-driven (status quo).** Rejected as the end state: the
library is genuinely shared, non-secret state that magpie already knows how to
keep in sync, and hand-rolling it is the complexity ADR-001 removed.

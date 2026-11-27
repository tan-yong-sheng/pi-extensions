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

All five facts below were verified on the live install (`magpie 0.1.4673`,
CLI at `~/.local/bin/magpie`) on 2026-11-22; fact 5 was observed on a second
machine running `magpie 0.1.4709`. The first used a local,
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

### 5. The bucket file is the real trust boundary, not the per-machine toggles

Observed on a second machine (`magpie 0.1.4709`) that had just enabled S3
sync. Its `~/.config/magpie/sync.json` held:

```json
{
  "url": "s3://magpie-sync",
  "endpoint": "https://<account>.r2.cloudflarestorage.com",
  "region": "auto",
  "keys": false,
  "agents": false,
  "providers": false,
  "library": true,
  "memory": true,
  "followServer": true
}
```

Two things follow from this, and both matter more than the toggles.

**The section toggles are per-machine, the file is shared.** `providers=no`
stops *this* machine from bringing providers in and from sending its own up.
It does not remove anything already in the bucket. Every section that has
ever been uploaded with `providers=yes` and `keys=yes` is in the one sealed
file at `<prefix>/magpie/`, and any machine holding the bucket secret *and*
the passphrase can decrypt it and read every provider key it contains —
regardless of that machine's own section toggles.

So the control machine, which uploads the shared file, is the machine that
decides what is in it. Its own configuration is the boundary:

```
magpie s3 set providers=yes library=yes keys=no sign-ins=no
```

`keys=no` on the control machine keeps provider *names, URLs, models and
groups* in sync while no API key is ever uploaded. `sign-ins=no` keeps the
subscription accounts and plugin sign-ins out of the file (the help text:
"the subscriptions' accounts and the plugins' sign-ins go too, sealed with
the passphrase, so a computer that syncs is signed in without signing in
again … Anyone with the passphrase and the server's file can use those
accounts").

**The fleet node's configuration is downstream, not protective.** A fleet
node with `providers=no sign-ins=no` receives only what the bucket holds. If
the bucket holds keys, the fleet node's toggles do not un-leak them. The
library-only rule therefore has two halves: the uploader must not upload
credentials, and the receiver must not request them.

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

The control machine that uploads the shared file runs the mirror rule:

```
magpie s3 set providers=yes library=yes keys=no sign-ins=no
```

so the file carries providers without their keys, no subscription sign-in,
and the library the fleet machines pull. `sections` is a positive allowlist,
so the uploader must list `library` explicitly; leaving it out stops the
library from ever reaching the fleet.

### Configuration shape

The sync settings live under one table, with the transport one level below:

```toml
# fleet machine (a VM): pulls the library only, sends nothing of its own
[services.magpie.sync]
enabled = true
transport = "s3"                   # s3 | webdav — exactly one subtable below
sections = ["library"]             # positive allowlist of section names
keys = false                       # modifier on providers; never inside `sections`
follow = true
auto_minutes = 15

[services.magpie.sync.s3]
url = "s3://magpie-sync"
endpoint = "https://<account>.r2.cloudflarestorage.com"
region = "auto"
path_style = false
access_key_id = "…"
secret_access_key = "…"
passphrase = "…"
```

The control machine that uploads the shared file uses the mirror rule — it
keeps its own providers in the file, but never their keys and never a
subscription sign-in:

```toml
# control machine (the laptop): uploads providers and the library, but no keys and no sign-ins
[services.magpie.sync]
enabled = true
transport = "s3"
sections = ["providers", "library"]   # positive allowlist: `library` must be listed or the fleet gets nothing
keys = false
follow = false
auto_minutes = 30
```

Three decisions inside that shape:

- **`transport` names the subtable, and exactly one transport exists.** Magpie
  runs one sync target: `magpie s3 on` moves sync off WebDAV and
  `magpie webdav on` moves it back. Two configured subtables are an error,
  not an ignored extra.
- **The shared knobs live above the transport.** `sections`, `keys`, `follow`
  and `auto_minutes` mean the same over S3 and WebDAV; duplicating them
  under each transport guarantees drift.
- **Magpie's own transports are `s3`, `webdav` and, since `magpie 0.1.4759`,
  `github`** (`magpie github on github://owner/repo`). This ADR configures
  `s3` and `webdav`; `github` is a second transport with the same
  `on` / `set` / `follow` / `auto` model, so it is a later candidate for
  `services.magpie.sync.github` rather than something this ADR rules out.
  A git-distributed library built by the kit itself stays beside the
  existing `git archive` components.

This yields:

| Concern | Owner after this ADR |
|---|---|
| Skills, MCP servers, instructions | magpie `library` sync (continuous, native) |
| `remote-magpie` provider + gateway key | `scripts/provider.sh` (kit, over SSH) |
| Agent → `hub/group/router-coding` bindings | `scripts/agent-routing.sh` (kit) |
| Pi extensions, hooks, subagents, dotfiles | `git archive` via `extensions` / `dotfiles*` rows (unchanged) |
| Provider API keys, subscription sign-ins | stripped before upload (`keys=no`, `sign-ins=no` on the uploader) |
| Provider groups | ride inside the providers section, which fleet machines do not bring in |

`providers=no` is the fleet machine's own guard, not the credential boundary:
it keeps the VM from bringing the providers section in or sending its own
up, so the VM neither receives the control machine's providers nor pushes its own
`remote-magpie` registration into the shared store. It says nothing about
what the shared file holds — any machine with the bucket secret and the
passphrase can decrypt every key the uploader put there, whatever its own
toggles say (evidence 5). The credential boundary is the uploader's
`keys=no` / `sign-ins=no` plus the bucket inspection before the passphrase
reaches the fleet.

`agent-routing` and `provider` remain as the `provider` and `agent-routing`
rows of `lib/components.tsv`. No component is deleted by this ADR.

## Consequences

**What changes**

- A new component (proposed name `magpie-sync`) runs the `s3 on` / `s3 set` /
  `s3 follow` / `s3 now` sequence on the target, idempotently, from
  `[services.magpie.sync]` config. It is additive: deploy installs it, and the
  existing `provider` and `agent-routing` steps are untouched.
- Skills, MCP servers and instructions become continuously synced state rather
  than one-time deploy artefacts (the kit does not deploy the library today;
  the `library` section is what would carry it).
- **The control machine's own sync configuration changes** (evidence 5): it
  must run `keys=no` and `sign-ins=no`, so the shared file it uploads holds
  providers without their API keys and no subscription sign-in. Until that is
  done, the bucket may already contain credentials uploaded by an earlier
  configuration, and the fleet must not be given the passphrase. Flipping
  `keys=yes` to `keys=no` does not erase what an earlier upload already
  wrote, so the file in the bucket has to be inspected (and re-uploaded with
  `magpie s3 restore` or `magpie s3 upload`) before the fleet is trusted with
  the passphrase.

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
4. **The bucket's contents** must be inspected once, before the passphrase
   reaches any fleet node, to confirm no provider key or subscription sign-in
   is inside the sealed file (evidence 5).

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
Note that a fleet-side `providers=no` alone would not deliver that guarantee:
the section is still in the sealed file and readable by anyone holding the
passphrase (evidence 5). Revisit if a transport with per-machine storage
appears (the `github` transport added in `magpie 0.1.4759` is a candidate).

**Keep everything kit-driven (status quo).** Rejected as the end state: the
library is genuinely shared, non-secret state that magpie already knows how to
keep in sync, and hand-rolling it is the complexity ADR-001 removed.

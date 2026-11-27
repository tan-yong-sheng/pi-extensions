# PLAN: Roadmap for the remote-agent bootstrap

> **Status: active.** This file records what the kit is being changed to do
> next, in the order it should be done, and why. It replaces the earlier
> status-reporting plan, which landed as ADR-005 and is kept at the bottom
> for the record.

## Goal

Make one command produce a host that is *usable*, not merely *installed*:

1. `./deploy.sh <target>` provisions the machine, installs the stack, and
   leaves the operator's local T3 Code app linked to the new environment.
2. `./deploy.sh --uninstall <target>` reverses that, in the same order.
3. The kit's own configuration moves from one flat `[control]` table to
   per-service namespaces, so each product's settings have one obvious home.
4. Magpie's native sync (`magpie s3`) replaces the kit's hand-written Magpie
   configuration where the two overlap.

## Current state (baseline)

Verified live on `instabox:work-box-01` (2026-11-15):

- `deploy.sh` runs the whole registry: tailscale, magpie, magpie-daemon,
  provider, agent-routing, pi, t3, extensions, ext-deps, dotfiles-repo,
  dotfiles. The deploy completed with 0 failed; `t3code.service` is active
  in daemon mode (`t3 serve --host 127.0.0.1 --port 3773`).
- `t3-pair.sh` already mints a remote pairing token and consumes it locally
  (`t3 environment link <url> --pairing-code <token>`). It works — it is a
  **separate command**, so a deploy leaves the operator with a second step
  to remember.
- `deploy.sh --uninstall` already drops the local T3 link, by calling
  `t3-unpair.sh --local-only`. So the teardown half exists; the install half
  is not in the deploy.
- `magpie provider add remote-magpie … id=hub` registers the control
  gateway on the remote, and `scripts/agent-routing.sh` hardcodes six
  `magpie <agent> hub/group/router-coding` calls.
- `config.toml` has four table kinds: `[accounts.<name>]`,
  `[[accounts.<name>.machines]]`, `[control]` (gateway url/key, tailscale
  key), `[target]` (per-target secrets, never exported).
- The control machine already runs Magpie's own S3 sync
  (`s3://magpie-sync` on R2, `auto 30`), carrying providers, keys, settings,
  profiles, agents' models, library, memory, usage and sign-ins.

### Gaps

Gap A and Gap B were closed by Phase 1; they stay below as the baseline this
plan started from.

- **Gap A — a deploy does not pair.** The operator runs `./deploy.sh` and
  then has to know to run `./t3-pair.sh`. ADR-001's contract is one command
  per host; pairing is part of making that host usable.
- **Gap B — the inverse is only half-wired.** Uninstall drops the link, but
  the pairing *code* and the Tailscale Serve mapping are not part of the
  deploy's own lifecycle, so the two commands can disagree.
- **Gap C — `[control]` is a mixed bag.** Three unrelated products'
  credentials share one flat table, and the table's name says nothing about
  what it holds.
- **Gap D — Magpie configuration is duplicated by hand.** The provider
  registration and the six agent routings are hardcoded in scripts, while
  Magpie has a native sync that already carries the same information
  (agents' models = the routing bindings; providers = the provider
  registration).

## Proposed changes

### 1) The deploy pairs, and the uninstall unpairs

**Rule: `deploy.sh` is one command, and the T3 link is part of what it
installs.** ADR-004 already made the uninstall drop the local link; this
completes the pair so the two halves live in the same command.

Order inside `deploy.sh`:

```
… registry components install in file order …
  T3          (t3.sh: installs t3, writes t3code.service, enables it)
  PI          (pi, extensions, ext-deps)
  DOTFILES    (dotfiles-repo, dotfiles)
  PAIRING     (after every host is installed: mint + link, one host at a time)
```

Pairing runs as its own phase **after** the registry loop, because `t3 serve`
must be up and because the T3 Code app cannot tell several approval dialogs
apart; the operator is asked which host to pair, one at a time. A failed pair
is reported per host and does not prevent the rest of the stack from
installing.

What "pairing" means, per host:

1. `t3 serve` must be active. `scripts/t3.sh` already installs it as a
   `systemd --user` service; the deploy waits for it to be active.
2. Tailscale Serve must be provisioned. `scripts/t3.sh` already sets the
   Tailscale operator role (`tailscale set --operator=$USER`) so
   `t3 pair --tailscale` can publish the endpoint. Pairing fails loudly with
   the reason (no Tailscale, logged out, no Serve config) rather than
   minting a URL the operator's machine cannot reach.
3. `t3 pair --tailscale --ttl <ttl> --label <label>` on the remote; parse
   `Token:` and `Pairing URL:`.
4. The URL must be a `https://*.ts.net` URL. Anything else is rejected.
5. `t3 environment link <url> --pairing-code <token> --access <mode>` on the
   control machine.

**Reuse, do not rewrite.** `t3-pair.sh` already implements steps 1–5
(`t3-pair.sh:203-380`), including the retry, the URL guard, and the
"print the command by hand" fallback. The deploy should call that logic
rather than have a second copy. Two ways:

| Option | Shape | Cost |
|---|---|---|
| **A. `deploy.sh` shells out to `t3-pair.sh`** | `deploy.sh` calls `t3-pair.sh <target>` after the registry loop | smallest diff; the pairing code stays in one file; `t3-pair.sh` keeps its own CLI |
| **B. extract a library** | move the per-host pairing into `lib/t3pair.sh`, and both `t3-pair.sh` and `deploy.sh` call it | cleaner seam, one copy of the logic; larger diff, touches a working script |

**Recommendation: A for this wave, B when `t3-pair.sh` next changes.** A is
a few lines in `deploy.sh` and cannot break the proven script. The rule
against duplication still holds because there is one implementation — the
deploy calls it.

Flags:

| Flag | Meaning |
|---|---|
| `--no-pair` | deploy, do not pair |
| `--pair-ttl <dur>` | token lifetime (default `15m`, same as `t3-pair.sh`) |
| `--pair-access <mode>` | `read-only`…`full-access` (default `full-access`) |

`--dry-run` prints the pairing plan and changes nothing — it must not mint
a token or touch the local T3 database.

**Uninstall is the reverse, and now is.**
`deploy.sh --uninstall` runs the remote T3 teardown (`scripts/t3-unpair.sh`:
stop the t3code service, turn the Tailscale Serve mapping off) FIRST, then
`scripts/teardown.sh` for the rest. The T3 teardown must come first because
`scripts/teardown.sh` logs Tailscale out, and a Serve mapping cannot be
cleared by a logged-out tailscaled. Then the local link is dropped. That
fixes Gap B: the Serve mapping no longer survives an uninstall.

Order in the uninstall (reverse of the deploy):

```
  remote T3 surface teardown   (scripts/t3-unpair.sh: t3code stop, Serve off)
  remote components removal    (scripts/teardown.sh)
  local T3 link drop           (lib/t3.sh)
  …
```

The rule stays ADR-004's: **the local link is dropped whether or not the
remote teardown succeeded** — a link to a dead host is the problem the
operator is trying to solve.

### 2) `config.toml`: `[control]` retired, per-service namespaces

**Goal: one obvious home per product, and one flat table retired.**

```toml
[services.tailscale]
auth_key = "tskey-…"                 # fallback: [control].tailscale_auth_key

[services.magpie]
daemon_flags = "--web --lan"

[services.magpie.hub]                # the peer Magpie the fleet points at
enabled = true
url  = "http://[REDACTED-TAILSCALE-IP]:3425"    # fallback: [control].magpie_gateway_url
key  = "sk-…"                        # fallback: [control].magpie_gateway_key
id   = "hub"                         # provider id on the remote
name = "remote-magpie"               # provider name on the remote
group = "router-coding"              # used as hub/group/<group>
agents = ["pi", "claude", "codex", "opencode", "dsh", "hermes"]

[services.magpie.sync]              # magpie's native sync (shared knobs)
enabled = true
transport = "s3"                     # s3 | webdav — exactly one subtable below
sections = ["library"]               # library | providers | agents | memory | …
keys = false                         # modifier on providers; never inside `sections`
follow = true
auto_minutes = 15

[services.magpie.sync.s3]            # transport: S3-compatible bucket
url = "s3://magpie-sync"             # a prefix rides inside the url: s3://magpie-sync/fleet
endpoint = "https://<account>.r2.cloudflarestorage.com"
region = "auto"
path_style = false
access_key_id = "…"
secret_access_key = "…"
passphrase = "…"                     # same on the control machine and every VM

# [services.magpie.sync.webdav]      # transport: WebDAV folder (later)
# address = "https://dav.example.com/magpie"
# user = "…"
# secret = "…"
# passphrase = "…"
```

Decisions:

- **`[control]` is deprecated, not deleted.** Its three keys stay readable
  as fallbacks; the kit prints a one-line notice naming the new location.
  The table is removed once no config uses it.
- **Precedence:** `env > [services.*] > [control] legacy > default`.
- **A table is optional.** A config with no `[services]` behaves exactly as
  today — no migration is forced.
- **No per-component toggle framework.** `[services.*]` holds *settings*;
  it is not a component registry and does not gain `enabled` per component
  except where a *feature* has one (hub, sync). The registry
  (`lib/components.tsv`) remains the only list of what exists.
- **The table names match the product**, not the provider instance:
  `services.magpie.hub`, not `services.magpie.remote-magpie`. The provider
  *name* is a value inside it (`name = "remote-magpie"`).
- **`sync` holds the knobs, the transport holds the address.**
  `services.magpie.sync` carries what every transport shares (`sections`,
  `keys`, `follow`, `auto_minutes`); `services.magpie.sync.s3` and
  `services.magpie.sync.webdav` carry the fields that differ.
- **Exactly one transport is configured at a time**, because Magpie runs
  one: `magpie s3 on` moves sync off WebDAV and `magpie webdav on` moves it
  back. `transport` names the subtable to use; a second subtable is an
  error, not an ignored extra.
- **Magpie's own transports are `s3`, `webdav` and, since `magpie 0.1.4759`,
  `github`** (`magpie github on github://owner/repo`), all with the same
  `on` / `set` / `follow` / `auto` model. This plan configures `s3` and
  `webdav`; `github` is a later candidate for `services.magpie.sync.github`.
  A git-distributed library built by the kit itself stays beside the
  existing `git archive` components.

### 3) Magpie native sync replaces the hand-written Magpie config

**`magpie s3` on the remote, `follow on`, pulls the library.**

Magpie's sync sections are `providers, settings, profiles, keys, agents,
library, memory, usage, sign-ins`. What the kit does by hand today maps
onto them:

| Kit does by hand | Magpie section | Can the kit drop it? |
|---|---|---|
| `magpie provider add remote-magpie … id=hub` | `providers` | yes, if `providers=yes` |
| `magpie <agent> hub/group/router-coding` ×6 | `agents` | yes, if `agents=yes` |
| `magpie daemon install --web --lan` | — (not synced) | no, still the kit's job |
| instructions, MCP servers, skills | `library` | — (not synced today) |

**This is a trust-boundary decision, not a refactor.**

- `sections = ["library"]` → the VM stays a *hub client*: it keeps its own
  `hub` provider and its own `hub/group/…` bindings, and pulls the library
  (instructions, MCP servers, skills) from the bucket. **`agent-routing`
  and `provider` both stay.**
- `sections = ["providers", "agents", "library"]` with `keys = true` → the VM
  becomes a *replica*: every cloud API key is replicated to every VM (sealed
  with the passphrase, but replicated), the local `hub` provider becomes
  unnecessary, and `agent-routing` and `provider` can be **deleted**.
  ADR-016 rejects this model — `keys` is a modifier on `providers` and never
  belongs inside `sections`.

**Recommendation: ship `library` first** (one new component, no
deletions), then pilot the full set on **one** VM and check
`magpie s3 preview` and `magpie pi` on it before touching `agent-routing`.
The pilot is required because the control machine binds its agents to
`magpie/group/router-coding` — its *own* group — so a synced binding
resolves against the VM's own gateway, and the group must exist there.

**What Magpie's library does not carry: Pi's hooks and subagents.**
`magpie library` covers exactly three categories — instructions, MCP
servers, skills. There is no `magpie library hooks` or `magpie library
subagents`, and `magpie --help` has no hook/subagent command at all. Pi's
hooks and subagents live in `~/.pi/agent` and keep flowing through the
existing `git archive` of `extensions/` and `dotfiles/`. **One transport
per tool**, deliberately.

### 4) InstaBox Org Secrets — Direct Secrets selection

> **The target plane is not built, and this section does not build it.** The
> `[target]` table has never had a production consumer, and this section adds
> none. Direct Secrets are a provider capability: they do not serve a
> traditional SSH host, and the credentials the kit delivers today (the
> Tailscale auth key and the Magpie gateway key) come from `[control]` and
> are staged over the transport as a mode-0600 file that the component
> scripts read. Whether the kit must deliver credentials to SSH hosts is a
> separate product question, not settled here. The `[target]` table stays in
> the schema; removing it is a schema change with its own compatibility path.

Support references to existing Org Secrets through InstaBox `directSecrets`.
The operator creates and rotates Secret values outside the kit. The kit stores
only the Secret name and its destination on each machine. Writing values
requires `workspace:admin`; selecting them on a machine requires
`machines:write`, and reading delivery status requires `machines:read`. A
personal workspace key cannot carry `workspace:admin`, which limits value
creation through that key but does not prevent selection of an existing Secret.
InstaBox exposes `env` destinations to login shells, while the current script
runner invokes `bash` without `-l`; hook visibility must be resolved before the
kit promises that hooks can consume these variables.

Proposed `config.toml` shape:

```toml
[accounts.work.direct_secrets]
dev-box = [
  { secret = "GH_TOKEN", env = "GH_TOKEN" },
  { secret = "SSH_KEY", file = ".ssh/id_ed25519" },
]
laptop-vm = [{ secret = "GH_TOKEN", env = "GH_TOKEN" }]
```

`secret` is an existing Org Secret name. Each entry may name an `env`, a
home-relative `file`, or both; at least one is required. Paths cannot contain
`..` components. Environment names cannot be reserved or start with
`INSTABOX_` or `SSH_`. `direct_secrets` is proposed syntax; the current config
reader does not consume it yet. The example contains no Secret values.

**The table sits outside the managed region, keyed by machine — verified, not
assumed.** `rb_config_write_machine` buffers each declaration block and, for
the named machine, drops the whole block and appends a fresh `name = "..."` on
`add`; a `direct_secrets` field written on that block is therefore erased by
the kit's own writer. The sibling table survives machine add, machine removal
and an `auth` account rewrite (all three run against the real writers).
`[[accounts.<name>.direct_secrets.<machine>]]` is rejected because TOML
attaches that key inside the *last array element* instead of creating a
per-machine entry. A key for a machine that no longer exists is inert and is
reported, not deleted.

Implementation work:

1. Extend config parsing to read and validate the machine-keyed
   `direct_secrets` table, including references for machines that do not exist.
2. Pass `directSecrets` through both machine creation paths:
   `providers/instabox.sh:cmd_create` and `lib/instabox.sh:instabox_ensure_created`.
3. Reconcile existing machines through `PATCH /v1/machines/{id}/secrets`;
   the Direct Secrets list is replaced in full, and `[]` clears it.
4. Report Secret names and delivery status through
   `GET /v1/machines/{id}/secrets`, without exposing values.
5. Verify where `env` destinations are visible and resolve the non-login
   `bash` script runner path before promising hook access.
6. Keep plain create-time `env` for ordinary machine configuration. Do not
   implement proxy delivery: its HTTPS port 443 header substitution cannot
   carry credentials used in request bodies, plain HTTP/private-address calls,
   or request signing.

Direct delivery puts real values on the machine. File destinations use the
provider's tmpfs-backed secret store and home-relative symlinks; this supports
rotation and status visibility, not isolation from processes on the machine.
Whether a signed-in session can write Secrets on a personal free workspace is
still unverified, and the InstaBox CLI is absent in this environment. That
question does not block selecting Secrets created by another authorized path.

## Implementation phases

Each phase is one commit and ends in a verifiable state.

1. **Phase 1 — the deploy pairs (landed).** Add the pairing step to `deploy.sh`
   (option A), the three flags, the dry-run plan, and the tests. Make
   `deploy.sh --uninstall` tear down the remote Tailscale Serve mapping as
   well as the local link. *Verify live on a fresh sandbox: one command
   leaves the environment in `t3 environment list`.*
2. **Phase 2 — `[services.*]` namespaces.** The config reader, the
   fallback chain, the `[control]` deprecation notice, `provider.sh` and
   `agent-routing.sh` reading config instead of hardcoded values, the
   preflight checks. *Verify: an existing config with only `[control]`
   deploys identically; a config with `[services.magpie.hub]` deploys with
   the new values.*
3. **Phase 3 — `magpie-sync` component.** The new registry row, the script,
   the probe mode, `magpie s3 off` in the uninstall, the preflight checks.
   `sections = ["library"]`. *Verify: the component is idempotent and the
   probe reports the sync state on a deployed VM.*
4. **Phase 4 — the library-only pilot.** (Supersedes the full-replica pilot
   ADR-016 rejects.) Pilot `sections = ["library"]` on one VM and check
   `magpie s3 preview` and `magpie pi` on it: the library is present and
   the hub still routes. The `agent-routing` and `provider` components stay;
   ADR-016 deletes nothing.
5. **Phase 5 — `delete.sh`: destroy the sandbox.** See
   "`delete.sh`: the third lifecycle command" below.

### `delete.sh`: the third lifecycle command

**Job it owns** (ADR-004: a new script needs a job no existing script does):
destroy the InstaBox sandbox and its disk. `deploy.sh --uninstall`
deliberately stops at the sandbox — deleting it destroys the disk and is a
separate, explicit decision. Today that decision is only reachable through
the provider-internal command (`providers/instabox.sh delete <name>
--yes`); `delete.sh` gives it a top-level name like the other lifecycle
verbs (`deploy`, `uninstall`, `start`, `stop`).

**Shape: a thin dispatcher with uninstall folded in (decided 2026-11-16).**

Per target, in order:

1. **Uninstall runs implicitly, first.** The remote T3 surface teardown
   (t3code service, Tailscale Serve mapping), the component removal, the
   local T3 link drop and the managed SSH entry removal can only run
   cleanly while the VM is alive. Deleting first would leave stale local
   links and SSH entries. So `delete.sh <target>` runs
   `deploy.sh --uninstall <target>` and only deletes the sandbox when the
   uninstall succeeded. One command, correct ordering guaranteed.
2. **Then the sandbox delete**: the InstaBox API delete call for that
   machine, confirmation skipped (`--yes` semantics) because the script's
   own guard is the confirmation.
3. **Absent is success.** A target that does not exist (already deleted,
   never created) is reported and skipped, not a failure — the same
   convention uninstall uses for an already-clean host.

**Guard, mirroring `uninstall.sh` but stricter:** a bare invocation is
refused (exit 2, usage + discovered fleet). The fleet-default convenience
of `start.sh`/`stop.sh` does **not** apply: deleting a VM is destructive
and irreversible — the disk does not come back — so targets must be named,
or `--all` typed explicitly. The refusal message states that this destroys
the machines' disks, and that uninstall alone (`./uninstall.sh`) is the
reversible alternative.

**No preflight.** Deletion must work when credentials are half-broken,
like an uninstall; only the account's InstaBox key is needed.

**Flags:** `--all`, `--account <name>`, `--dry-run` (pass-through: shows
the uninstall plan and the delete call, changes nothing).

**Companion change — uninstall notices:**

- The bare-invocation refusal in `uninstall.sh` gains one line: the VM
  itself is not touched by an uninstall; to destroy it, run
  `./delete.sh <target>`.
- The post-uninstall notice in `deploy.sh` ("To delete it:
  providers/instabox.sh delete …") is reworded to point at
  `./delete.sh <target>` — the operator-facing name, not the
  provider-internal command.

**Out of scope:** T3 Connect deregistration (no CLI exists — manual, in
the T3 Code desktop app); snapshot handling (the provider script already
owns `snapshot-delete`); no fleet default (see guard above).

*Verify: on a throwaway sandbox, `./delete.sh <target>` runs the uninstall
and then deletes the machine; the machine disappears from the provider
list and no local T3 link or SSH entry remains.*

## Non-goals / constraints

- No `[services.*]`-as-a-component-registry. `lib/components.tsv` stays the
  single list of what exists and what status reports (ADR-003 parity).
- No forced migration. `[control]` keeps working until the user moves it.
- No secret material in output, logs, or committed files.
- The pairing code and the S3 secret never travel on a command line.
- One command per host stays the contract (ADR-001).

## Open questions

- Should `deploy.sh` fail when pairing fails, or warn and continue? The
  deploy's stop-on-first-failure rule says fail; but a host that is fully
  installed and merely unpaired is still useful. **Unresolved.**
- Should the pairing code be stored anywhere, so a later `t3 environment
  list` can be reconciled without the remote? The link already lands in the
  local T3 Code database, which may be enough. **Unresolved.**
- Does `magpie s3` on a headless VM need the `--lan` daemon flavour, or
  does the sync need the full app? **Unresolved — test in phase 3.**

## Decision record

- **Recorded:** 2026-11-15
- **Decision:** The deploy pairs and the uninstall unpairs, in one command
  pair; `config.toml` gains per-service namespaces and retires `[control]`;
  Magpie's native sync is adopted for the library first, and the
  replication model is decided by a pilot, not by assumption.
- **Recorded:** 2026-11-16
- **Decision:** `delete.sh` destroys the sandbox and runs the uninstall
  implicitly first, in that order; its guard mirrors `uninstall.sh` (no
  fleet default — named targets or `--all` only), because deleting a disk
  is irreversible.

---

## Superseded: the extended status-reporting plan

> **Status: superseded in part.** The grouped status surface landed in
> ADR-005. The overview is organised by top-level product group
> (`tailscale`, `magpie`, `t3`, `pi`, `dotfiles`) rather than by component,
> the narrow per-component drill-downs are gone, and the deploy has no
> opt-out flags. What remains open below is marked as such.

### Goal

Expand `status.sh` (and its remote probe) to report operational details that are currently missing but useful for fleet bootstrap and ongoing maintenance:

1. **Coding agent installation** (initially Pi agent) on each target.
2. **Dotfiles/config sync status** from `~/.pi/agent/dotfiles/.config` to `~/.config` on each target.
3. **Machine provisioning provenance**: whether a target was created/managed via provider SDK/API key (e.g. InstaBox) or is a manually provisioned/traditional host, with room for future cloud hosting providers.

### Current state (baseline)

- `status.sh` supports:
  - `overview`: compact `HOST | SSH | MAGPIE | T3 | TAILSCALE`
  - service drill-downs: `magpie`, `tailscale`, `t3`
- `scripts/probe.sh` runs remotely and already collects:
  - Magpie presence/provider/daemon/agents/version/sync signature
  - T3 presence/version/service/mode
  - Tailscale presence/state/IP/version
  - **Pi/coding-agent presence/version/extension count/runtime** (`pi` mode exists; overview/drill-down exposure is partial/inconsistent with README hints)
- `README.md` documents `./status.sh laptop-vm coding-agent` and `dotfiles` drill-downs, but current implementation does not fully expose these modes/columns.
- Provisioning metadata today is implicit:
  - InstaBox targets use `instabox:<name>` transport and managed SSH entries in `ssh.d/`
  - Traditional hosts are bare SSH names in `ssh_config`/`vms.txt`
  - No persisted "created by API/SDK" fact is surfaced in status output

### Open questions (from the superseded plan)

- ~~Should `overview` grow columns (`PI`, `DOTFILES`, `PROV`) or remain minimal with stronger drill-down hints?~~ Resolved: the overview has one column per group, and the `PROV` column is gone — provenance is not a group and the overview carries only the reachability fact.
- Exact "IN_SYNC" definition when local-only files exist in `~/.config` outside the tracked mirror (ignore vs warn).
- Whether `dotfiles-sync.sh` should emit/write a lightweight "last applied" marker/signature to improve status accuracy.
- For InstaBox, can/should we distinguish "created by this toolkit via API" vs "adopted existing sandbox" purely from local evidence? (may require metadata at create/adopt time)

# PLAN: Roadmap for the remote-agent bootstrap

> **Status: active (2026-11-18).** This plan records what the kit is being
> changed to do next, in the order it should be done, and why. It merges the
> two plans that were in flight: the configuration, accounts, secrets and
> lifecycle-hooks plan of 2026-11-14, and the pairing, per-service-namespace
> and Magpie-sync roadmap. The earlier `status.sh` reporting plan landed as
> ADR-003 and ADR-005 and is kept in the git history; its condensed record is
> at the bottom of this file.

## Goal

Make one command produce a host that is *usable*, not merely *installed*, on a
control machine whose configuration is one file a human fills in.

Outcomes:

1. **One command per host.** `./deploy.sh <target>` provisions the machine,
   installs the stack and leaves the operator's local T3 Code app linked to
   it; `./deploy.sh --uninstall <target>` reverses that in the same order.
2. **One file the operator edits.** `~/.config/remote-agent-bootstrap/config.toml`
   holds every account, every credential and the declared fleet.
   `config.env`, `target.env`, `ssh.d/` and `vms.txt` are gone.
3. **One SSH config file.** Every host — the operator's and the kit's — lives
   in `~/.config/remote-agent-bootstrap/ssh_config`, in OpenSSH's own format.
   The operator's personal hosts stay there; the kit's blocks are generated.
4. **Three files in the config directory.** `config.toml`, `ssh_config`,
   `ssh_known_hosts`. Nothing else.
5. **One account mechanism.** `--account` selects a key on every entrypoint,
   without a second config format and without a prefix convention.
6. **Per-service configuration namespaces.** The kit's configuration moves
   from one flat `[control]` table to `[services.<name>]`, with `[control]`
   kept readable as a fallback.
7. **Secrets that reach targets.** A value the operator declares lands where
   the target can use it, over both transports, with its exposure stated.
8. **Hooks that are visible.** A post-deploy hook runs when its inputs change,
   retries when it fails, and is reported by `status.sh`.
9. **Magpie's native sync** (`magpie s3`) replaces the kit's hand-written
   Magpie config where they overlap.

## Current state (baseline)

Verified live on `instabox:work-box-01` (2026-11-15):

- `deploy.sh` runs the whole registry: tailscale, magpie, magpie-daemon,
  provider, agent-routing, t3, pi, extensions, ext-deps, dotfiles-repo,
  dotfiles. The deploy completed with 0 failed; `t3code.service` is active
  in daemon mode (`t3 serve --host 0.0.0.0 --port 3773 --lan`).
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

- The configuration layout landed on `feat/remote-agent-bootstrap-minimal`
  (slice 1a, ADR-009 and ADR-011): all five entrypoints read `config.toml`,
  targets are discovered from `ssh_config`, and `config.env`, `ssh.d/` and
  `vms.txt` are gone. `config.toml` is the only prerequisite (ADR-014).
- The deploy pairs and the uninstall unpairs (phase 1, landed): `deploy.sh`
  takes `--no-pair`, `--pair-ttl` and `--pair-access`, and runs the pairing
  phase after every host is deployed.
- `delete.sh` exists (phase 5, landed): it runs the uninstall first and then
  destroys the sandbox.

### Gaps

- **Gap A — closed.** A deploy pairs: the pairing phase runs after every
  host is deployed, and `deploy.sh --uninstall` tears down the Tailscale
  Serve mapping as well as the local link (phase 1, landed).
- **Gap B — closed.** The pairing code, the Tailscale Serve mapping and
  the local link are all part of the deploy's own lifecycle (phase 1,
  landed).
- **Gap C — `[control]` is a mixed bag.** Three unrelated products'
  credentials share one flat table, and the table's name says nothing about
  what it holds. This is Phase 2.
- **Gap D — Magpie configuration is duplicated by hand.** The provider
  registration and the six agent routings are hardcoded in scripts, while
  Magpie has a native sync that already carries the same information
  (agents' models = the routing bindings; providers = the provider
  registration). This is Phase 3.

## Decisions

| Decision | Where |
|---|---|
| Two flat files split by plane; one format; one directory — *superseded by ADR-009* | `docs/ADR-006-local-config-and-accounts.md` |
| `--account` selects a key; the key selects the workspace; no `*_INSTABOX_ORG` | `docs/ADR-006-local-config-and-accounts.md` |
| Bare machine names, unique fleet-wide, with a local collision check | `docs/ADR-006-local-config-and-accounts.md` |
| No Vault; the target plane is the baseline; Org Secrets are operator-set and kit-selected | `docs/ADR-007-secret-delivery.md` |
| One hand-edited file (`config.toml`); accounts as tables; parsed not sourced; one `ssh_config` with marked blocks, atomic writes, `~/.ssh` untouched | `docs/ADR-009-configuration-layout.md` |
| No default account; a machine's account discovered from the API; declarations nested under their account and optional | `docs/ADR-011-account-resolution.md` |

## Work items

### 1a. Centralized configuration (ADR-009)

> **Landed.** Slice 1a is implemented on `feat/remote-agent-bootstrap-minimal`
> (`lib/config.sh`, `lib/markedfile.sh`, `lib/sshconfig.sh`,
> `lib/accounts.sh`, `lib/preflight.sh`, `scripts/migrate-config.sh`). The
> steps below are the record of what was built; the verification list is the
> acceptance criteria for the change.


The largest and the most delicate. It carries a breaking change for existing
setups, so it goes in its own PR. The merged ADR-009 gives `ssh_config`
its block machinery and `config.toml` the same machinery for TOML regions.

**1a.A — shared machinery (ADR-009)**

| Step | What |
|---|---|
| 1a.A.1 | `lib/markedfile.sh`: parse a file into marker-delimited regions; extract one region; replace one region; write atomically (temp + rename, 0600 before any secret is written); skip a byte-identical write; keep a `.bak` |
| 1a.A.2 | A file that does not parse is never overwritten — the kit stops, says which file, and copies it aside as `.bad-<timestamp>` |
| 1a.A.3 | Ownership marker: `# remote-agent-bootstrap: managed — do not edit` … `# remote-agent-bootstrap: end` |

**1a.B — `ssh_config` (ADR-009)**

| Step | What |
|---|---|
| 1a.B.1 | `lib/sshconfig.sh`: parse `ssh_config` into `Host` blocks; extract one block by name; replace one block by name; write atomically; skip a byte-identical write |
| 1a.B.2 | The three top-level directives (`IdentityFile none`, `UserKnownHostsFile`, `GlobalKnownHostsFile`) written once, idempotently |
| 1a.B.3 | `write_ssh_entry` writes a managed block instead of a file; `remove_ssh_entry` removes the block; `refresh_known_host` finds its host by block, not by first match |
| 1a.B.4 | `vms.txt` support removed from all four entrypoints; `ssh.d/` removed from `providers/instabox.sh` |
| 1a.B.5 | Migration: `ssh.d/*.conf` blocks folded into `ssh_config` on first run; `ssh_config.bak` written before the migration |

**1a.C — `config.toml` (ADR-009)**

| Step | What |
|---|---|
| 1a.C.1 | `lib/config.sh`: parse `config.toml` with `python3` `tomllib`; `config_export <section>` emits shell exports for the control plane; `config_get <section> <key>` reads one value; nothing is ever sourced |
| 1a.C.2 | `set -a; . "$CONFIG_FILE"` removed from `deploy.sh`, `status.sh`, `t3-pair.sh`, `t3-unpair.sh`, `providers/instabox.sh` — the target-plane leak is closed at the mechanism |
| 1a.C.3 | `ib_api_key` resolves `[accounts.<name>].instabox_api_key`; no fallback chain — returns 1 when the account is unset (ADR-011 decision 1) |
| 1a.C.4 | `--account` on `providers/instabox.sh`, `deploy.sh`, `status.sh`, `t3-pair.sh`, `t3-unpair.sh`; required for verbs that act on an account but not a named machine (`auth`, `create`, `snapshot*`); overrides discovery for named machines; `list` with no `--account` lists every account, with one narrows to it |
| 1a.C.4a | account discovery: for a named machine, list each configured account's machines (`GET /v1/machines` per account key, cached per command) and pick the account that lists it; two accounts claiming one name is an error; per-host resolution in fleet mode (ADR-011 decisions 2, 5) |
| 1a.C.5 | `auth --account` writes `[accounts.<name>].instabox_api_key` inside the marked region, after verifying the key against the API; prints the workspace it reached |
| 1a.C.6 | `[[accounts.<name>.machines]]` read and written; `create` adds an entry under its account, `delete` removes one; declared-but-missing and existing-but-undeclared are reported, never silently reconciled; declarations optional |
| 1a.C.7 | `python3` ≥ 3.11 presence checked at startup, with a message naming the fix |
| 1a.C.8 | `scripts/migrate-config.sh`: one-shot `config.env` + `target.env` → `config.toml`; run by hand, never automatic; prints what it wrote |
| 1a.C.9 | `README.md`, `GUIDE.md`, `PLAN.md` updated; upgrade notes for the `IdentityFile none` break and for the `config.env` removal |

**Verification.** `bash -n` on every touched script; `./scripts/check-components.sh`;
a fixture `ssh_config` with three blocks and two managed ones, asserting that
rotating one token leaves the other four blocks byte-identical; that `delete`
removes exactly one managed block; that `--all` lists both kinds of host; that
an unparseable `ssh_config` is refused rather than overwritten. For
`config.toml`: a fixture with a user comment, a user table, a marked region and
a `[target]` table survives a region replacement and still parses; the
resolver exercised under `set -u` for a named account, a missing account, and no
account at all; a target-plane value provably absent from a child process's
environment; live `auth --account work` against `https://api.instabox.sh`.

### 2a. Target-plane env — not scheduled

> **Decision, 2026-11-16:** Do not build target-plane credential delivery in
> this work. `[target]` has no production consumer today. Direct Secrets are
> an InstaBox capability and do not deliver credentials to traditional SSH
> hosts. Whether the kit should support credential delivery to SSH hosts is a
> separate product question. Keep `[target]` in the schema for now; removing
> it would require a separate compatibility decision. The Direct Secrets
> slice preserves ordinary create-time `env` and existing SSH behavior, but
> does not add a new `[target]` call site or delivery path.

No implementation steps are scheduled under 2a. The former proposal to map
`[target]` values into create-time `env` and stage them over SSH is withdrawn:
those mechanisms have different semantics and do not constitute a general
credential-delivery path.

### 2b. Lifecycle hooks

> **Blocked on 2a (2026-11-16).** The runner reads declared values from the
> target plane, and 2a is not scheduled. The steps below are the design, kept
> unbuilt: 2b.2a (tags) does not need the target plane and could land alone,
> but the runner it feeds would have nothing to deliver.

> **Superseded in part by ADR-008 (2026-11-15).** Hook declarations live in
> `config.toml` as a `[[hooks]]` array, not in a `provision/hooks.tsv` registry:
> the target selector needs structured data (`{ tags = [...] }`), which a TSV
> field can only carry as an ad-hoc microsyntax. The scripts still live in a
> `hooks/` directory, but at `~/.config/remote-agent-bootstrap/hooks/` rather
> than `provision/hooks/`, so they sit next to the credentials they consume
> and outside any git repository. ADR-008 decision 8 records the trust
> boundary: hooks are operator-controlled, never repo-controlled.
>
> ADR-008 §Reconciliation adds two steps and changes one: `tags` must be
> *written* by `providers/instabox.sh create` (2b.2a), the digest tool must be
> checked rather than assumed (2b.3a), and the exit-code change touches
> `deploy.sh:695`, which today returns `[ "$FAILED" -eq 0 ]` with no degraded
> case (2b.4).
>
> **Placement, decided 2026-11-15 by experiment.** Both region writers —
> `rb_config_write_account` and `rb_config_write_machine` — were run against
> fixture configs carrying `[[hooks]]` entries. Both preserve `[[hooks]]`
> and machine `tags` whether they sit inside the managed region or after
> `# remote-agent-bootstrap: end`; a machine removal drops its `tags` with
> it. The declaration goes **outside** the managed region anyway: the kit
> never writes it, so region membership buys nothing, and outside the region
> survives any future change to the region writers. The example layout in
> ADR-008 §Declarations already shows this position.
>
> **Reader gap.** `rb_config_get` cannot read an array-of-tables — it
> returns an empty string with exit 0, indistinguishable from a missing
> key, so a silent hook list would be invisible. The runner reads hooks the
> way `rb_config_account_machines` already does: `rb_config_parsed "$file"`
> piped to `jq '.hooks[]'`.

| Step | What |
|---|---|
| 2b.1 | `config.toml` gains a `[[hooks]]` array: `id`, `event`, `script`, `env`, `required`, `always`, `targets` |
| 2b.2 | Machine declarations gain an optional `tags` field, so a hook selects by tag instead of a hardcoded name list (ADR-008 decision 2) |
| 2b.2a | `providers/instabox.sh create` writes the `tags` field — the declaration is the primary fleet list under ADR-014 decision 3, so a tag the kit never writes is a tag only the operator can set by hand |
| 2b.3 | The runner: declared values staged to a 0600 file, run with `env -i` plus that file; digest marker on the target at `~/.cache/remote-agent-bootstrap/hooks/<id>.sha256`, written only on exit 0 |
| 2b.3a | The digest tool is checked, not assumed. `scripts/probe.sh:149` calls `sha256sum` without checking, so a host without coreutils gets an empty digest and a silent comparison failure. The runner reports the hook as failed instead |
| 2b.4 | Exit codes: 0 all good, 1 a target or a `required=true` hook failed, 2 every target deployed but a `required=false` hook failed |
| 2b.5 | `hooks/gh-auth.sh` — the one worked hook, which needs `gh` and so fails until something installs it. That is the intended seam |

**Verification.** Local: `bash -n`, `check-components.sh`, dry run. Live:
second deploy does not re-run an unchanged hook; rotating a value re-runs it;
a failing hook is retried on the next deploy; `required=false` gives exit 2;
a hook with `targets = { tags = ["gpu"] }` runs only on tagged machines and is
skipped elsewhere.

### 2c. Parity and reporting

> **Blocked on 2a (2026-11-16), like 2b.** Reporting on hooks before the
> runner exists reports nothing.

| Step | What |
|---|---|
| 2c.1 | `lib/components.tsv` gains an `inspect` row for hooks |
| 2c.2 | `scripts/probe.sh` gains a `hooks` mode: `hook=<id>:<state>:<rc>`, state `ok|stale|failed|never` |
| 2c.3 | `status.sh` gains a `hooks` drill-down: `HOST | HOOK | EVENT | REQUIRED | STATE | RC | WHEN` |
| 2c.4 | `scripts/check-components.sh` gains one rule: every declared hook's script exists, and every script in `hooks/` is declared |

**Open.** The overview gains a sixth column, `HOOKS`. ADR-005 says one column
per group, so adding the group adds the column; folding it into `dotfiles`
keeps five columns and loses a dimension. ADR-008 decision 6 adopts the sixth
column. Flagged in the SPEC §8, not decided.

### 3. InstaBox Org Secrets — Direct Secrets selection

> **The target plane is not built, and this slice does not build it.** The
> `[target]` table has never had a production consumer, and this slice adds
> none. Direct Secrets are a provider capability: they do not serve a
> traditional SSH host, and the credentials the kit delivers today (the
> Tailscale auth key and the Magpie gateway key) come from `[control]` and
> are staged over the transport as a mode-0600 file. Whether the kit must
> deliver credentials to SSH hosts is a separate product question. The
> `[target]` table stays in the schema; removing it is a schema change with
> its own compatibility path.

Support existing Org Secrets delivered through `directSecrets`. Their values
are created and rotated by the operator outside the kit; the kit stores only
Secret names and delivery destinations. This selection path uses the ordinary
machine API key: writing a Secret value requires `workspace:admin`, while
selecting a Secret requires `machines:write` (and status reads require
`machines:read`). A personal workspace key cannot carry `workspace:admin`, so
that limits who can create values, not whether the kit can select an existing
Secret. InstaBox exposes `env` destinations to login shells; the kit's current
script runner invokes `bash` without `-l`, so hook visibility must be resolved
before the kit promises that hooks can consume these variables.

The references live in their own table, keyed by machine name:

```toml
[accounts.work.direct_secrets]
dev-box = [
  { secret = "GH_TOKEN", env = "GH_TOKEN" },
  { secret = "SSH_KEY", file = ".ssh/id_ed25519" },
]
laptop-vm = [{ secret = "GH_TOKEN", env = "GH_TOKEN" }]
```

`secret` names an existing Org Secret. `env` and `file` are optional and at
least one is required. File destinations are home-relative paths without `..`
components; environment names cannot be reserved or start with `INSTABOX_` or
`SSH_`. The table holds references only, never values. `direct_secrets` is
proposed config syntax; current readers do not consume it yet.

**Placement was chosen by experiment, not taste.** A `direct_secrets` field
written on a `[[accounts.<name>.machines]]` block is destroyed:
`rb_config_write_machine` buffers each declaration and, for the named machine,
drops the whole block and appends a fresh `name = "..."` on `add`. The
references therefore live in a sibling table keyed by machine, outside the
marked region, where they survive machine add, machine removal and an `auth`
account rewrite (all three verified against the real writers). One other shape
is rejected: `[[accounts.<name>.direct_secrets.<machine>]]` does not create a
per-machine entry — TOML attaches the key inside the *last array element*.

A key whose machine no longer exists is inert: nothing selects it, and the kit
reports it rather than deleting the operator's line.

Implementation work:

| Step | What |
|---|---|
| 3.1 | Read the per-machine `direct_secrets` table from `config.toml` and validate names and destinations before any API call |
| 3.2 | Send `directSecrets` on both InstaBox machine creation paths; do not send `envSecrets` with it |
| 3.3 | Reconcile existing machines with `PATCH /v1/machines/{id}/secrets`; direct references are replaced as a complete list, and `[]` clears them |
| 3.4 | Report selected names and delivery status from `GET /v1/machines/{id}/secrets`, without exposing values |
| 3.5 | Verify where `env` destinations are visible: InstaBox loads them in login shells, while the current script runner invokes `bash` without `-l`; resolve the execution path before promising hook access |
| 3.6 | Document that Direct Secrets place real values on the machine (tmpfs-backed file storage for file destinations), and remain subject to machine trust |

Do not implement proxy Secrets in this slice. The proxy only substitutes HTTPS
port 443 request headers; it cannot serve the kit's credentials used in
request bodies, plain HTTP/private-address calls, or request signing. Keep
plain create-time `env` for ordinary machine configuration. Do not add a
fallback from Direct Secrets to proxy or target-plane delivery.

Whether the operator can write values through a signed-in session on a
personal free workspace remains unverified. It does not block selection of
Secrets created through another authorized path. The InstaBox CLI is not
installed here, so the operator probe remains:

```sh
instabox login
instabox secrets set RB_PROBE --direct < /dev/null && instabox secrets rm RB_PROBE --yes
```

## Roadmap phases

Each phase is one commit and ends in a verifiable state. Phases 1 and 5 have
landed; phases 2, 3 and 4 are open.

### Phase 1 — the deploy pairs, and the uninstall unpairs

> **Landed.** `deploy.sh` runs the pairing phase after every host is deployed
> and takes `--no-pair`, `--pair-ttl` and `--pair-access`; `--uninstall` tears
> down the remote Tailscale Serve mapping as well as the local link. The
> design below is the record of what was built.


**Rule: `deploy.sh` is one command, and the T3 link is part of what it
installs.** ADR-004 already made the uninstall drop the local link; this
completes the pair so the two halves live in the same command.

Order inside `deploy.sh`:

```
… registry components install in file order …
  T3          (t3.sh: installs t3, writes t3code.service, enables it)
  PAIRING     (new: mint + link)
  PI          (pi, extensions, ext-deps)
  DOTFILES    (dotfiles-repo, dotfiles)
```

Pairing runs **after** T3 and **before** the Pi steps, because pairing needs
`t3 serve` to be up, and because a failed pair should not prevent the rest
of the stack from installing.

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

**Verify:** live on a fresh sandbox, one command leaves the environment in
`t3 environment list`.

### Phase 2 — `config.toml`: `[control]` retired, per-service namespaces

> **Open.** The config reader, the fallback chain, the `[control]`
> deprecation notice, `provider.sh` and `agent-routing.sh` reading config
> instead of hardcoded values, and the preflight checks are not implemented.


**Goal: one obvious home per product, and one flat table retired.**

```toml
[services.tailscale]
auth_key = "tskey-…"                 # fallback: [control].tailscale_auth_key

[services.magpie]
daemon_flags = "--web --lan"

[services.magpie.hub]                # the peer Magpie the fleet points at
enabled = true
url  = "http://100.94.91.88:3425"    # fallback: [control].magpie_gateway_url
key  = "sk-…"                        # fallback: [control].magpie_gateway_key
id   = "hub"                         # provider id on the remote
name = "remote-magpie"               # provider name on the remote
group = "router-coding"              # used as hub/group/<group>
agents = ["pi", "claude", "codex", "opencode", "dsh", "hermes"]

[services.magpie.s3]                 # magpie's native sync
enabled = true
bucket = "magpie-sync"
endpoint = "https://<account>.r2.cloudflarestorage.com"
region = "auto"
path_style = true
access_key_id = "…"
secret_access_key = "…"
passphrase = "…"                     # same on the control machine and every VM
sections = ["library"]               # library | providers | keys | agents | …
follow = true
auto_minutes = 15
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
  except where a *feature* has one (hub, s3). The registry
  (`lib/components.tsv`) remains the only list of what exists.
- **The table names match the product**, not the provider instance:
  `services.magpie.hub`, not `services.magpie.remote-magpie`. The provider
  *name* is a value inside it (`name = "remote-magpie"`).
- **`s3` is named after the backend**, not the word "sync", because
  `magpie sync` already means "refresh the model catalog", and because
  Magpie also offers WebDAV and GitHub backends with different fields.

**Verify:** an existing config with only `[control]` deploys identically; a
config with `[services.magpie.hub]` deploys with the new values.

### Phase 3 — Magpie native sync replaces the hand-written Magpie config

> **Open.** No `magpie-sync` component exists in `lib/components.tsv`, and
> `magpie provider add remote-magpie` plus the six hardcoded
> `magpie <agent> hub/group/router-coding` calls are still in place.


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
- `sections = ["providers", "keys", "agents", "library"]` → the VM becomes a
  *replica*: every cloud API key is replicated to every VM (sealed with the
  passphrase, but replicated), the local `hub` provider becomes
  unnecessary, and `agent-routing` and `provider` can be **deleted**.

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

**Verify:** live on a pilot VM, the library is present and the hub still
routes.

### Phase 4 — decide the replication model

Pilot `sections = ["providers","keys","agents","library"]` on one VM. If the
bindings resolve, delete the `agent-routing` and `provider` components and
retire the hub. If they do not, keep the hub and document why. This is the
second half of Phase 3: Phase 3 ships `sections = ["library"]` first, and the
pilot decides whether the hub can be retired.

### Phase 5 — `delete.sh`: the third lifecycle command

> **Landed.** `delete.sh` is in the tree: it runs the uninstall first and
> then destroys the sandbox, refuses a bare invocation, and has no fleet
> default. The design below is the record of what was built.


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

## Sequencing

> **Reconciled against the implementation on 2026-11-15.** 1a is already
> implemented on `feat/remote-agent-bootstrap-minimal` (`lib/config.sh`,
> `lib/markedfile.sh`, `lib/sshconfig.sh`, `lib/accounts.sh`,
> `lib/preflight.sh`). The remaining sequence is below.

```
1a (centralized config) ──► 3 (Direct Secrets selection)
2b.2a (tags) ──► 2b (hooks) ──► 2c (parity)      [blocked on 2a]
```

**2a is not scheduled** (2026-11-16), so the hook sequence is blocked rather
than ordered. 2b and 2c consume the target plane, and the implementation has
the schema and the staging helper but no code that reads `[target]`
(ADR-008 §Reconciliation finding 1). ADR-008 records that deferring the
target plane leaves the hook runner unimplemented with it. When 2a is
scheduled, 2b.2a and 2b are ordered commits in one PR, not separate releases:
env delivery with no consumer is dead weight, and hooks with nothing to
deliver cannot demonstrate the mechanism.

Slice 3 does not depend on 2a: Direct Secrets are an InstaBox capability, and
the kit's selection path uses the ordinary machine API key.

ADR-009 is one change, not two. It shares the marker and
atomic-write machinery, and splitting them would write that machinery twice.

The roadmap phases interleave with these work items. Phases 1 and 5 have
landed. Phases 2 (`[services.*]`) and 3 (Magpie sync) are open and
independent of the hooks sequence; Phase 4 is decided by the Phase 3 pilot.
2a remains unscheduled, so 2b and 2c stay blocked.

## Non-goals / constraints

- No `~/.ssh` read, write, or migration. The kit redirects ssh away from it;
  the operator moves their own keys.
- No Vault client, no session auth, no device-code login.
- No new dependency and no new file format. Registries are TSV read by shell.
- No `rb` dispatcher, no `remove-deploy.sh`, no new entrypoint (ADR-004).
- No Secret values in git or `config.toml`. The config names existing Org
  Secrets and their destinations; operators create and rotate values outside
  the kit. Target-plane values live in `[target]`.
- No opt-out flags on a deploy (ADR-003).
- No `[services.*]`-as-a-component-registry. `lib/components.tsv` stays the
  single list of what exists and what status reports (ADR-003 parity).
- No forced migration. `[control]` keeps working until the user moves it.
- No secret material in output, logs, or committed files.
- The pairing code and the S3 secret never travel on a command line (ADR-007).
- One command per host stays the contract (ADR-001).

## Open questions

1. **Live test target.** The free plan allows one machine per workspace, and
   both workspaces were empty as of 2026-11-14 — the machine this kit was
   developed against (`instabox-dan-tyongsheng`) was deleted, and its
   snapshots survived it. Slice 2 verification means creating a sandbox.
   Slice 1 needs no target. Needs an explicit decision.
2. **Overview width.** A sixth group column, or fold hooks into `dotfiles`.
   Decided by ADR-008 decision 6: the sixth column.
3. **Duplicate machine name.** The server's status code for two machines with
   one name in one workspace is unverified (free plan is 1/1). The local check
   does not depend on it.
4. **Managed block ordering.** Bottom of `ssh_config`, so an operator block
   naming the same machine keeps ssh's first-match-wins priority.
5. **Key migration hint.** Printed by `deploy.sh`, or only by `status.sh`.
6. **Personal free-workspace value writes.** Whether a signed-in session can
   create Org Secrets remains unverified; see work item 3. This does not block
   selection of already-existing Secrets.
7. ~~**`[[machines]]` adoption.**~~ Resolved by ADR-011 decision 2: a
   machine's account is discovered from the API, so a console-created
   sandbox needs no entry and no "adopt" command. Declarations are optional
   pins/intent only.
8. **`[[accounts.<name>.machines]]` shape.** Does it carry `--vcpus`,
   `--mem-mib`, `--template`? It would let a whole environment be declared
   once — and it makes the file the authority for machine shape, which is a
   bigger claim than membership.
9. **`config.toml` migration scope.** Does `scripts/migrate-config.sh` also
   import existing `ssh.d/*.conf` entries into `[[accounts.<name>.machines]]`,
   or is that a separate step?
10. **Pairing failure.** Should `deploy.sh` fail when pairing fails, or warn
    and continue? *Answered by the implementation: a failed pairing counts
    the host as failed and the deploy exits non-zero.*
11. **Pairing code storage.** Should the pairing code be stored anywhere so a
    later `t3 environment list` can be reconciled without the remote?
    *Unresolved.*
12. **`magpie s3` on a headless VM.** Does it need the `--lan` daemon flavour,
    or does the sync need the full app? *Unresolved — test in Phase 3.*

## Decision record

- **2026-05-29** — capture the extended `status.sh` plan. Landed as ADR-003
  and ADR-005.
- **2026-11-14** — the local configuration layout, the accounts and secrets
  slices, and the lifecycle hooks become the work in front of the kit. ADR-006
  records the two-file layout and is superseded by ADR-009; ADR-007 records
  the secret-delivery options; ADR-008 proposes lifecycle hooks.
- **2026-11-15** — hooks move into `config.toml` as `[[hooks]]` with scripts in
  the config directory, operator-controlled and never repo-controlled (ADR-008).
  Placement of the declaration is decided by experiment: it goes outside the
  managed region because `rb_config_write_account` and `rb_config_write_machine`
  preserve `[[hooks]]` and machine `tags`.
- **2026-11-15** — reconcile the plan against
  `feat/remote-agent-bootstrap-minimal` (HEAD `33d5cd4`): three documentation
  conflicts and no code conflicts. Slice 1a is already implemented there.
- **2026-11-15** — the deploy pairs and the uninstall unpairs, in one command
  pair; `config.toml` gains per-service namespaces and retires `[control]`;
  Magpie's native sync is adopted for the library first and the replication
  model is decided by a pilot, not an assumption.
- **2026-11-16** — `delete.sh` destroys the sandbox and runs the uninstall
  implicitly first, in that order; its guard mirrors `uninstall.sh` (no fleet
  default) because deleting a disk is irreversible.
- **2026-11-16** — the target plane is not built: no `[target]` credential
  delivery, and the former `[target]` → create-time `env` proposal is
  withdrawn. Direct Secrets are selected, not delivered.
- **2026-11-18** — merge the two plans into this file. Phases 1 and 5 are
  recorded as landed; phases 2, 3 and 4 stay open; work items 2a, 2b and 2c
  stay blocked on the unscheduled target plane; work item 3 keeps the Direct
  Secrets selection and drops the duplicate section the other plan carried.

## Superseded: the extended status-reporting plan

> Retained for the record; it landed as ADR-003 and ADR-005 and is otherwise in
> the git history.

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

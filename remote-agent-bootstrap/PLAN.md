# PLAN: Centralized configuration and the secrets/hooks rollout

> **Status: active (2026-11-14).** This plan supersedes the previous
> `status.sh` reporting plan, which landed as ADR-005 and ADR-003 and is kept
> in the history. The work now in front of us is the local configuration
> layout, the accounts and secrets slices, and the lifecycle hooks.

## Goal

Make the control machine's configuration **one file a human fills in**, that the
kit can also work in, without the kit needing a second mechanism for the same
purpose, and without the kit ever reading or writing `~/.ssh`.

Outcomes, in priority order:

1. **One file the operator edits.** `~/.config/remote-agent-bootstrap/config.toml`
   holds every account, every credential and the declared fleet.
   `config.env`, `target.env`, `ssh.d/` and `vms.txt` go away.
2. **One SSH config file.** Every host — the operator's and the kit's — lives
   in `~/.config/remote-agent-bootstrap/ssh_config`, in OpenSSH's own format.
   The operator's personal hosts stay there; the kit's blocks are generated.
3. **Three files in the config directory.** `config.toml`, `ssh_config`,
   `ssh_known_hosts`. Nothing else.
4. **One account mechanism.** `--account` selects a key on every entrypoint,
   without a second config format and without a prefix convention.
5. **Secrets that reach targets.** A value the operator declares lands where
   the target can use it, over both transports, with its exposure stated.
6. **Hooks that are visible.** A post-deploy hook runs when its inputs change,
   retries when it fails, and is reported by `status.sh`.

## Baseline (2026-11-14)

What is true today, verified in the code:

| Fact | Evidence |
|---|---|
| `--all` reads `ssh_config` only, and never follows its `Include` line | `deploy.sh:129-145`, `status.sh:189-205`, `t3-pair.sh:102-118`, `t3-unpair.sh:97-113` |
| Managed InstaBox hosts live in `ssh.d/<name>.conf` and are invisible to `--all` | no `ssh.d` reference in any of the four scripts except `deploy.sh:343` |
| `vms.txt` is read first when present and shadows `ssh_config`, but is never written | no `> "$VMS_FILE"` in the tree |
| A managed SSH entry is replaced whole on every token rotation | `providers/instabox.sh:184`, `cat > "$path"` |
| `refresh_known_host` finds its host by taking the *first* `HostName` in the file | `providers/instabox.sh:216-218` — wrong for a multi-host file |
| `~/.ssh` is never written, but `~/.ssh/known_hosts` and `~/.ssh/id_*` are still *read* for hand-written hosts | `ssh -G` shows the defaults; only `ssh.d/*.conf` sets `UserKnownHostsFile` |
| The four entrypoints each carry their own copy of the discovery logic | four near-identical `load_targets` bodies |
| `config.env` is sourced with `set -a`, so every value in it is exported into every child | `deploy.sh:77`, `status.sh:61` |

The last row is why the target plane must never be sourced into the control
machine's environment. Splitting the file was a mitigation; ADR-009 removes
the `set -a` itself, so the split becomes structure rather than convention.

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

### 2a. Target-plane env

> **Reconciled against the implementation on 2026-11-15.** The target plane
> does not exist on `feat/remote-agent-bootstrap-minimal`: `[target]` is
> documented in `lib/config.sh:17` and promised in `deploy.sh:106`, but the
> only production `rb_config_get` call reads `control` (`deploy.sh:129`), and
> `GH_TOKEN` appears in production code nowhere. This slice is therefore the
> whole of the target plane, not a completion of it. The `stage_secret`
> helper (`deploy.sh:289`) already does the 0600 staging correctly.

| Step | What |
|---|---|
| 2a.1 | `providers/instabox.sh create --env-file FILE` maps `KEY=value` into the create body's `env` object |
| 2a.2 | `deploy.sh` loads `[target]` explicitly (never `set -a`) and stages it to SSH targets with `umask 077` |
| 2a.3 | `scripts/teardown.sh` removes the staged file |

**Verification.** Local: `bash -n`, `./deploy.sh --dry-run`. Live: a value
appears in `GET /v1/machines/{id}` `envNames` and in no log; on SSH, the staged
file is 0600.

### 2b. Lifecycle hooks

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

### 3. Org Secrets — blocked

`PUT /v1/orgs/{id}/secrets/{name}` answers `403 missing_scope`,
`requiredScopes:["workspace:admin"]`, and a personal workspace's key can
never carry that scope. Whether a signed-in session may is untested, and one
command settles it:

```sh
instabox login
instabox secrets set RB_PROBE --direct < /dev/null && instabox secrets rm RB_PROBE --yes
```

If yes, the operator sets values once and the kit only selects. If no, slice 3
is deleted, not deferred.

## Sequencing

> **Reconciled against the implementation on 2026-11-15.** 1a is already
> implemented on `feat/remote-agent-bootstrap-minimal` (`lib/config.sh`,
> `lib/markedfile.sh`, `lib/sshconfig.sh`, `lib/accounts.sh`,
> `lib/preflight.sh`). The remaining sequence is below.

```
1a (centralized config) ──► 2a (target plane) ──► 2b.2a (tags) ──► 2b (hooks) ──► 2c (parity)
3 (org secrets, blocked) ──┘
```

1a comes first because 2a's staging reads the target plane, and the target
plane now lives in `config.toml`. 2a and 2b are ordered commits in one PR, not
separate releases: env delivery with no consumer is dead weight, and hooks with
nothing to deliver cannot demonstrate the mechanism.

**2a is the target plane itself, not a completion of it.** The implementation
has the schema and the staging helper but no code that reads `[target]`
(ADR-008 §Reconciliation finding 1). Building 2a first is what makes 2b
possible at all.

ADR-009 is one change, not two. It shares the marker and
atomic-write machinery, and splitting them would write that machinery twice.

## Non-goals / constraints

- No `~/.ssh` read, write, or migration. The kit redirects ssh away from it;
  the operator moves their own keys.
- No Vault client, no session auth, no device-code login.
- No new dependency and no new file format. Registries are TSV read by shell.
- No `rb` dispatcher, no `remove-deploy.sh`, no new entrypoint (ADR-004).
- No secrets in git. The provisioning specification names values; the values
  live in `target.env`.
- No opt-out flags on a deploy (ADR-003).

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
6. **Slice 3 session question.** See work item 3.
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

## Decision record

- **2026-05-29** — capture the extended `status.sh` plan. Landed as ADR-003
  and ADR-005.
- **2026-11-14** — configuration unification decided: one SSH config file,
  marked blocks, atomic writes, `~/.ssh` untouched (ADR-009). `ssh.d/` and
  `vms.txt` are removed. Accounts, secrets and hooks recorded as ADR-006,
  ADR-007 and the SPEC.
- **2026-11-15** — lifecycle hooks decided (ADR-008). Declarations in
  `config.toml` as `[[hooks]]`; scripts in `hooks/` next to the config, never
  in a repo; target selection by `tags` on machine declarations, which amends
  ADR-006 decision 2's refusal of per-account hook overrides.
- **2026-11-15** — ADR-008 reconciled against
  `feat/remote-agent-bootstrap-minimal` (HEAD `33d5cd4`). Three findings
  change the plan: the target plane does not exist in the implementation, the
  account key name is now `api_key` (ADR-012), and the two branches merge with
  three documentation conflicts and no code conflicts.

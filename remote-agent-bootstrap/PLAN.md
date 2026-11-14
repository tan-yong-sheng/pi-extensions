# PLAN: Configuration unification and the secrets/hooks rollout

> **Status: active (2026-11-14).** This plan supersedes the previous
> `status.sh` reporting plan, which landed as ADR-005 and ADR-003 and is kept
> in the history. The work now in front of us is the local configuration
> layout, the accounts and secrets slices, and the lifecycle hooks.

## Goal

Make the control machine's configuration one set of files that a human and the
kit can both work in, without the kit needing a second mechanism for the same
purpose, and without the kit ever reading or writing `~/.ssh`.

Outcomes, in priority order:

1. **One SSH config file.** Every host — the operator's and the kit's — lives
   in `~/.config/remote-agent-bootstrap/ssh_config`. `ssh.d/` and `vms.txt`
   go away.
2. **Four files in the config directory.** `config.env`, `target.env`,
   `ssh_config`, `ssh_known_hosts`. Nothing else.
3. **One account mechanism.** `--account` selects a key on every entrypoint,
   without a second config format.
4. **Secrets that reach targets.** A value the operator declares lands where
   the target can use it, over both transports, with its exposure stated.
5. **Hooks that are visible.** A post-deploy hook runs when its inputs change,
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

The last row is why `config.env` and `target.env` are two files and not one:
a target's credential must not enter the control machine's environment.

## Decisions

| Decision | Where |
|---|---|
| Two flat files split by plane; one format; one directory | `docs/ADR-006-local-config-and-accounts.md` |
| `--account` selects a key; the key selects the workspace; no `*_INSTABOX_ORG` | `docs/ADR-006-local-config-and-accounts.md` |
| Bare machine names, unique fleet-wide, with a local collision check | `docs/ADR-006-local-config-and-accounts.md` |
| No Vault; the target plane is the baseline; Org Secrets are operator-set and kit-selected | `docs/ADR-007-secret-delivery.md` |
| One SSH config file, marked blocks, atomic writes, `~/.ssh` untouched | `docs/ADR-009-single-ssh-config-file.md` |

## Work items

### 1a. Configuration unification (ADR-009)

The largest and the most delicate. It carries a breaking change for existing
setups, so it goes in its own PR.

| Step | What |
|---|---|
| 1a.1 | `lib/sshconfig.sh`: parse `ssh_config` into blocks; extract one block by name; replace one block by name; write atomically (temp + rename); skip a byte-identical write |
| 1a.2 | Marking: every managed block carries `# remote-agent-bootstrap: managed — do not edit`; removal strips exactly those blocks |
| 1a.3 | The three top-level directives (`IdentityFile none`, `UserKnownHostsFile`, `GlobalKnownHostsFile`) written once, idempotently |
| 1a.4 | `write_ssh_entry` writes a managed block instead of a file; `remove_ssh_entry` removes the block; `refresh_known_host` finds its host by block, not by first match |
| 1a.5 | One `load_targets` in `lib/transport.sh`, reading `ssh_config` only; the four copies in the entrypoints are deleted |
| 1a.6 | `vms.txt` support removed from all four entrypoints; `ssh.d/` removed from `providers/instabox.sh` |
| 1a.7 | `ssh_config` unparseable → the kit stops, does not write, says which file; `.bak` kept before each write |
| 1a.8 | Migration: `ssh.d/*.conf` blocks folded into `ssh_config` on first run; `ssh_config.bak` written before the migration |
| 1a.9 | `README.md`, `GUIDE.md`, `PLAN.md` updated; upgrade notes for the `IdentityFile none` break |

**Verification.** `bash -n` on every touched script; `./scripts/check-components.sh`;
a fixture `ssh_config` with three blocks and two managed ones, asserting that
rotating one token leaves the other four blocks byte-identical; that `delete`
removes exactly one managed block; that `--all` lists both kinds of host;
that an unparseable `ssh_config` is refused rather than overwritten.

### 1b. Accounts (ADR-006)

| Step | What |
|---|---|
| 1b.1 | `lib/api.sh`: `ib_api_key` resolves `<ACCOUNT>_INSTABOX_API_KEY`, falls back to `INSTABOX_API_KEY` with a warning, returns 1 when neither is set |
| 1b.2 | `ib_require_key` names the variable it wanted |
| 1b.3 | `--account` on `providers/instabox.sh`, `deploy.sh`, `status.sh`, `t3-pair.sh`, `t3-unpair.sh`; default from `INSTABOX_ACCOUNT` in `config.env` |
| 1b.4 | `auth --account` writes the prefixed key and prints the workspace it reached (`id`, `name`, `personal`, `tier`, `role`) |
| 1b.5 | The collision check moves to the managed blocks of `ssh_config` (§3.3 of the SPEC) |

**Verification.** `bash -n`; the resolver exercised under `set -u` for
`work` → `WORK_INSTABOX_API_KEY`, `work-with-dash` →
`WORK_WITH_DASH_INSTABOX_API_KEY`, a missing prefixed key, and no key at all;
live `auth --account work` against `https://api.instabox.sh`; `list --account work`.

### 2a. Target-plane env

| Step | What |
|---|---|
| 2a.1 | `providers/instabox.sh create --env-file FILE` maps `KEY=value` into the create body's `env` object |
| 2a.2 | `deploy.sh` loads `target.env` explicitly (never `set -a`) and stages it to SSH targets with `umask 077` |
| 2a.3 | `scripts/uninstall.sh` removes the staged file |

**Verification.** Local: `bash -n`, `./deploy.sh --dry-run`. Live: a value
appears in `GET /v1/machines/{id}` `envNames` and in no log; on SSH, the staged
file is 0600.

### 2b. Lifecycle hooks

| Step | What |
|---|---|
| 2b.1 | `provision/hooks.tsv` registry, mirroring `lib/components.tsv` |
| 2b.2 | The runner: declared values staged to a 0600 file, run with `env -i` plus that file; digest marker on the target at `~/.cache/remote-agent-bootstrap/hooks/<id>.sha256`, written only on exit 0 |
| 2b.3 | Exit codes: 0 all good, 1 a target or a `required=true` hook failed, 2 every target deployed but a `required=false` hook failed |
| 2b.4 | `provision/hooks/gh-auth.sh` — the one worked hook, which needs `gh` and so fails until something installs it. That is the intended seam |

**Verification.** Local: `bash -n`, `check-components.sh`, dry run. Live:
second deploy does not re-run an unchanged hook; rotating a value re-runs it;
a failing hook is retried on the next deploy; `required=false` gives exit 2.

### 2c. Parity and reporting

| Step | What |
|---|---|
| 2c.1 | `lib/components.tsv` gains an `inspect` row for hooks |
| 2c.2 | `scripts/probe.sh` gains a `hooks` mode: `hook=<id>:<state>:<rc>`, state `ok|stale|failed|never` |
| 2c.3 | `status.sh` gains a `hooks` drill-down: `HOST | HOOK | EVENT | REQUIRED | STATE | RC | WHEN` |
| 2c.4 | `scripts/check-components.sh` gains one rule: every `provision/hooks/*.sh` is named by `hooks.tsv`, and every row's script exists |

**Open.** The overview gains a sixth column, `HOOKS`. ADR-005 says one column
per group, so adding the group adds the column; folding it into `dotfiles`
keeps five columns and loses a dimension. Flagged in the SPEC §8, not decided.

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

```
1a (config unification)  ──┐
1b (accounts)             ──┼──► 2a (target env) ──► 2b (hooks) ──► 2c (parity)
3 (org secrets, blocked) ──┘
```

1a comes first because 1b's collision check and 2a's staging both read
`ssh_config`. 2a and 2b are ordered commits in one PR, not separate releases:
env delivery with no consumer is dead weight, and hooks with nothing to
deliver cannot demonstrate the mechanism.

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

1. **Live test target.** The free plan is one machine and it exists
   (`tanyongshengdotcom`, suspended). Slice 2 verification means reconfiguring
   or deleting it. Slice 1 needs no target. Needs an explicit decision.
2. **Overview width.** A sixth group column, or fold hooks into `dotfiles`.
3. **Duplicate machine name.** The server's status code for two machines with
   one name in one workspace is unverified (free plan is 1/1). The local check
   does not depend on it.
4. **Managed block ordering.** Bottom of `ssh_config`, so an operator block
   naming the same machine keeps ssh's first-match-wins priority.
5. **Key migration hint.** Printed by `deploy.sh`, or only by `status.sh`.
6. **Slice 3 session question.** See work item 3.

## Decision record

- **2026-05-29** — capture the extended `status.sh` plan. Landed as ADR-003
  and ADR-005.
- **2026-11-14** — configuration unification decided: one SSH config file,
  marked blocks, atomic writes, `~/.ssh` untouched (ADR-009). `ssh.d/` and
  `vms.txt` are removed. Accounts, secrets and hooks recorded as ADR-006,
  ADR-007 and the SPEC.

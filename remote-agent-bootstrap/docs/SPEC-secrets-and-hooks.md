# SPEC: Accounts, Direct Secrets selection, and lifecycle hooks

Status: Draft for review, revision 5 (2026-11-18)
Decisions: `docs/ADR-006-local-config-and-accounts.md`,
`docs/ADR-007-secret-delivery.md`,
`docs/ADR-008-lifecycle-hooks.md`,
`docs/ADR-009-configuration-layout.md`,
`docs/ADR-016-direct-secrets.md`.
Scope: `remote-agent-bootstrap/` in this repository.

This SPEC absorbs the proposal reviewed in session on 2026-11-14 ("R1–R9"), which
lives only in that conversation. Where this SPEC and the proposal disagree, this
SPEC wins and the reason is recorded in §7.

Revision 2 folds in the configuration unification decided on 2026-11-14:
`ssh.d/<name>.conf` is gone, and every host — the operator's and the kit's —
lives in `ssh_config` as marked blocks. See §3.5 and ADR-009.

Revision 3 folds in the centralization decided on 2026-11-14: `config.env`,
`target.env` and `ssh.d/` are gone, and the operator fills in exactly one
file, `config.toml`. See §3.7 and ADR-009.

Revision 4 folds in the hook surface decided on 2026-11-15. ADR-008 is no
longer blocked: hooks are declared in `config.toml` as a `[[hooks]]` array,
their scripts live in `~/.config/remote-agent-bootstrap/hooks/` next to the
config and outside any git repository, and target selection is by machine
`tags` rather than by hardcoded name lists. §4.2, §4.3 and §4.4 are
superseded by that ADR; the reasoning below is kept because it explains what
the change was reacting to.

Revision 5 (2026-11-18) reconciles this SPEC with the 2026-11-16 decision
recorded in `PLAN.md` §2a. Target-plane credential delivery (2a) is **not
scheduled**: `[target]` has no production consumer, Direct Secrets are an
InstaBox capability and do not reach SSH hosts, and whether the kit should
deliver credentials to SSH hosts at all is a separate product question. Slice
2 (hooks) is therefore blocked on 2a rather than ordered before it, and slice
3 is Direct Secrets selection — the kit selects Secrets that already exist
and never stores or invents their values.

## 1. Goal

Give an operator a repeatable way to put the credentials a target needs where the
target can use them, and a way to run a small amount of scripted setup after a
deploy without those scripts turning into unaudited side effects.

Three outcomes, in priority order:

1. One InstaBox account is not the ceiling: `--account` selects a key, on every
   entrypoint, without a second config format.
2. A value the operator declares reaches the target and is visible to whatever
   needs it, with a stated exposure. (Direct Secrets reach InstaBox targets
   only; delivery to SSH hosts is the undecided question §4 records.)
3. A post-deploy hook runs when its inputs change, is retried when it fails, and
   is visible in `status.sh` instead of being a silent step. (Blocked on the
   delivery path above — see §4.)

## 2. Constraints this SPEC works under

- `lib/api.sh` keeps exactly one auth mode: `X-API-Key`. No session, no Vault
  (ADR-007).
- `deploy.sh` carries no provider branch. Anything provider-shaped goes behind
  `lib/transport.sh` (ADR-002).
- A deploy installs every registered component; there are no opt-out flags
  (ADR-003, ADR-005, `scripts/check-components.sh` rule 8).
- Every deployed or reported component has a registry row and a probe mode
  (ADR-003). Hook state is reported, so hooks get an `inspect` row (§6).
- No new dependency, no new file format. Registries are TSV read by shell.

## 3. Slice 1 — accounts, config split, name collision

No target machine is needed to verify this slice.

### 3.1 Account resolution

*Superseded by §3.7 and §3.8: the key comes from
`[accounts.<name>].instabox_api_key` in `config.toml`, and there is no
fallback chain. This whole section describes the pre-centralization
behaviour.*

`lib/api.sh` — `ib_api_key` resolves the key from the selected account:

```sh
ib_api_key() {
  local var
  if [ -n "$IB_ACCOUNT" ]; then
    var="$(printf '%s' "$IB_ACCOUNT" | tr 'a-z-' 'A-Z_')_INSTABOX_API_KEY"
    if [ -n "${!var:-}" ]; then printf '%s' "${!var}"; return 0; fi
    echo "WARNING: $var is not set for --account $IB_ACCOUNT; falling back to INSTABOX_API_KEY." >&2
  fi
  [ -n "${INSTABOX_API_KEY:-}" ] || return 1
  printf '%s' "$INSTABOX_API_KEY"
}
```

Tested as written under `set -u`: `work` → `WORK_INSTABOX_API_KEY`;
`work-with-dash` → `WORK_WITH_DASH_INSTABOX_API_KEY`; a missing prefixed key
warns and falls back; no key at all returns 1.

- `IB_ACCOUNT` is set from `--account` by each entrypoint, defaulting to
  `${INSTABOX_ACCOUNT:-}` in `config.env` so one account can be the default.
- Lookup is case-folded to upper case for the variable name; the account string
  is otherwise unconstrained.
- The unprefixed key stays the fallback when the prefixed one is absent, with a
  warning on stderr: silently using the wrong account's key is worse than
  failing.
- `ib_require_key` names the variable it wanted, so a missing
  `WORK_INSTABOX_API_KEY` does not read as "INSTABOX_API_KEY is not set".

Entrypoints that gain `--account`: `providers/instabox.sh` (all verbs),
`deploy.sh`, `status.sh`, `t3-pair.sh`, `t3-unpair.sh`. All of them already
source `config.env`; none of them needs the org.

### 3.2 `auth --account`

*Superseded by §3.7 and §3.8: `auth` writes
`[accounts.<name>].instabox_api_key` in `config.toml`, replacing the value in
that one table. `--account` is required here, because `auth` is not about a
named machine. The verification-before-write behaviour below is unchanged.*

`providers/instabox.sh auth [<key>] [--account NAME]` writes
`<NAME>_INSTABOX_API_KEY` (or `INSTABOX_API_KEY`), replacing an existing line for
that variable only. It then prints the workspace the key reached:

```
Workspace: org_f32e…  tanyongshengdotcom@gmail.com  personal  free  admin
```

from `GET /v1/orgs` (exactly one workspace per key, verified live). `personal`
is recorded because ADR-007 depends on it.

### 3.3 Name collision

`write_ssh_entry` gains one line to its generated block:

```
# machine: m_agq5kt23g5twhj3zjdb4ifs3le
```

`cmd_create`, after the existing name-syntax check, refuses when `ssh_config`
holds a managed block for that name whose `# machine:` line names a different
ID:

```
ERROR: 'dev-box' already names a different machine in ssh_config.
       Delete it, or create this machine under another name.
```

A managed block without the marker (written by an older build) is treated as a
collision: overwriting an unknown machine's entry is exactly the failure this
check exists to prevent.

`PATCH /v1/machines/{id}` accepts `name`, so the repair is a rename; the SPEC adds
no `rename` verb in this slice.

### 3.4 Verification (slice 1)

```bash
for f in deploy.sh status.sh t3-pair.sh t3-unpair.sh providers/instabox.sh lib/*.sh; do
  bash -n "$f" || exit 1
done
./scripts/check-components.sh
./deploy.sh --help; ./status.sh --help; ./providers/instabox.sh --help
./deploy.sh --dry-run instabox:<name>          # no target change
```

Live, no machine created:

| Check | Expected |
|---|---|
| `providers/instabox.sh auth --account work <key>` | writes `WORK_INSTABOX_API_KEY`; prints workspace `personal`/`tier` |
| `providers/instabox.sh list` | one section per configured account; `--account work` narrows to that account |
| `--account nosuch` with no `NOSUCH_INSTABOX_API_KEY` | error naming the variable; no request made |
| `create --name <existing>` | refused by the local collision check, before any API call |

### 3.5 Rollback

Pure addition: deleting the prefixed key line restores single-account behaviour.
The `# machine:` comment is inert to ssh.

### 3.6 One SSH config file (ADR-009)

`ssh.d/<name>.conf` and `vms.txt` are removed. `ssh_config` holds every host:

- the operator's hand-written `Host` blocks, which the kit never rewrites;
- the kit's managed blocks, each under a
  `# remote-agent-bootstrap: managed — do not edit` marker.

The kit writes whole blocks, atomically (temp file, then rename), and scopes
every read and every write to a single `Host` block. A write whose bytes equal
the file's current bytes is skipped. A file that does not parse is never
overwritten. Before each write the current file is kept as `ssh_config.bak`.

The kit also writes three directives at the top of `ssh_config` so that
`~/.ssh` is never read: `IdentityFile none`, `UserKnownHostsFile` and
`GlobalKnownHostsFile`, both pointing at the kit's `ssh_known_hosts`.

This is a breaking change for an existing setup: a hand-written block that
relied on the default `~/.ssh/id_ed25519` must name its key explicitly after
the upgrade. The operator moves the keys; the kit never touches `~/.ssh`.

ADR-009 carries the full decision and its open questions. The three that touch
this SPEC are:

1. **Ordering.** Managed blocks go at the bottom of `ssh_config`, so an
   operator block that happens to name a managed machine keeps ssh's
   first-match-wins priority.
2. **Duplicate names.** An operator block and a managed block with the same
   `Host` name is legal; ssh takes the first. The collision check in §3.3 is
   about the machine ID, not about a duplicate name.
3. **Key migration.** The kit prints a hint when it finds a `Host` block with
   no `IdentityFile`, because the break is otherwise silent.

The discovery fix rides along: `--all` parses `ssh_config` for `Host` blocks
and nothing else, so the four scripts' separate copies of the discovery logic
become one, and managed hosts are finally visible to `--all`.

### 3.7 One centralized config file (ADR-009)

The operator fills in **exactly one** file:
`~/.config/remote-agent-bootstrap/config.toml`.

```toml
[accounts.work]
instabox_api_key = "ibk_..."

[[accounts.work.machines]]
name = "dev-box"

[accounts.personal]
instabox_api_key = "ibk_..."

[[accounts.personal.machines]]
name = "laptop-vm"

[control]
magpie_gateway_key = "sk-..."
magpie_gateway_url  = "http://100.94.91.88:3425"

[target]
GH_TOKEN = "ghp_..."
```

*Machine declarations nest under their account and are optional. Their
account's key is resolved by discovery, not read from the file — see §3.8.*

What this removes: `config.env`, `target.env`, `ssh.d/<name>.conf` and
`vms.txt`. What remains in the directory: `config.toml` (hand-edited),
`ssh_config` (the operator's hosts plus the kit's managed blocks, OpenSSH
format) and `ssh_known_hosts` (the kit's).

Four changes follow from the single file, and each one is ADR-009's decision:

1. **Accounts are tables, not variable prefixes.** `--account work` resolves
   `[accounts.work].instabox_api_key`. §3.1's `WORK_INSTABOX_API_KEY` lookup
   is superseded. ADR-011 decision 1 removes `[accounts.default]` and the
   `[control]`/`$INSTABOX_API_KEY` fallbacks: an account is resolved
   explicitly or the command fails, because a silent fallback is how the
   wrong workspace gets chosen.
2. **The file is parsed, never sourced.** `set -a; . "$CONFIG_FILE"` disappears
   from all five scripts. The control plane is exported deliberately
   (`config_export control`); the target plane is read as a value
   (`config_get target GH_TOKEN`) and never exported. This closes the leak §3.1
   and ADR-006 both named, at the mechanism rather than by file placement.
   `python3` ≥ 3.11 (`tomllib`) becomes a control-machine requirement.
3. **The kit edits marked regions.** `# remote-agent-bootstrap: managed — do
   not edit` … `# remote-agent-bootstrap: end` delimit what the kit owns.
   Within a region it replaces the whole text atomically (temp file, rename,
   0600 before any secret is written); outside one it never touches anything.
   It never declares `[accounts.<name>]` twice — TOML forbids it, and a
   duplicate is a parse error. `[[accounts.<name>.machines]]` entries may be
   appended in a separate region, because an array-of-tables accepts entries
   from several places.
4. **The fleet is declarative and optional.** `[[accounts.<name>.machines]]`
   records each machine's name under the account that owns it. It is a
   declaration of intent, not a cache: the InstaBox API stays authoritative
   for existence, the file for intended membership, and the kit reports the
   difference instead of silently creating or deleting to make them agree.
   `create` adds an entry, `delete` removes one. Omitting every declaration
   falls back to discovering hosts from `ssh_config`, and each host's account
   is resolved by discovery (ADR-011 decision 2).

`ssh_config` stays OpenSSH format and stays in
`~/.config/remote-agent-bootstrap/ssh_config`, never `~/.ssh`. The `ssh`
binary parses that file itself, and `ProxyJump`, `Match` and key defaults are
things TOML cannot express — the operator's personal hosts are exactly the
hosts that need them. ADR-009's markers, scoped reads and writes, atomic
replacement and never-overwrite-unparseable rules apply to it unchanged.

ADR-009 carries the full decision and its open questions. ADR-011 carries the
account-resolution amendment: no default account, machine accounts discovered
from the API, and declarations nested under their account.

### 3.8 Account resolution by discovery (ADR-011)

A machine's account is a fact the API knows, so the kit does not ask the
operator to declare it.

- **No default.** There is no `[accounts.default]`, no `[control].default_account`
  and no `$INSTABOX_API_KEY` fallback. An account is resolved explicitly or
  the command fails and names the accounts it searched.
- **Discovery.** For a named machine, the kit lists each configured account's
  machines (`GET /v1/machines` with that account's key) and uses the account
  whose list contains it. A machine two accounts both claim is an error, not
  a coin flip.
- **`--account` is an override, not a default.** For a named machine it
  overrides discovery and is checked against what that account can see. For
  a command that acts on an account but not on a named machine (`auth`,
  `create`, `snapshot*`) it is required. `list` is the exception: no
  `--account` lists every account; one narrows to that account.
- **Fleet mode resolves per host.** `deploy.sh` with no host, `status.sh
  --all` and `t3-unpair.sh --prune-dead` each resolve every host's account
  separately, so a fleet spanning two accounts deploys each host with its own
  key. The per-account machine list is cached for the duration of one
  command.
- **`providers/instabox.sh list` lists every account**, one section each. A
  key that fails prints its error and the command continues.

**Load-bearing assumption — verified live 2026-11-14.** ADR-006 confirmed
that a key's `GET /v1/orgs` returns exactly one workspace, and a second
independent pair of real keys confirmed it again. The remaining doubt was
whether `ib_list_machines` — documented as listing *"every sandbox in the
caller's orgs"*, plural — also lists machines from *other* workspaces.

Answered: **no.** With a live sandbox in one account, that account's key saw
it and the other account's key did not; the two lists were disjoint. Run
twice, independently, with cleanup verified (both accounts back to zero
machines). ADR-011 decision 2's discovery rule therefore stands.

## 4. Slice 2 — hooks (target-plane delivery not scheduled)

**2a is not scheduled.** The 2026-11-16 decision recorded in `PLAN.md` §2a
deferred target-plane credential delivery: `[target]` has no production
consumer today, Direct Secrets are an InstaBox capability and do not deliver
credentials to traditional SSH hosts, and whether the kit should deliver
credentials to SSH hosts at all is a separate product question. This section
keeps the design of 2a on the record; it is not a slice to build.

Slice 2 is the hook runner (2b) and reporting parity (2c). Both consume the
target plane, so both wait on the question 2a raises — ADR-008
§Reconciliation finding 1 records this as the largest gap between this
SPEC and the implementation, and states that deferring the target plane
leaves the hook runner unimplemented with it.

When it unblocks, 2b and 2c are ordered commits in one PR, not separate
releases: reporting with no runner to report on is meaningless.

> **Reconciled against the implementation on 2026-11-15.** The implementation
> branch `feat/remote-agent-bootstrap-minimal` (HEAD `33d5cd4`) has since
> landed `config.toml` parsing, `lib/markedfile.sh`, `lib/accounts.sh`,
> `lib/preflight.sh` and the ADR-012/013/014/015 decisions. Two findings
> change this slice:
>
> 1. **The target plane does not exist.** `[target]` is documented in
>    `lib/config.sh:17` and promised in `deploy.sh:106`, but the only
>    production `rb_config_get` call reads `control` (`deploy.sh:129`).
>    `GH_TOKEN` appears in production code nowhere. Slice 2a is therefore not
>    "finish what is started" — it is the whole of the target plane. One
>    part already works: `rb_config_get target KEY` reads `[target]` today
>    (verified against a fixture), so slice 2a adds the call site, not the
>    reader.
>
>    **Deferred, 2026-11-16.** `PLAN.md` records the decision not to build
>    target-plane credential delivery in this work. The gap is deferred, not
>    forgotten, and the hook runner stays unimplemented with it.
> 2. **The account key name moved.** `api_key` is now the current name and
>    `instabox_api_key` the legacy one (ADR-012, `lib/config.sh:174`).
>
> ADR-008 §Reconciliation carries the full findings and the resulting
> sequencing.

### 4.1 2a — `target.env` and create-time `env` (not scheduled)

> **Not scheduled, 2026-11-16.** See `PLAN.md` §2a: the kit adds no `[target]`
> call site and no delivery path in this work, and the design below is kept as
> the record of that decision. It also predates ADR-009's centralization —
> `target.env` is the separate file ADR-009 §3.7 removed in favour of one
> `config.toml` — so a future implementation would stage from `[target]`
> rather than from a file of its own.

Files: `~/.config/remote-agent-bootstrap/target.env` (0600, `KEY=value`),
`provision/` in git (names values by reference only, never values).

`providers/instabox.sh create` gains `--env-file FILE`, mapping `KEY=value` lines
into the create body's `env` object. `env` is fixed at create — the OpenAPI
`UpdateMachineRequest` has no `env` field (verified) — so this is not optional
polish, it is the only route.

`deploy.sh` reads `target.env` for SSH targets and stages it with
`umask 077` (the `stage_secret` path already exists, `deploy.sh:199-201`). It
does **not** use `set -a`, and it writes the same shape to both transports:

| Transport | Where the value lands | Who sees it |
|---|---|---|
| InstaBox | `env` on the machine, `/run/instabox/env/env` | login shells, every process they start |
| SSH | `$HOME/.config/remote-agent-bootstrap/target.env`, 0600 | the hook runner; shells only if the operator sources it |

`scripts/uninstall.sh` removes that file. The kit does not edit `~/.profile`:
ADR-004's surface rule says a config file the kit owns is the deliverable, not a
rewrite of the user's shell startup.

### 4.2 2b — the hook runner

*Blocked on 2a, 2026-11-16: the runner reads declared values from the target
plane, which is not built and not scheduled (§4.1). The design below is
unchanged and is not scheduled with it.*

*Superseded by ADR-008 (2026-11-15): declarations live in `config.toml` as a
`[[hooks]]` array rather than in a `provision/hooks.tsv` registry, and the
scripts live in `~/.config/remote-agent-bootstrap/hooks/` rather than
`provision/hooks/`. The runner's mechanics below are unchanged and are
restated in ADR-008 decisions 3, 4 and 5.*

Registry: `provision/hooks.tsv`, mirroring `lib/components.tsv`:

```
id|events|required|always|env|script|notes
gh-auth|after-deploy|false|false|GH_TOKEN|provision/hooks/gh-auth.sh|git over HTTPS uses gh's credential helper
```

- `events` is `after-deploy` in v1. `after-create` is deferred (§8) because
  `create` without `--bootstrap` does not deploy, and a hook needs the installed
  components.
- `env` lists the target-plane names the hook is given. A name that is absent
  from the target plane is a hook failure, not an empty string.
- The hook body runs on the target as a staged script, exactly like
  `scripts/*.sh`, so the transport seam is unchanged.
- The runner stages the declared values into a 0600 file and runs the hook with
  `env -i HOME=... PATH=...` plus a source of that file. Nothing from
  `config.env` reaches the target — that is already true today because neither
  transport forwards environment (`lib/ssh.sh:57-72`,
  `lib/instabox.sh:105-130`), and the SPEC keeps it true by construction.
- Run marker: `$HOME/.cache/remote-agent-bootstrap/hooks/<id>.sha256`, holding
  `sha256(script bytes || declared name=value lines)`. No value is written to
  the marker, only the digest.
  - written **only** on exit 0, so a failed hook is retried on the next deploy;
  - a rotated target-plane value changes the digest, so a rotation re-runs the
    hook even when the script is untouched;
  - `always=true` skips the comparison and its marker is not consulted.
- Exit codes: `deploy.sh` gains 2.
  - `0` all targets deployed, all hooks satisfied;
  - `1` a target failed, or a `required=true` hook failed on a reachable target;
  - `2` every target deployed, at least one `required=false` hook failed.
  Batch summary prints `N targets, F failed, W degraded`.
- Dry run prints the hooks it would run and their digest verdict; it runs nothing
  and writes no marker.

### 4.3 2c — one worked hook

*Blocked on 2a, 2026-11-16, like 2b: the worked hook is the consumer that
proves delivery, and there is no delivery path yet.*

*Superseded by ADR-008 (2026-11-15): the script is
`~/.config/remote-agent-bootstrap/hooks/gh-auth.sh` rather than
`provision/hooks/gh-auth.sh`. ADR-008 decision 1 records the location and
why the directory sits next to `config.toml` and outside any git repository.*

`provision/hooks/gh-auth.sh` with `env=GH_TOKEN` runs
`command -v gh >/dev/null && printf '%s\n' "$GH_TOKEN" | gh auth login --with-token`
then `gh auth setup-git`. It exists to prove the mechanism end to end, and it is
the reason `env` delivery has a consumer.

`gh` is not installed by the kit (`scripts/ext-deps.sh` covers only the
extension binary deps). The hook therefore fails, or is `required=false` and
reports `gh missing`, until a hook installs it. That is the intended seam.

### 4.4 Reporting (parity)

*Blocked on 2a, 2026-11-16, like 2b: there is nothing to report on until the
runner exists.*

`lib/components.tsv` gains an **inspect** row, not a deploy row:

```
hooks|HOOKS|hooks|hooks|inspect|-|Lifecycle hooks; last run, digest and exit per hook
```

- `scripts/probe.sh` gains mode `hooks` → `hook=<id>:<state>:<rc>` pairs, where
  state is `ok|stale|failed|never`.
- `status.sh` gains a `hooks` drill-down: `HOST | HOOK | EVENT | REQUIRED | STATE | RC | WHEN`.
- New group `hooks`. This widens the overview by one column
  (`TAILSCALE MAGPIE T3 PI DOTFILES HOOKS`). Widening is the ADR-005-consistent
  cost of a new group; the fallback, if the width is refused in review, is to
  fold the row into `dotfiles` and lose the column. Flagged, not decided.
  *Decided by ADR-008 decision 6: the sixth column.*

`scripts/check-components.sh` gains one rule: every declared hook's script
exists, and every script in `hooks/` is declared. Same
argument as ADR-003 — a hook nobody lists can never run, and a listed hook that
does not exist fails every deploy.

### 4.5 Verification (slice 2)

Local: `bash -n` on every touched script, `./scripts/check-components.sh`,
`./deploy.sh --dry-run <target>`.

Live (needs a target — see §8):

| Check | Expected |
|---|---|
| deploy with a target-plane value set (2a) | InstaBox: value in `GET /v1/machines/{id}` `envNames`, not in any log; SSH: file 0600 on the target |
| second deploy, no change | hook reports `ok`, is not re-run (`WHEN` unchanged) |
| rotate the hook's value | digest changes, hook re-runs |
| hook exits 1, `required=false` | deploy continues, exit 2, `status.sh hooks` shows `failed` |
| hook exits 1, `required=true` | deploy exit 1, target counted failed |
| hook exits 1 then 0 | first deploy writes no marker; second re-runs and writes one |
| `--uninstall` | hook marker, marker dir and staged target-plane values are removed |

### 4.6 Rollback

*Amended by ADR-008 (2026-11-15): the rollback is removing the `[[hooks]]`
entries from `config.toml` and the `hooks` row from the registry, plus
deleting the `hooks/` directory. The marker directory is a cache and is
removed by `--uninstall`.*

Remove the `hooks.tsv` rows and the registry row; the deploy stops running hooks
and `status.sh` stops reporting them. `--uninstall` already removes the marker
directory. No data loss: the marker is a cache.

## 5. Slice 3 — Org Secrets: Direct Secrets selection

Slice 3 selects Org Secrets that already exist and delivers them through
InstaBox's `directSecrets`. The kit stores only Secret names and delivery
destinations; values are created and rotated by the operator outside the kit.
The design, the config shape, the placement experiments and the implementation
steps are in `PLAN.md` §3; this section records what the SPEC settles about
scope. The decision this slice implements is recorded in
`docs/ADR-016-direct-secrets.md`.

Scope: `directSecrets` on `POST /v1/machines` and
`PATCH /v1/machines/{id}/secrets`, plus a `status.sh` line reporting selected
names and delivery status without values. Proxy Secrets are not in this slice:
the proxy only substitutes HTTPS port 443 request headers.

The blocker below constrains who may create values. It does not block the
selection this slice implements.

**Can a signed-in session write a Secret to a personal workspace?**
`PUT /v1/orgs/{id}/secrets/{name}` answers `403 missing_scope`,
`requiredScopes:["workspace:admin"]` with a personal workspace's API key, and the
hint says that key can never carry it. Whether a session may is untested. One
command settles it and does not need this SPEC:

```sh
instabox login
instabox secrets set RB_PROBE --direct < /dev/null && instabox secrets rm RB_PROBE --yes
```

If yes, the operator sets values once (signed in) and the kit only selects. If
no, slice 3 is deleted, not deferred, and ADR-007's tier 1 is unavailable on this
account by construction.

Not in scope: writing secret **values** from the kit, any Vault call, any
session auth, and any fallback from Direct Secrets to proxy or target-plane
delivery.

## 6. Files touched, by slice

| Slice | Files |
|---|---|
| 1 | `lib/api.sh`, `providers/instabox.sh`, `deploy.sh`, `status.sh`, `t3-pair.sh`, `t3-unpair.sh`, `README.md`, `GUIDE.md` |
| 1a | `lib/sshconfig.sh` (new, ADR-009: block-scoped read/write of `ssh_config`), `providers/instabox.sh`, `deploy.sh`, `status.sh`, `t3-pair.sh`, `t3-unpair.sh`, `README.md`, `GUIDE.md` |
| 1b | `lib/config.sh` (new, ADR-009: TOML read, marked-region write, `config_export`/`config_get`), `lib/markedfile.sh` (new, shared marker machinery for `config.toml` and `ssh_config`), `lib/api.sh`, `providers/instabox.sh`, `deploy.sh`, `status.sh`, `t3-pair.sh`, `t3-unpair.sh`, `scripts/migrate-config.sh` (new, one-shot `config.env` + `target.env` → `config.toml`), `README.md`, `GUIDE.md` |
| 2 | `config.toml` `[[hooks]]` array (new), `hooks/gh-auth.sh` (new), `deploy.sh`, `lib/components.tsv`, `scripts/probe.sh`, `status.sh`, `scripts/check-components.sh`, `scripts/uninstall.sh`, `docs/ADR-008`, `README.md`, `GUIDE.md` |
| 2a (not scheduled) | `providers/instabox.sh` (`--env-file`), `deploy.sh` (read `[target]`, stage a 0600 file), `scripts/uninstall.sh` |
| 3 | `config.toml` (`[accounts.<name>.direct_secrets]` table, new), `lib/api.sh`, `status.sh`, `providers/instabox.sh`, docs |

Slice 1a is the configuration unification of ADR-009. It is listed separately
because it touches the four entrypoints and the provider CLI, and because it
carries a breaking change for existing setups (§3.6) that slices 1 and 2 do
not.

Slice 1b is the centralization of ADR-009 (§3.7). It shares ADR-009's marker
and atomic-write machinery, which is why `lib/markedfile.sh` is listed once and
used by both. The two slices should land as one change: implementing 1a first
and 1b second would write the block-scoped read/write code twice, once for
`ssh_config` and once for `config.toml`.

## 7. Where this SPEC overrides the reviewed proposal

| Proposal | Here | Reason |
|---|---|---|
| Vault as the fleet-wide mechanism, "biggest open risk" | Deleted | `GET /v1/vault` → `403 permission_denied` with an API key. Verified live |
| Org Secrets via `POST …/secrets/import` as the tier-1 route | Values set by operator, kit selects only | `workspace:admin` is unavailable to a personal workspace's key. Verified live |
| `--account work` implies `--org $WORK_INSTABOX_ORG` | Dropped | A key reaches exactly one workspace; `GET /v1/orgs` returns one. Verified live |
| Three tiers with automatic fallback | Two mechanisms, declared per (secret, target) | A proxy failure appears inside the sandbox at request time; `deploy.sh` cannot observe it |
| `--hooks` opt-in flag | No flag; hooks run on every deploy and are reported | ADR-003/005 determinism; a flag makes hosts differ by argument |
| Composite `<account>__<name>` names | Bare names + local collision check | Per-account overrides are declined, so the prefix buys nothing |
| deploy exit 0/1/2 | Kept as 0/1/2 | 2 is unreachable in `deploy.sh` today (`deploy.sh:698` returns only `[ "$FAILED" -eq 0 ]`); `status.sh:173` already uses 2 for a usage error, so the meaning is per-script and documented in the help text |

## 8. Open questions and blockers

1. **Live test target.** The free plan is one machine and it exists
   (`tanyongshengdotcom`, suspended). Slice 2 verification means reconfiguring
   it or deleting it. Slice 1 needs no target. Needs an explicit decision.
2. **ADR-008 / hook surface.** This SPEC assumes hooks run on every deploy and
   are reported through an `inspect` registry row. If the operator prefers a
   `--hooks` flag, §4.2 and §4.4 change and ADR-008 records the exception.
   *Resolved by ADR-008 (2026-11-15): hooks run on every deploy, there is no
   flag, and they are reported through the `inspect` row.*
3. **Overview width.** A sixth group column. Fold into `dotfiles` if refused.
   *Decided by ADR-008 decision 6: the sixth column.*
4. **Duplicate machine name.** The server's status code for two machines with one
   name in one workspace is unverified (free plan is 1/1, so a create cannot
   run). The local check in §3.3 does not depend on it.
5. **Slice 3 session question.** See §5. It constrains who may create values,
   not whether the kit can select Secrets that exist.
6. **Managed block ordering.** ADR-009 open question 2: the kit puts managed
   blocks at the bottom of `ssh_config` so an operator block naming the same
   machine keeps ssh's first-match-wins priority. Decided here, but a reviewer
   may want it the other way.
7. **Key migration hint.** ADR-009 open question 1: the kit prints a hint when
   it finds a `Host` block with no `IdentityFile`. Not yet agreed whether the
   hint is printed once per deploy or only by `status.sh`.

## 9. Non-goals

- A Vault client, session auth, or device-code login in the kit.
- Writing Secret values from the kit.
- `after-create` hooks, per-target scoping of delivered values, hook ordering
  guarantees beyond `hooks.tsv` file order.
- Editing `~/.profile` or any other file the kit does not own.
- A `rename` verb; `PATCH` remains the only path.
- Reading, writing, or moving anything in `~/.ssh`. The kit redirects ssh away
  from it (ADR-009 decision 12); the operator migrates their own keys.
- Moving the operator's personal SSH hosts out of
  `~/.config/remote-agent-bootstrap/ssh_config` into `config.toml`. The `ssh`
  binary parses that file in OpenSSH's format, and `ProxyJump`, `Match` and key
  defaults are things TOML cannot express (ADR-009 decision 8).
- A system-wide `/etc/remote-agent-bootstrap/config.toml`. It would need a
  root-owned file a non-root operator cannot change, which is a different trust
  model than this kit has (ADR-009 decision 5).
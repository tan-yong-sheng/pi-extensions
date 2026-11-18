# ADR-008: Lifecycle hooks

## Status

Proposed (2026-11-15). No implementation yet. Reconciled against
`feat/remote-agent-bootstrap-minimal` on 2026-11-15; the reconciliation
findings are recorded in §Reconciliation and change decisions 1, 2, 3 and 6.

Amends ADR-006 decision 2, which declined per-account hook overrides. This ADR
introduces per-hook target selectors that supersede that decision.

## Context

A deploy installs the fleet: Magpie, T3, Pi, extensions, dotfiles. What happens
next depends on what the operator needs on each machine:

- `gh auth login` so `git push` works over HTTPS.
- `docker login` for image pulls on GPU hosts.
- A cleanup script that removes logs older than 30 days.
- A monitoring agent that only runs on production machines.

These are not components. A component is installed on every target (ADR-003,
ADR-005). These are **post-deploy actions** that:

1. Vary by target (not every machine needs Docker credentials).
2. Need secrets that the control machine holds but the target must use.
3. Must be visible in `status.sh` — a silent failure is worse than no action.
4. Should re-run when their inputs change, not on every deploy.

Three approaches were considered:

### 1. Per-target scripts in the repo

Put scripts under `remote-agent-bootstrap/scripts/per-target/<hostname>/`. The
deploy runs whatever it finds for each host.

**Rejected.** A script that lives in a git repo runs without explicit consent.
Cloning the repo gives the operator's fleet to whatever the repo contains.
DCG's precedent (`docs/configuration.md`) is explicit: auto-discovered config
may only tighten, never loosen. Executable scripts have no "tighten" analogue.

### 2. Inline scripts in `config.toml`

```toml
[[hooks]]
script = '''
#!/bin/bash
gh auth login --with-token <<< "$GH_TOKEN"
'''
```

**Rejected.** `config.toml` holds credentials (mode 0600, ADR-009 decision 4).
Executable content belongs in a separate file that can be reviewed, versioned,
and tested independently. An inline script is hard to lint, hard to test, and
mixes security levels in one file.

### 3. Scripts in a local `hooks/` directory, declared in `config.toml`

```toml
[[hooks]]
id = "gh-auth"
script = "hooks/gh-auth.sh"
env = ["GH_TOKEN"]
```

**Accepted.** The script lives outside any git repo, next to `config.toml`.
The declaration lives in `config.toml` alongside the credentials it needs.
The operator explicitly names each hook, so adding a new script requires an
explicit `[[hooks]]` entry. This matches DCG's "explicit consent" model.

## Decision

### 1. Hooks are declared in `config.toml`, scripts live in `hooks/`

```
~/.config/remote-agent-bootstrap/
├── config.toml           # credentials + hook declarations (0600)
├── ssh_config
├── ssh_known_hosts
└── hooks/                # hook scripts (0755, not in any repo)
    ├── gh-auth.sh
    └── docker-login.sh
```

The `[[hooks]]` array in `config.toml`:

```toml
# remote-agent-bootstrap: managed — do not edit
[accounts.work]
provider = "instabox"
api_key = "{{SECRET_work_key}}"

[[accounts.work.machines]]
name = "dev-box"
tags = ["linux", "gpu"]
# remote-agent-bootstrap: end

[[hooks]]
id = "gh-auth"                         # required, unique
event = "after-deploy"                 # required, only valid value in v1
script = "hooks/gh-auth.sh"            # required, relative to config dir
env = ["GH_TOKEN"]                     # optional, [target] values to inject
required = false                       # optional, default false
always = false                         # optional, default false
targets = { tags = ["gpu"] }           # optional, default all targets
```

The declaration sits **outside** the managed region. Both region writers
preserve it there (verified 2026-11-15 by running
`rb_config_write_account` and `rb_config_write_machine` against fixture
configs); the kit never writes `[[hooks]]`, so region membership buys
nothing, and outside the region survives any future change to the region
writers.

The `hooks/` directory is created by the operator. It is not populated by
cloning a repo. The kit never writes to it; it only executes what the operator
has placed there.

### 2. Target selectors control which machines run which hooks

The `targets` field selects machines. Three forms:

| Selector | Meaning |
|----------|---------|
| *(omitted)* | Run on all targets |
| `{ names = ["a", "b"] }` | Run only on named machines |
| `{ tags = ["gpu"] }` | Run on machines with that tag |
| `{ names = ["a"], tags = ["gpu"] }` | Union: named OR tagged |

Machine declarations gain an optional `tags` field:

```toml
[[accounts.work.machines]]
name = "dev-box"
tags = ["linux", "gpu"]

[[accounts.personal.machines]]
name = "laptop-vm"
tags = ["linux"]
```

Tags are strings. No nesting, no key-value pairs. A machine matches a tag
selector if it has at least one of the listed tags.

**This amends ADR-006 decision 2**, which declined per-account/per-host hook
overrides as "a naming tax for an unused capability." Tags are now used for
hook targeting, so the tax is paid.

*Reconciliation note (2026-11-15): the declaration is the primary fleet list
under ADR-014 decision 3, so the tags live where the deploy already looks for
machines. `providers/instabox.sh create` must therefore write the tags, not
only read them — `rb_config_write_machine` composes the declaration block as
text, so an added `tags = [...]` line rides along without a TOML writer.*

### 3. Hooks receive secrets through a 0600 staged file, never through exports

*Reconciliation note (2026-11-15): this decision depends on a target plane
that does not exist yet. `[target]` is documented in `lib/config.sh:17` and
promised in `deploy.sh:106`, but no production code reads it — the only
`rb_config_get` call in production is `deploy.sh:129`, which reads `control`.
See §Reconciliation finding 1. The staging mechanism itself is sound and
proven: `stage_secret` (`deploy.sh:289`) already writes a 0600 file over the
transport with the value in a temp file rather than a command line.*

The hook runner stages declared `env` values into a 0600 file on the target
and sources it in a clean environment:

```bash
env -i HOME="$HOME" PATH="$PATH" bash -c '
  set -a
  . /tmp/.hook-env-XXXX
  rm /tmp/.hook-env-XXXX
  /path/to/hooks/gh-auth.sh
'
```

- A value listed in `env` that is absent from `[target]` is a hook failure,
  not an empty string.
- Nothing from `[control]` reaches the target. The two-plane separation from
  ADR-006 and ADR-009 is preserved by the hook runner.
- The staged file is removed before the script runs, so a crashing hook does
  not leave secrets on disk.

### 4. Hooks are idempotent and re-run when inputs change

A run marker tracks what has already succeeded:

```
$HOME/.cache/remote-agent-bootstrap/hooks/<id>.sha256
  = sha256(script bytes || declared name=value lines)
```

- Written **only on exit 0**. A failed hook is retried on the next deploy.
- A rotated secret changes the digest, so a rotation re-runs the hook.
- `always = true` skips the comparison; the hook runs on every deploy.

The marker contains no secret values, only a digest. It is mode 0644 and
safe to include in `status.sh` output.

### 5. Exit codes and required vs. optional hooks

| Hook exit | `required` | Deploy result | `status.sh` shows |
|-----------|------------|---------------|-------------------|
| 0 | any | success | `ok` |
| non-zero | `false` | degraded (exit 2) | `failed` |
| non-zero | `true` | failure (exit 1) | `failed` |

`deploy.sh` gains exit code 2:

- `0` — all targets deployed, all hooks satisfied.
- `1` — a target failed, or a `required = true` hook failed.
- `2` — every target deployed, at least one `required = false` hook failed.

The summary line:

```
Deploy complete: 3 targets, 0 failed, 1 degraded
```

### 6. Visibility: hooks are reported, not silent

`status.sh` gains a `hooks` drill-down:

```
HOST     | HOOK         | EVENT        | REQUIRED | STATE  | RC | WHEN
dev-box  | gh-auth      | after-deploy | false    | ok     | 0  | 2026-11-15 14:32
dev-box  | docker-login | after-deploy | true     | ok     | 0  | 2026-11-15 14:32
laptop-vm| gh-auth      | after-deploy | false    | failed | 1  | 2026-11-15 14:33
```

`scripts/probe.sh` gains a `hooks` mode that returns `hook=<id>:<state>:<rc>`
triples, one per line, so `status.sh` can report them.

The `hooks` group adds one column to the overview:

```
HOST     | SSH | MAGPIE | T3 | PI | DOTFILES | HOOKS
dev-box  | ok  | ok     | ok | ok | ok       | 2/2
laptop-vm| ok  | ok     | ok | ok | ok       | 0/1 (failed)
```

### 7. Event scope: `after-deploy` only in v1

Only `event = "after-deploy"` is supported. Future events:

- `after-create` — runs after `providers/instabox.sh create` but before the
  first deploy. Blocked on: what components are available on a fresh machine?
- `before-destroy` — runs before `providers/instabox.sh delete`. Use case:
  export data, drain queues.

These are deferred. The hook runner supports the event field but rejects
unknown values.

### 8. Trust model: hooks are operator-controlled, never repo-controlled

The `hooks/` directory lives at `~/.config/remote-agent-bootstrap/hooks/`,
next to `config.toml`. It is **never** populated by cloning a repository.

If an operator wants to track hook scripts in git, they must:

1. Maintain a separate repo outside the bootstrap config.
2. Symlink or copy scripts into `hooks/`.
3. Add explicit `[[hooks]]` entries in `config.toml`.

This matches DCG's trust boundary: auto-discovered repo config may only
tighten policy, never add executable content. A hook is by definition
"run this program," so it requires explicit operator consent.

## Consequences

### New files

| File | Mode | Purpose |
|------|------|---------|
| `~/.config/remote-agent-bootstrap/hooks/` | 0700 | Hook scripts |
| `~/.cache/remote-agent-bootstrap/hooks/` | 0755 | Run markers (digests) |

### Modified files

| File | Change |
|------|--------|
| `config.toml` | Add `[[hooks]]` array; add `tags` to machine declarations |
| `deploy.sh` | Run hooks after component installation; exit codes 0/1/2 |
| `status.sh` | Add `hooks` drill-down and overview column |
| `scripts/probe.sh` | Add `hooks` mode |
| `lib/components.tsv` | Add `hooks` row with `kind = inspect` |
| `providers/instabox.sh` | Write `tags` on the machine declaration (`rb_config_write_machine`) |
| `scripts/teardown.sh` | Remove `~/.cache/remote-agent-bootstrap/` (the hook markers) |

### Backward compatibility

- Existing `config.toml` without `[[hooks]]` continues to work. No hooks run.
- The `tags` field on machine declarations is optional. Untagged machines
  match only `targets = { names = [...] }` or the implicit "all targets."
- `deploy.sh` exit code behavior: previously only 0/1. Now 0/1/2. Scripts
  that checked `$? -eq 0` still work; scripts that treated non-zero as
  failure should check `$? -eq 2` for the degraded case.

### Dependencies

- `sha256sum` or `shasum -a 256` on the target for digest computation.

  *Reconciliation note (2026-11-15): this is not a new requirement, but the
  existing one is unchecked. `scripts/probe.sh:149` calls `sha256sum`
  directly, so a host without coreutils gets an empty digest and a silent
  comparison failure. The hook runner must not repeat that: it must check
  for the tool and report the hook as failed when it is missing, because a
  hook that cannot be digest-checked will re-run on every deploy.*

- A working `[target]` plane. See §Reconciliation finding 1 — it does not
  exist yet, and this ADR does not build it.

## Open questions

1. **Hook ordering.** `[[hooks]]` entries run in file order. No explicit
   `depends_on` or `priority` field. Sufficient for v1; revisit if ordering
   conflicts arise.

2. **Parallel hook execution.** Hooks run serially per target. Parallel
   execution could speed up large fleets but complicates error reporting
   and the digest semantics. Deferred.

3. **Hook timeout.** No explicit timeout in v1. A hanging hook blocks the
   deploy. Future: `timeout_seconds` field with a default (300s?).

   *Reconciliation note (2026-11-15): this is now the highest-risk open
   question. A hook runs on the target over the transport, and the transport
   has no per-command timeout of its own — `transport_run_script` stages the
   script and waits. A hook that blocks forever blocks the deploy forever.
   The timeout should be decided together with the runner, not after it.*

4. **`after-create` event.** Blocked on the question of what is available
   on a freshly created machine. The deploy installs components, so an
   `after-create` hook runs before they exist. That may be useless or may
   require a separate "bootstrap" phase.

5. **Where the target plane is built.** ADR-007 governs secret delivery and
   is unimplemented. This ADR needs `[target]` values to reach the target.
   Options: build the target plane as part of this ADR's implementation
   (it is small — a `rb_config_get target` read and a `stage_secret` call),
   or land it separately first. The reconciliation recommends the latter:
   the target plane is useful to every component, not only to hooks, and
   building it inside a hook ADR buries it.

## Reconciliation against the implementation

This ADR was written before the hook surface was reconciled against
`feat/remote-agent-bootstrap-minimal` (the implementation branch, HEAD
`33d5cd4`, 2026-11-15). The two branches diverged at `ef723a6` (2026-11-14),
and the implementation moved further than the spec knew about. Every claim
below was checked against the code on that branch, not against the spec.

### What the implementation already has

| Thing | Where | Bearing on this ADR |
|---|---|---|
| `config.toml` parsed with `tomllib`, never sourced | `lib/config.sh` | Decision 1's premise holds. `rb_config_get SECTION KEY` exists, but it cannot read an array-of-tables — it returns empty with exit 0 for `hooks` — so the `[[hooks]]` reader follows `rb_config_account_machines`: `rb_config_parsed "$file"` piped to `jq '.hooks[]'` (verified 2026-11-15) |
| Atomic marked-region writes, refuses to clobber | `lib/markedfile.sh` | A `[[hooks]]` array can be written the same way a machine declaration is written |
| Machine declarations written as text, validated before writing | `providers/instabox.sh:395` (`rb_config_write_machine`) | The `tags` field needs no TOML *writer* — same awk-over-the-region approach |
| `stage_secret` writes a 0600 file over the transport, never a command line | `deploy.sh:289` | Decision 3's staging mechanism already exists and is proven |
| Component registry with a parity check | `lib/components.tsv`, `scripts/check-components.sh` | Decision 6's `inspect` row fits the existing pattern |
| `probe.sh` mode dispatch | `scripts/probe.sh:262` | Decision 6's probe mode fits |
| Deploy exit codes | `deploy.sh:698` — `[ "$FAILED" -eq 0 ]` | Decision 5's exit 2 needs a real change, not a no-op |

### What the implementation does NOT have, and this ADR depends on

**1. `[target]` is documented but never read by production code.**

`lib/config.sh:17` documents `[target]` as "per-target secrets, delivered,
never exported", and `deploy.sh:106` says "the deploy reads them by name when
it stages a secret". But the only calls to `rb_config_get` in production code
are `deploy.sh:129`, which reads `control`:

```
for v in MAGPIE_GATEWAY_KEY MAGPIE_GATEWAY_URL TAILSCALE_AUTH_KEY; do
```

`[target]` is read by `scripts/test-config.sh:152` and by two
`test-markedfile.sh` assertions — tests only. `GH_TOKEN` appears nowhere in
production code outside those tests.

So the target plane exists as a **schema and a promise**, not as a
mechanism. Decision 3 assumes a working one. It does not exist yet.

**This is the single largest gap between this ADR and the implementation, and
it is not a hook problem.** The hook runner is a consumer of the target
plane; the target plane itself is what needs building first. ADR-007
("secret delivery") governs that, and it is still unimplemented.

`PLAN.md` records the 2026-11-16 decision **not** to build target-plane
credential delivery in this work: Direct Secrets are an InstaBox capability
and do not deliver credentials to traditional SSH hosts, and whether the kit
should support that is a separate product question. So this gap is deferred,
not forgotten — the hook runner in Decision 3 stays unimplemented with it.

**2. The account key name moved.**

ADR-009 writes `[accounts.<name>].instabox_api_key`. The implementation
generalised it: `lib/config.sh:174` reads `api_key` first and
`instabox_api_key` second, per ADR-012. A hook example that reads
`instabox_api_key` would be writing a config the implementation still accepts
but no longer writes.

**3. `[[accounts.<name>.machines]]` is now the primary fleet list.**

ADR-014 made the declaration the *primary* target source, ahead of the API
and `ssh_config`. ADR-008 decision 2 adds `tags` to those declarations. The
tags therefore live on the fleet list the deploy actually reads, which is
better than ADR-008 assumed when it was written — but it also means the tags
must be written by `providers/instabox.sh create`, not only read.

**4. `sha256sum` is used without a presence check.**

`scripts/probe.sh:149` calls `sha256sum` directly. On a host without it
(coreutils is near-universal, but not guaranteed), the digest is empty and
the comparison silently fails. Decision 4's digest marker depends on
`sha256sum` on the *target*. ADR-008's Dependencies section calls it "already
required by `scripts/probe.sh`" — that is true only in the sense that
`probe.sh` also assumes it without checking.

**5. The uninstall surface does not cover hook markers.**

`scripts/teardown.sh` removes the Pi symlink, the extensions tree, the
dotfiles tree, the T3 runtime, and the staged `/tmp/.gw_key` and
`/tmp/.ts_key`. It does not remove `~/.cache/remote-agent-bootstrap/`, which
is where decision 4 puts the markers.

**6. `uninstall.sh` is a dispatcher, not a second implementation.**

`uninstall.sh` ends in `exec "$DIR/deploy.sh" --uninstall "$@"`. Any hook
teardown must therefore live in `deploy.sh --uninstall` or in
`scripts/teardown.sh` — not in `uninstall.sh`.

**7. The branches are mergeable.**

`git merge-tree` reports two conflicts, both documentation:
`remote-agent-bootstrap/AGENTS.md` and `remote-agent-bootstrap/PLAN.md`.
No shell script and no library conflicts.

Earlier reconciliations saw three: `lefthook.yml`,
`remote-agent-bootstrap/AGENTS.md`, and
`remote-agent-bootstrap/docs/ADR-004-user-surface.md`. Two of them are gone.
The `lefthook.yml` conflict ended when the kit check moved to the branch
that adds the kit (`feat/remote-agent-bootstrap-minimal`), which owns the
`kit-validate` hook; this branch no longer carries a duplicate one. The
ADR-004 conflict ended when the ADR-004 rename
(`config.env` → `config.toml`) landed on both sides.

### Changes this reconciliation makes

- **Decision 1** — the `hooks/` directory stays at
  `~/.config/remote-agent-bootstrap/hooks/`. Verified: the implementation
  keeps everything operator-owned under `~/.config/remote-agent-bootstrap/`
  and never writes into the repository, so the trust boundary holds.
- **Decision 2** — the `tags` field is unchanged in shape, but decision 2 now
  also requires `providers/instabox.sh create` to write the tags, because the
  declaration is the primary fleet list (ADR-014 decision 3).
- **Decision 3** — unchanged in design, but it now names the dependency
  explicitly: **the target plane does not exist yet**. Decision 3 is
  implementable only after ADR-007's secret delivery lands, or as part of
  the same change.
- **Decision 6** — unchanged, but the `hooks` group adds a **sixth** column
  to the overview. Verified against `status.sh:267`: "The overview has one
  column per group, in registry order." The groups are currently `tailscale`,
  `magpie`, `t3`, `pi`, `dotfiles` — five.
- **Decision 5** — exit code 2 requires changing `deploy.sh:698`, which
  currently returns `[ "$FAILED" -eq 0 ]` with no degraded case.

### Sequencing consequence

The reconciliation changes the order. This ADR cannot be implemented first,
because its secret-delivery mechanism depends on a target plane that does not
exist. The order is:

1. **Target plane** (`[target]` read by name, staged to the target) — the
   piece ADR-007 governs and the implementation never built.
2. **Tags** on machine declarations, written by `create` — decision 2.
3. **The hook runner** — decisions 1, 3, 4, 5.
4. **Reporting** — decision 6.

Steps 1 and 2 are independently testable without a live machine. Step 3
needs the transport. Step 4 needs a target to report on.

## Alternatives considered

### TSV registry instead of TOML

A `hooks.tsv` file mirroring `components.tsv`:

```
id|event|required|always|env|script|targets|notes
gh-auth|after-deploy|false|false|GH_TOKEN|hooks/gh-auth.sh|-|gh CLI auth
```

**Rejected because:**

- The `targets` selector needs structured data (`{ tags = [...] }`). Encoding
  that in a TSV field requires a microsyntax that is hard to parse and
  validate.
- `config.toml` already holds credentials; adding hook declarations alongside
  keeps secrets and their consumers in one place.
- TOML arrays of tables (`[[hooks]]`) are explicitly designed for this pattern.

### Inline scripts

**Rejected** per §Context. `config.toml` holds secrets; scripts are executable
content. Mixing them makes both harder to manage and creates a security smell.

### Per-account hook overrides

ADR-006 decision 2 declined `<account>__<name>` machine names because they
would buy "per-account hook overrides for an unused capability."

This ADR introduces tag-based targeting instead. Tags are orthogonal to
accounts, so a hook can target machines across accounts without the naming
convention. This is the better mechanism for the same capability.

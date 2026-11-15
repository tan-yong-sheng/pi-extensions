# ADR-008: Lifecycle hooks

## Status

Proposed (2026-11-15). No implementation yet. 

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
[[hooks]]
id = "gh-auth"                         # required, unique
event = "after-deploy"                 # required, only valid value in v1
script = "hooks/gh-auth.sh"            # required, relative to config dir
env = ["GH_TOKEN"]                     # optional, [target] values to inject
required = false                       # optional, default false
always = false                         # optional, default false
targets = { tags = ["gpu"] }           # optional, default all targets
```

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

### 3. Hooks receive secrets through a 0600 staged file, never through exports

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

### Backward compatibility

- Existing `config.toml` without `[[hooks]]` continues to work. No hooks run.
- The `tags` field on machine declarations is optional. Untagged machines
  match only `targets = { names = [...] }` or the implicit "all targets."
- `deploy.sh` exit code behavior: previously only 0/1. Now 0/1/2. Scripts
  that checked `$? -eq 0` still work; scripts that treated non-zero as
  failure should check `$? -eq 2` for the degraded case.

### Dependencies

- `sha256sum` or `shasum -a 256` on the target for digest computation.
  Already required by `scripts/probe.sh` for dotfiles sync verification.

## Open questions

1. **Hook ordering.** `[[hooks]]` entries run in file order. No explicit
   `depends_on` or `priority` field. Sufficient for v1; revisit if ordering
   conflicts arise.

2. **Parallel hook execution.** Hooks run serially per target. Parallel
   execution could speed up large fleets but complicates error reporting
   and the digest semantics. Deferred.

3. **Hook timeout.** No explicit timeout in v1. A hanging hook blocks the
   deploy. Future: `timeout_seconds` field with a default (300s?).

4. **`after-create` event.** Blocked on the question of what is available
   on a freshly created machine. The deploy installs components, so an
   `after-create` hook runs before they exist. That may be useless or may
   require a separate "bootstrap" phase.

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

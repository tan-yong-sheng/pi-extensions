# AGENTS.md — remote-agent-bootstrap

Engineering conventions, architecture boundaries, and maintainer instructions for `remote-agent-bootstrap`.

## Purpose & Scope

`remote-agent-bootstrap` is a minimal, modular fleet deployment kit for bootstrapping headless Linux hosts (traditional SSH servers and cloud sandboxes like InstaBox) with:
1. **Network mesh**: Tailscale
2. **Gateway & Model routing**: Magpie CLI + web daemon (`--web --lan`) + `remote-magpie` provider
3. **Remote agent execution / Headless IDE**: T3 Code (`t3 serve`)
4. **Coding Agent runtime**: Pi Agent (`@earendil-works/pi-coding-agent`)
5. **Fleet extensions & configs**: Synced from this repository (`extensions/`, `dotfiles/`)

## Design decisions (ADRs)

Each decision below is a document, not a convention. Read the one that governs
the area you are changing; the ADR index says which.

| ADR | Governs |
|---|---|
| [ADR-001](docs/ADR-001-minimal-rewrite.md) | What the kit guarantees after a deploy |
| [ADR-002](docs/ADR-002-provider-abstraction.md) | The provider seam, the SSH config layout, and `ssh.d/` |
| [ADR-003](docs/ADR-003-component-parity.md) | Every deployed component is a reported component |
| [ADR-004](docs/ADR-004-user-surface.md) | The top-level scripts and their jobs |
| [ADR-005](docs/ADR-005-grouped-status-surface.md) | Status output grouped by product area |
| [ADR-012](docs/ADR-012-account-provider-field.md) | An account names its provider; the key name does not |
| [ADR-013](docs/ADR-013-deploy-provisions-the-target.md) | The deploy creates the machine when it does not exist |
| [ADR-014](docs/ADR-014-config-toml-is-the-only-prerequisite.md) | `config.toml` is the only prerequisite; `ssh_config` is a convenience |
| [ADR-015](docs/ADR-015-preflight-validates-credentials.md) | The deploy validates its credentials before it spends money |
| [ADR-016](docs/ADR-016-fleet-sync-carries-the-library-only.md) | Fleet sync carries the library only; provider and agent routing stay kit-driven |
| [ADR-017](docs/ADR-017-control-plane-keys-one-list.md) | The `[control]` keys have one declared list (`RB_CONTROL_KEYS`) |
| [ADR-018](docs/ADR-018-custom-packs.md) | Operator packs install apps the registry does not own |

Four more **ADR documents are not on this branch yet**. Read them on the
`docs/secrets-hooks-spec` branch and check each ADR's Status line before you
rely on one. The decisions they record are not all pending: the paragraph
after the table names the ones already implemented here, and the rest arrive
with the configuration-layout work.

| ADR | Governs |
|---|---|
| ADR-006 | Local config layout and multi-account API keys |
| ADR-007 | How secrets reach the remote host |
| ADR-009 | Configuration layout and two-author editing (ADR-009 + ADR-010 merged) |
| ADR-011 | Account resolution by discovery; amends ADR-009 decisions 2-3 |

**ADR-009** replaced `config.env` with `config.toml` and removed `ssh.d/` and
`vms.txt`; **ADR-011** removed the default account and resolves a machine's
account from the API. Slice 1a implements both: all five entrypoints read
`config.toml` and discover targets from `ssh_config` only.

**ADR-012** generalises the account table: an account names its `provider`
and carries a provider-independent `api_key`. The legacy `instabox_api_key`
name is still read, so an existing config keeps working; `providers/instabox.sh
auth` migrates an account when it writes it.

**ADR-013** makes the deploy provision its target: an `instabox:` machine
that does not exist is created before the deploy, so the API key and a
machine name are enough. `status.sh` never creates — it reports.

**ADR-014** makes `config.toml` the only prerequisite. Target discovery
reads the declared machines, then the API, then `ssh_config` — and
`ssh_config` is no longer a gate. A declared or API-visible machine
carries the `instabox:` prefix, so it is reached over the API rather
than by resolving a hostname. The three ways "no targets" happens (no
account, a broken account, an empty fleet) get three different
messages.

**ADR-015** makes the deploy validate its credentials before it spends
money: account keys against the provider API, and the gateway key and URL
against `/v1/models`. The Tailscale auth key is not checked — no endpoint
validates one, and the Admin API never returns the key secret, so a check
could not prove the secret works. Target registration is the final test.

A dead credential stops the deploy in seconds, before any machine is
created. `status.sh` and `--uninstall` never run the preflight: both must
work when credentials are broken.

**ADR-016** fixes what magpie sync carries to a fleet machine, and the
`magpie-sync` component implements it. Only the library (skills, MCP servers,
instructions) syncs; providers, settings, profiles, agents, memory, usage and
sign-ins do not. Provider registration and agent
routing stay in the kit, because the hub provider's gateway key is stripped
by `keys=no` and because a fleet binding (`hub/group/router-coding`) differs
from the control machine's own (`group/router-coding`). The target posture is
that provider API keys and subscriptions stay on the control machine — but
today the control machine's own sync still uploads them, so the shared bucket
file is the real boundary: the control machine that uploads it must run
`keys=no` and `sign-ins=no`, and the bucket's contents must be checked once
before any fleet node receives the passphrase. Sync settings live under
`[services.magpie.sync]`, with exactly one transport table below it
(`[services.magpie.sync.s3]`, `[services.magpie.sync.webdav]`).

**ADR-018** adds packs: operator-installed apps (`scripts/packs/<name>/`
or `~/.config/remote-agent-bootstrap/deploy/<name>/`) named by
`[packs] enabled` in `config.toml`, kept out of the registry so they
never become mandatory on every host. A pack must declare its probe and
its uninstall or it is refused; `status.sh` reports them in a synthetic
`packs` group and `--uninstall` removes them before the components. The
first shipped pack is `agent-browser`.

`docs/SPEC-minimal-remote-agent-bootstrap.md` is the surface the kit
implements.

## Architecture Principles (Codebase Design)

To avoid regressions to the 4,000+ line monolith of PR #106, keep this codebase strictly **minimal, deep, and modular**:

- **Deep modules over shallow wrappers**: Each script and library component does significant real work behind a small, cohesive interface.
- **Seams & Transport abstraction (`lib/transport.sh`)**:
  - Transport reachability and execution (`transport_resolve`, `transport_reachable`, `transport_run`, `transport_run_script`, `transport_extract_tar`) live under `lib/` (`lib/transport.sh`, `lib/ssh.sh`, `lib/instabox.sh`).
  - Machine lifecycle management (create, start, stop, delete sandboxes) lives in `providers/` (`providers/instabox.sh`).
  - The provider CLI owns the sandbox-and-snapshot lifecycle: `create`, `start`, `stop`, `delete`, `snapshot`, `snapshots`, `snapshot-delete`, `snapshot-restore`.
  - The provider's verbs come in inverse pairs. `snapshot` is undone by `snapshot-delete`; `create` by `delete`. A verb without its inverse is a gap in the surface, not a detail.
  - The API client (`lib/api.sh`) is the only place that knows an InstaBox route. A verb reaches the API through `ib_request`; it never calls `curl` itself.
  - A mutating call carries an `Idempotency-Key`, accepts `--dry-run`, and confirms a destructive act before doing it (`--yes` skips the prompt).
  - Top-level commands (`deploy.sh`, `status.sh`, `t3-pair.sh`) interact **only** through the transport seam.
- **T3 pairing seam**: pairing is two-sided, and each side has its own home.
  The target half (mint the token, tear the surface down) lives in
  `scripts/t3-pair.sh` and `scripts/t3-unpair.sh`, delivered with
  `transport_run_script`. The control half (link, unlink, resolve a link id)
  lives in `lib/t3.sh` as functions (`rb_t3_link`, `rb_t3_unlink`,
  `rb_t3_resolve_id`). The top-level `t3-pair.sh` / `t3-unpair.sh` are
  dispatchers over that seam, and `deploy.sh` pairs through it directly.
- **Two T3 credentials, not one**: the peer link (`t3 environment link`) is
  what `t3 environment list` shows; the app link (`t3code://…`) is what
  puts the host in the desktop app's **Environments** list. They are
  separate, and a host can have one without the other. `deploy.sh` mints
  an app link every time it pairs — including for a host that is already
  peer-linked, where the working peer link is left alone and only the app
  link is minted. Short-circuiting on the peer link is what left
  peer-linked hosts missing from the app. The app link is one-time and
  needs a human **Allow**, so it is printed as well as opened, and the
  deploy says which hosts are still waiting for that approval.
- **Pluggable stages (`scripts/`)**:
  - Each deployment step is a small standalone target script under `scripts/` (`scripts/tailscale.sh`, `scripts/magpie.sh`, `scripts/magpie-daemon.sh`, `scripts/provider.sh`, `scripts/agent-routing.sh`, `scripts/t3.sh`, `scripts/coding-agent.sh`, `scripts/ext-deps.sh`, `scripts/probe.sh`).
  - Scripts are executed on the target via `transport_run_script`.
  - Every script under `scripts/` must be registered in `lib/components.tsv`; the parity check enforces it.
- **Extensible coding agents**:
  - `scripts/coding-agent.sh` takes an agent name parameter (`coding-agent.sh [name]`, defaulting to `pi`).
  - `deploy.sh` exposes `--coding-agent [name]` (default `pi`) to select the agent.
  - Adding support for future coding agents requires only extending `scripts/coding-agent.sh` and probing logic in `scripts/probe.sh`.
- **Deterministic deploy**:
  - A deploy installs every component in `lib/components.tsv`. There are no opt-out flags.
  - The registry's install specs carry no flag suffix, and `scripts/check-components.sh` fails the build if one appears.
  - A target that cannot take a component fails the deploy instead of coming up half-configured.

## Component Parity (enforced, not conventional)

**Every component `deploy.sh` installs is a component `status.sh` reports.** The rule is not a convention — it is a check that fails the build.

- `lib/components.tsv` is the single source of truth. Both `deploy.sh` and `status.sh` read it.
- The overview probe returns `key:value|key:value|...`, and `status.sh` reads columns **by key**. A new component cannot shift the columns of an existing one.
- The user-facing surface is organised by **top-level product group**. Every component belongs to exactly one group, and every group has a drill-down. See `docs/ADR-005-grouped-status-surface.md`.
- `scripts/check-components.sh` fails when:
  - a registry row has no probe mode, or a registry group has no group probe mode or no `status.sh` drill-down
  - a `script:` spec names a missing script, or an `archive:` spec names an untracked path
  - a script under `scripts/` is not registered (it could never run)
  - a probe mode is not registered (it would report an invisible component)
  - an install spec carries an opt-out flag (the installed set would depend on a flag)
  - either script stops reading the registry

Run it before every commit:

```bash
./scripts/check-components.sh
```

See `docs/ADR-003-component-parity.md` and
`docs/ADR-005-grouped-status-surface.md`.

### Adding a component

1. Add a row to `lib/components.tsv`, with the group it belongs to.
2. Add its probe mode to `scripts/probe.sh`.
3. Add its install script under `scripts/` (if it needs one).
4. If it starts a new group, add the group's probe mode and `status.sh` drill-down.

The check will tell you which of these you forgot.

## Security & Boundary Discipline

- **No credentials on remote command lines**: Staged into temporary files with `umask 077` and deleted immediately after use.
- **No secrets in git**: Local configs reside in `~/.config/remote-agent-bootstrap/` (`config.toml`, `ssh_config`). `config.toml` is parsed, never sourced; secrets never enter the environment as `[target]` values.
- **Nono sandbox compliance**: Shell tests and commands must not rely on accessing blocked paths directly when run inside constrained environments.
- **Zero unneeded dependencies**: Use POSIX/Bash built-ins, standard core utilities, and native commands of the installed tools (Magpie, Tailscale, T3, Pi).

## Validation

`scripts/validate.sh` runs every check the kit has. It is wired to the
pre-commit hook, so it runs on every commit. CircleCI is the CI provider for
this kit: the repository root's `.circleci/config.yml` (one level above this
directory) runs this same script in
a `cimg/python` container, on branch pushes and on pull requests. Do not add
GitHub Actions workflows for this kit. The pipeline validates changes; it does
not deploy hosts. Deployments remain an explicit operator action through
`deploy.sh`.

The CI container's system `python3` may be older than 3.11, so a test must
not assume `/usr/bin/python3` can read TOML. Keep the working interpreter on
`PATH` when a test narrows it; `scripts/validate.sh` reports a missing or
too-old interpreter once, up front, instead of as unrelated failures.

Validate the CircleCI configuration locally with:

```bash
circleci config validate ../.circleci/config.yml
```

```bash
./scripts/validate.sh
```

`scripts/validate.sh` is the single source of truth for what the gate
covers — read it for the current list. It runs, in order: a `bash -n` per
shell script (one file per invocation, because `bash -n a.sh b.sh` checks
only `a.sh`), component parity, and then one behavioural test script per
subsystem (`scripts/test-*.sh`), followed by the markdown link check and
the entrypoint `--help` checks.

To run one check on its own, run that script directly. A new behavioural
test belongs in `scripts/test-<subsystem>.sh`, and must be added to
`scripts/validate.sh` and to the exemption list in
`scripts/check-components.sh` — an unregistered script under `scripts/`
fails the parity check.

Before submitting or committing changes:
```bash
# 1. Everything above
./scripts/validate.sh

# 2. Test dry-run execution
./deploy.sh --dry-run <target>
```

### Verifying a change against a real target

`./scripts/validate.sh` proves the kit's own rules. It does not prove the
kit works on a host. For that, use the fleet verifier:

```bash
./scripts/verify-fleet.sh --doctor <target>   # read-only: config, reachability, tailnet
./scripts/verify-fleet.sh --doctor --all      # read-only: every target the accounts know
./scripts/verify-fleet.sh <target>             # deploy, check, uninstall, check, restore
```

The verifier asks the host what it holds with `scripts/component-state.sh`
— an independent answer, not the deploy's own report — and compares the
uninstall against what the deploy owned, read from the install markers.

The run is destructive in the middle: it uninstalls what it deployed and
then deploys again to restore the host. Use a disposable host, and read
`.claude/skills/verify/SKILL.md` for what the phases prove.

## Agent skills

### Issue tracker

Specs and tickets live as markdown files under `.scratch/` in this directory,
not as GitHub issues. See `docs/agents/issue-tracker.md`.

Run the skills that read this configuration (`/to-spec`, `/to-tickets`,
`/triage`, `/wayfinder`) with the working directory set to
`remote-agent-bootstrap/`. The parent repository keeps its own tracker
configuration for its extensions; this directory's is the one that applies
to the kit.

`.scratch/` is versioned, not scratch space in the disposable sense: the
parent repository's `.gitignore` opts this whole tree in, so a spec lives
in the same history as the code that implements it.

### Triage labels

The five canonical roles, recorded as a `Status:` line in each issue file.
See `docs/agents/triage-labels.md`.

### Domain docs

Single-context. The ADRs are flat in `docs/`, named
`ADR-NNN-<slug>.md`. See `docs/agents/domain.md`.

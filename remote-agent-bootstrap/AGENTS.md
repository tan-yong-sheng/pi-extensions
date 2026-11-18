# AGENTS.md — remote-agent-bootstrap

Engineering conventions, architecture boundaries, and maintainer instructions for `remote-agent-bootstrap`.

## Purpose & Scope

`remote-agent-bootstrap` is a minimal, modular fleet deployment kit for bootstrapping headless Linux hosts (traditional SSH servers and cloud sandboxes like InstaBox) with:
1. **Network mesh**: Tailscale
2. **Gateway & Model routing**: Magpie CLI + web daemon (`--web --lan`) + `remote-magpie` provider
3. **Remote agent execution / Headless IDE**: T3 Code (`t3 serve`)
4. **Coding Agent runtime**: Pi Agent (`@earendil-works/pi-coding-agent`)
5. **Fleet extensions & configs**: Synced from this repository (`extensions/`, `dotfiles/`)

## ADRs and Specs

Architecture decisions and specifications live in `docs/`. Read the relevant
ADR before changing behavior it governs:

| Doc | Governs |
|---|---|
| [ADR-001](docs/ADR-001-minimal-rewrite.md) | What the kit guarantees after deploy |
| [ADR-002](docs/ADR-002-provider-abstraction.md) | Provider interface and lifecycle |
| [ADR-003](docs/ADR-003-component-parity.md) | Every deployed component is a reported component |
| [ADR-004](docs/ADR-004-user-surface.md) | Top-level scripts and their jobs |
| [ADR-005](docs/ADR-005-grouped-status-surface.md) | Status output grouped by product area |
| [ADR-006](docs/ADR-006-local-config-and-accounts.md) | Local config layout and multi-account API keys |
| [ADR-007](docs/ADR-007-secret-delivery.md) | How secrets reach the remote host |
| [ADR-008](docs/ADR-008-lifecycle-hooks.md) | Lifecycle hooks — proposed, no implementation yet (see SPEC §8) |
| [ADR-009](docs/ADR-009-configuration-layout.md) | Configuration layout and two-author editing (merged ADR-009+010); decisions 2–3 amended by ADR-011 |
| [ADR-011](docs/ADR-011-account-resolution.md) | Account resolution by discovery — no default account, declarations nested per account |
| [SPEC-minimal](docs/SPEC-minimal-remote-agent-bootstrap.md) | Minimal deployment scope |
| [SPEC-secrets](docs/SPEC-secrets-and-hooks.md) | Secrets delivery and lifecycle hooks |
| [PLAN](PLAN.md) | Current work items and open questions |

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
- **No secrets in git**: Local configs reside in `~/.config/remote-agent-bootstrap/` (`config.toml`, `ssh_config`, `ssh_known_hosts`). See [ADR-009](docs/ADR-009-configuration-layout.md) for the layout decision.
- **Nono sandbox compliance**: Shell tests and commands must not rely on accessing blocked paths directly when run inside constrained environments.
- **Zero unneeded dependencies**: Use POSIX/Bash built-ins, standard core utilities, and native commands of the installed tools (Magpie, Tailscale, T3, Pi).

## Validation

Before submitting or committing changes:
```bash
# 1. Syntax check every script.
#    One file per invocation — `bash -n a.sh b.sh` checks only `a.sh` and
#    passes `b.sh` as $1, so a broken second script is silently ignored.
for f in deploy.sh status.sh t3-pair.sh t3-unpair.sh providers/instabox.sh lib/*.sh scripts/*.sh; do
  bash -n "$f" || exit 1
done

# 2. Component parity: every deployed component is a reported component
./scripts/check-components.sh

# 3. Help flags
./deploy.sh --help
./status.sh --help
./status.sh --list
./t3-pair.sh --help
./t3-unpair.sh --help
./providers/instabox.sh --help

# 4. Test dry-run execution
./deploy.sh --dry-run <target>
```

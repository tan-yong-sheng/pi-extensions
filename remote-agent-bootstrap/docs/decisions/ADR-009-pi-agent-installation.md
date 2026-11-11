# ADR-009: Pi agent installation with settings-derived package manager

## Status
Accepted

## Date
2026-11-09

## Context
`bootstrap-vm.sh` deployed Magpie, T3 Code, Tailscale, the gateway provider, agent
routing, and the Library bundle — but not the **Pi agent binary** itself. A target
that had the extensions synced but no `pi` executable could not actually run Pi.

Facts established by measurement on `target-vm` (Debian 13, `~/.bun/install`
layout):

- The remote already had **all three** package managers: node v22.23.3, npm 10.9.9,
  bun 1.4.4, pnpm 12.15.0.
- `bun add -g --ignore-scripts @earendil-works/pi-coding-agent` installs Pi 1.5.0
  and drops the binary at `~/.bun/bin/pi` — **not** on the default `PATH`.
- `pi --list-models` on the remote correctly listed all 63 hub-gateway models via the
  `magpie` provider, confirming the extension/provider wiring end to end.

Pi's own settings schema documents `npmCommand` as a **`string[]`** (command plus
arguments), and the host's `~/.pi/agent/settings.json` carries `"npmCommand": ["bun"]`.
Pi's source restricts the supported package managers to `npm`, `pnpm`, and `bun`.

## Decision
Add a `--pi` component to `bootstrap-vm.sh` (included in `--all`, and in both the
interactive deploy and the generated `remote-agent-plan.sh`).

The package manager is resolved in this order:

1. `npmCommand[0]` from the target's `~/.pi/agent/settings.json`, if the named
   command exists on the machine.
2. Otherwise the first available of `bun` → `pnpm` → `npm`.

The install command is `--ignore-scripts` in every case. After a successful
install, the script:

- symlinks `~/.bun/bin/pi` → `~/.local/bin/pi` when bun was used, so the binary
  lands on the fleet-wide `PATH` that Step 7 already establishes;
- writes `npmCommand: ["<manager>"]` into the target's `~/.pi/agent/settings.json`
  when that file already exists and the field is absent (a target without the
  file keeps Pi's default), so Pi's own runtime package operations use the same
  package manager on the target as on the host.

`uninstall-vm.sh` gained a matching `--pi` flag that removes the symlink and the
global package through every package manager it finds installed (bun, pnpm, npm)
— it does not know which one installed Pi, so it attempts all of them.

## Alternatives Considered

### Hardcode `bun add -g`
- Pros: Simplest, matches the host exactly
- Cons: Fails on a target without bun; ignores the documented `npmCommand` setting
  that the user already maintains as the source of truth for this choice
- Rejected: the setting already exists and should drive the decision

### Use the official `curl -fsSL https://pi.dev/install.sh | sh` installer
- Pros: Official path; pins all transitive dependencies via the published
  shrinkwrap; supports `pi update`
- Cons: Installs into a Pi-managed location outside `~/.local/bin`, so it does not
  compose with the existing `PATH` setup; it is a separate install mechanism from
  the package-manager-driven one the user's `npmCommand` setting implies
- Rejected for now: the npm/bun path composes with the existing PATH contract and
  honours `npmCommand`. Worth revisiting if dependency pinning becomes a concern.

### Install Pi only on demand, by hand
- Pros: No change to the bootstrap contract
- Cons: The target stays unusable until a human intervenes; the whole point of the
  toolkit is that a deploy produces a working machine
- Rejected: the deploy must be self-sufficient

## Consequences
- A completed deploy yields a target where `pi` runs, sees the hub gateway's 63
  models, and loads the 175 synced extensions.
- `npmCommand` is now written into the target's `settings.json` by the bootstrap.
  That file is otherwise Magpie-managed, so the write is additive and preserves
  the existing `defaultModel` / `defaultProvider` / `defaultThinkingLevel` keys.
- The package manager is chosen per machine, so a bun-only host and an npm-only
  host both converge on a working install.

## Verification
- `bun add -g --ignore-scripts @earendil-works/pi-coding-agent` on
  `target-vm` → `installed @earendil-works/pi-coding-agent@1.5.0`, 122
  packages, 2 postinstalls blocked, binary at `/data/home/.bun/bin/pi`.
- After symlinking into `~/.local/bin`: `which pi` → `/data/home/.local/bin/pi`,
  `which rtk` → `/data/home/.local/bin/rtk`, `which magpie` → `/data/home/.local/bin/magpie`,
  `which t3` → `/data/home/.local/bin/t3` — all four fleet binaries resolve on
  one `PATH`.
- `pi --version` → `1.5.0`; `pi --list-models` → 63 `magpie`/`hub/*` models.
- `bash -n` clean on `bootstrap-vm.sh`, `main.sh`, `uninstall-vm.sh`.

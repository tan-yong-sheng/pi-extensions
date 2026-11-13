# ADR-001: Minimal rewrite using Magpie native commands

## Status

Accepted — implemented as `deploy.sh` + `status.sh` (2026-11-13).

## Context

The previous fleet deployment kit (`feat/remote-agent-bootstrap-kit`, PR #106)
grew to 4,081 lines of shell + 1,551 lines of ADR docs across 14 scripts. It
re-implemented functionality that Magpie already provides natively:

| Kit script | Magpie native equivalent |
|---|---|
| `refresh-bundle.sh` + `magpie-library-import.sh` | `magpie library sync` or `magpie backup`/`restore` |
| `setup-provider.sh` + `provider-setup.sh` + `hub-catalog.sh` | `magpie provider add remote-magpie <key> url=<hub> id=hub` |
| `agents-export.sh` + `agents-setup.sh` + `verify-agent-routing.py` | `magpie backup`/`restore` carries agent models |
| `uninstall-vm.sh` | `magpie uninstall --yes` |
| `pi-extensions-sync.sh` + `dotfiles-sync.sh` | `git archive HEAD extensions dotfiles \| ssh tar -x` |

The kit also had 8 unresolved P1 review findings and zero reachable fleet
targets at the time of this rewrite.

## Decision

Replace the kit with two scripts:

- `deploy.sh` (~150 lines): SSH bootstrap per host using Magpie native commands
- `status.sh` (~50 lines): fleet health check

Drop: interactive menus, dry-run fingerprinting, web console, T3 pairing,
uninstall script, generated replay scripts, model catalog validation.

Keep the old branch `feat/remote-agent-bootstrap-kit` as reference. Every
script and ADR is preserved there for cherry-picking if a real fleet returns.

## Alternatives Considered

### Merge PR #106 as-is
- Pros: preserves all safety work, 3 OCR review rounds done
- Cons: 8 unresolved P1s, no CI, 4,000 lines for a fleet of zero, re-implements Magpie

### Ansible/Salt/Docker
- Pros: industry standard, idempotent, well-understood
- Cons: adds a dependency the targets don't have; the kit's whole point was zero-install bootstrap

### Magpie `github`/`webdav`/`s3` sync only
- Pros: zero custom code, Magpie handles everything
- Cons: doesn't install Magpie itself on fresh VMs; doesn't sync `extensions/` or `dotfiles/` (Pi extensions aren't part of Magpie's library); doesn't set up Tailscale

## Consequences

- Deploy is one command per host: `MAGPIE_GATEWAY_KEY=... ./deploy.sh <host>`
- Re-deploy is safe (idempotent): provider re-add, extensions re-sync, agents re-route
- If Magpie adds native fleet deploy, this script becomes unnecessary
- The old kit remains on `feat/remote-agent-bootstrap-kit` for reference

## Verification

- `bash -n` on both scripts
- `./deploy.sh --help` and `./status.sh --help` print usage
- Manual test on a real VM (pending — no reachable targets at time of writing)

# ADR-001: Minimal rewrite using Magpie native commands

## Status

Accepted — implemented as `deploy.sh` + `status.sh` (2026-11-13). Follow-up additions: `t3-pair.sh`, transport seam (`lib/transport.sh`), extensible coding agent installation (`scripts/coding-agent.sh` with `--coding-agent` / `--no-coding-agent`), extension binary dependencies (`scripts/ext-deps.sh`), and the component registry (`lib/components.tsv`) with a parity check. See also ADR-002 (transport abstraction) and ADR-003 (component parity).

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

Replace the kit with a small set of scripts:

- `deploy.sh`: SSH bootstrap per host using Magpie native commands
- `status.sh`: fleet health check
- `t3-pair.sh`: mints T3 pairing tokens per host (added later, after live
  testing showed `t3 pair --tailscale` was the only way to reach a headless
  T3 environment from another machine)

Drop: interactive menus, dry-run fingerprinting, web console, uninstall script,
generated replay scripts, model catalog validation, and the standalone
`dotfiles-sync.sh`. The last one was dropped because ADR-001's own
replacement table already mapped it onto `git archive`, `dotfiles/README.md`
states there is no install script in this repo, and it streamed over raw
`ssh` — so it could not reach the provider targets the transport seam
exists to serve. The tracked dotfiles tree is still synced to the target and
`status.sh dotfiles` reports drift.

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
- Re-deploy is safe to re-run: provider re-add, extensions re-sync, agents re-route.
  It is not a mirror: the extension payload is extracted over the existing tree
  (`ssh_extract_tar`), so a file deleted from the payload survives on the host.
- If Magpie adds native fleet deploy, this script becomes unnecessary
- The old kit remains on `feat/remote-agent-bootstrap-kit` for reference

## Verification

- `bash -n` on every script
- `./deploy.sh --help` and `./status.sh --help` print usage
- Live deploy against `instabox-1` and `instabox-2`: `Deploy complete: 2 targets, 0 failed`
- Live `t3-pair.sh` against both hosts: `2 paired, 0 failed, 2 total`

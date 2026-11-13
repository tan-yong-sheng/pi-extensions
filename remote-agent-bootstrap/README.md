# Remote Agent Bootstrap

Minimal fleet deployment for Magpie + Pi agent on remote Linux hosts.

## What this does

- Installs Tailscale, Magpie, and the `remote-magpie` provider on a target
- Syncs `extensions/` and `dotfiles/` from this repo via `git archive`
- Runs `magpie library sync` for skills/MCP/instructions
- Sets agent models to route through the hub gateway

## What this does NOT do

- No interactive menus, no dry-run fingerprinting, no web console
- No T3 Code pairing (use `t3 pair --tailscale` manually if needed)
- No uninstall script (use `magpie uninstall --yes` on the target)
- No backup/restore of agent profiles (use `magpie backup`/`restore` directly)

## Prerequisites

On the **control machine** (this repo's host):
- `ssh`, `scp`, `git`, `magpie` on PATH
- `MAGPIE_GATEWAY_KEY` env var set (get one: `magpie gateway-key add <name>`)
- Optional: `TAILSCALE_AUTH_KEY` for non-interactive Tailscale login
- Optional: `MAGPIE_GATEWAY_URL` (default: `http://127.0.0.1:3425`)

On each **target**:
- SSH access (key-based auth recommended)
- Linux with `curl`, `sudo` access for package installs

## Usage

```bash
# Deploy to one host
MAGPIE_GATEWAY_KEY=sk-magpie-... ./deploy.sh --host laptop-vm
# or positional:
MAGPIE_GATEWAY_KEY=sk-magpie-... ./deploy.sh laptop-vm

# Deploy to all hosts in vms.txt
MAGPIE_GATEWAY_KEY=sk-magpie-... ./deploy.sh --all

# Dry run (show what would happen)
MAGPIE_GATEWAY_KEY=sk-magpie-... ./deploy.sh --dry-run laptop-vm

# Check fleet status
./status.sh
./status.sh laptop-vm cloud-vm-a
```

## vms.txt

Create `vms.txt` with one SSH target per line:

```
# laptop-vm
# ubuntu@203.0.113.10
# deploy@my-vm.tailnet-name.ts.net
laptop-vm
```

## After deploy

On the target, verify:

```bash
magpie provider test hub    # should pass all 4 API surfaces
magpie ls                   # should show agents with hub/ models
pi --list-models            # should list hub gateway models
```

## Re-deploying

`deploy.sh` is idempotent: re-running it updates the provider, re-syncs
extensions/dotfiles, and re-applies agent routing. Safe to run repeatedly.

## Why so small?

This replaces a 4,000-line kit that re-implemented Magpie's native
backup/restore, sync, and library commands. See `docs/ADR-001-minimal-rewrite.md`.

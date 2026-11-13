# Remote Agent Bootstrap

Minimal fleet deployment for Magpie + Pi agent on remote Linux hosts.

## What this does

- Installs Tailscale, Magpie, and the `remote-magpie` provider on a target
- Syncs `extensions/` and `dotfiles/` from this repo via `git archive`
- Runs `magpie library sync` for skills/MCP/instructions
- Sets agent models to route through the hub gateway

## Step-by-step guide

See [`GUIDE.md`](GUIDE.md) for the full walkthrough: getting API keys, writing config, deploying, verifying, and troubleshooting.

## What this does NOT do

- No interactive menus, no dry-run fingerprinting, no web console
- No T3 Code pairing (use `t3 pair --tailscale` manually if needed)
- No uninstall script (use `magpie uninstall --yes` on the target)
- No backup/restore of agent profiles (use `magpie backup`/`restore` directly)

## Configuration

All config lives in `~/.config/remote-agent-bootstrap/` — outside the repo, so secrets never touch git.

```
~/.config/remote-agent-bootstrap/
  config.env      # env vars (gateway key, URL, tailscale key)
  vms.txt         # SSH targets (one per line)
```

### config.env

```bash
# ~/.config/remote-agent-bootstrap/config.env
MAGPIE_GATEWAY_KEY=sk-magpie-...
MAGPIE_GATEWAY_URL=http://100.x.x.x:3425
TAILSCALE_AUTH_KEY=tskey-auth-...    # optional
```

`deploy.sh` loads this file automatically. Env vars already set in your shell take precedence.

### vms.txt

```
# ~/.config/remote-agent-bootstrap/vms.txt
# One SSH target per line. Lines starting with # are comments.
laptop-vm
ubuntu@203.0.113.10
deploy@my-vm.tailnet-name.ts.net
```

## Usage

```bash
# Deploy to one host
./deploy.sh --host laptop-vm
# or positional:
./deploy.sh laptop-vm

# Deploy to all hosts in vms.txt
./deploy.sh --all

# Dry run (show what would happen)
./deploy.sh --dry-run --host laptop-vm

# Check fleet status
./status.sh
./status.sh laptop-vm cloud-vm-a
```

## Environment variables

| Var | Required | Default | What it controls |
|---|---|---|---|
| `MAGPIE_GATEWAY_KEY` | yes | — | API key for the hub gateway; `deploy.sh` prompts if missing and stdin is a TTY |
| `MAGPIE_GATEWAY_URL` | no | `http://127.0.0.1:3425` | Hub gateway URL |
| `TAILSCALE_AUTH_KEY` | no | — | Tailscale auth key for non-interactive login |
| `VMS_FILE` | no | `~/.config/remote-agent-bootstrap/vms.txt` | Override host list path |
| `CONFIG_FILE` | no | `~/.config/remote-agent-bootstrap/config.env` | Override config file path |
| `PI_AGENT_DIR` | no | `~/.pi/agent` | Path to this repo (for git archive) |
| `XDG_CONFIG_HOME` | no | `~/.config` | Base config directory |

## Getting the values

On the hub machine:

```bash
magpie gateway-key list          # see existing keys
magpie gateway-key add fleet     # mint a new one → sk-magpie-...
```

Tailscale auth key: admin console → Settings → Keys → Generate auth key.
Gateway URL: hub's Tailscale IP + port, e.g. `http://100.94.91.88:3425`.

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

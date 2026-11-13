# Remote Agent Bootstrap

Minimal fleet deployment for Magpie + Pi agent on remote Linux hosts.

## What this does

- Installs Tailscale, Magpie, and the `remote-magpie` provider on a target
- Installs the Magpie web daemon as a systemd user service (`--web --lan`)
- Installs T3 Code (headless CLI) and runs `t3 serve` as a systemd user service
- Mints T3 pairing tokens, and can tear the pairing down again (`t3-unpair.sh`)
- Syncs `extensions/` and `dotfiles/` from this repo via `git archive`
- Optionally runs `magpie library sync` for skills/MCP/instructions (`--library`)
- Sets agent models to route through the hub gateway

## Step-by-step guide

See [`GUIDE.md`](GUIDE.md) for the full walkthrough: getting API keys, writing config, deploying, verifying, and troubleshooting.

## What this does NOT do

- No interactive menus, no web console
- No automatic link step for T3 pairing (the operator runs `t3 environment link` on their own machine)
- No uninstall script (use `magpie uninstall --yes` on the target; use `t3-unpair.sh` to drop a T3 pairing)
- No backup/restore of agent profiles (use `magpie backup`/`restore` directly)

## Configuration

All config lives in `~/.config/remote-agent-bootstrap/` — outside the repo, so secrets never touch git.

```
~/.config/remote-agent-bootstrap/
  config.env      # env vars (gateway key, URL, tailscale key)
  ssh_config      # standard OpenSSH config (hosts, keys, ports, users)
  vms.txt         # optional simple list; if omitted, hosts are read from ssh_config
```

### ssh_config (recommended)

Standard OpenSSH format. Lets you specify per-host keys, ports, users, and aliases without touching `~/.ssh/config`. A full example is in [GUIDE.md](GUIDE.md#step-4-configure-targets-ssh_config).

Both `deploy.sh` and `status.sh` automatically pass `-F ~/.config/remote-agent-bootstrap/ssh_config` to `ssh` when this file exists.

If `vms.txt` is missing, `deploy.sh` and `./status.sh` read the `Host` names directly from `ssh_config`.

### config.env

```bash
# ~/.config/remote-agent-bootstrap/config.env
MAGPIE_GATEWAY_KEY=sk-magpie-...
MAGPIE_GATEWAY_URL=http://100.x.x.x:3425
TAILSCALE_AUTH_KEY=tskey-auth-...    # optional
```

`deploy.sh` loads this file automatically. Env vars already set in your shell take precedence.

### vms.txt (alternative)

If you prefer a plain list over `ssh_config`, put one SSH target per line in
`~/.config/remote-agent-bootstrap/vms.txt`. Lines starting with `#` are comments.

## Usage

```bash
# Deploy to one host
./deploy.sh --host laptop-vm
# or positional:
./deploy.sh laptop-vm

# Deploy to all hosts (the default when no host is given)
./deploy.sh

# Dry run (show what would happen)
./deploy.sh --dry-run --host laptop-vm

# Skip T3 Code installation
./deploy.sh --no-t3

# Skip the Magpie web daemon
./deploy.sh --no-magpie-daemon

# Also sync the Magpie library (skills, MCP, instructions)
./deploy.sh --library

# Check fleet status
./status.sh
./status.sh laptop-vm cloud-vm-a

# Mint T3 pairing tokens for every host
./t3-pair.sh
./t3-pair.sh laptop-vm

# Tear down T3 pairings (stops the remote service, drops the local link)
./t3-unpair.sh
./t3-unpair.sh laptop-vm
```

### Flags

| Flag | Default | Effect |
|---|---|---|
| `--all` | on (when no host is given) | Deploy to every host in `vms.txt` or `ssh_config` |
| `--host <target>` | — | Deploy to one host |
| `--dry-run` | off | Show what would run, change nothing |
| `--no-t3` | off | Skip the T3 Code install and `t3 serve` service |
| `--no-magpie-daemon` | off | Skip the Magpie web daemon service |
| `--library` | off | Also run `magpie library sync` |

### `t3-pair.sh` flags

| Flag | Default | Effect |
|---|---|---|
| `--host <target>` | all hosts | Pair one host instead of every host |
| `--ttl <duration>` | `15m` | Pairing token lifetime (`5m`, `15m`, `1h`) |
| `--access <mode>` | `full-access` | `read-only`, `approval-required`, `auto-accept-edits`, `auto`, `full-access` |
| `--label <text>` | `from-<control-host>` | Label shown in the remote's connections list |
| `--tailscale` | on | Publish over Tailscale Serve HTTPS and pair via the tailnet URL |
| `--no-tailscale` | off | Mint a LAN/localhost URL instead (usually unreachable off-host) |
| `--dry-run` | off | Print what would happen, change nothing |

### `t3-unpair.sh` flags

| Flag | Default | Effect |
|---|---|---|
| `--host <target>` | all hosts | Unpair one host instead of every host |
| `--id <environment-id>` | — | Unlink one environment by id (local only, no remote teardown) |
| `--prune-dead` | off | Unlink every link that is unreachable or expired |
| `--dry-run` | off | Print what would happen, change nothing |

## Environment variables

| Var | Required | Default | What it controls |
|---|---|---|---|
| `MAGPIE_GATEWAY_KEY` | yes | — | API key for the hub gateway; `deploy.sh` prompts if missing and stdin is a TTY |
| `MAGPIE_GATEWAY_URL` | no | `http://127.0.0.1:3425` | Hub gateway URL |
| `MAGPIE_DAEMON_FLAGS` | no | `--web --lan` | Flags passed to `magpie daemon install` |
| `TAILSCALE_AUTH_KEY` | no | — | Tailscale auth key for non-interactive login |
| `SSH_CONFIG_FILE` | no | `~/.config/remote-agent-bootstrap/ssh_config` | Custom OpenSSH config passed via `-F` |
| `VMS_FILE` | no | `~/.config/remote-agent-bootstrap/vms.txt` | Override host list path (falls back to `ssh_config`) |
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

## Status check

`status.sh` runs on the control machine and checks each configured host.

Default overview (quick scan):

```text
HOST               SSH      MAGPIE    T3       TAILSCALE
------------------ -------- --------- -------- ----------
instabox           UP       OK        OK       OK
```

Overview columns:
- **SSH** — Can reach the host
- **MAGPIE** — Overall Magpie health (`OK` = provider + daemon healthy, `FAIL` = installed but degraded, `MISSING`)
- **T3** — T3 CLI installed
- **TAILSCALE** — Tailscale status (`OK`, `AUTH` if login/stopped, `MISSING`)

Service drill-downs:

```bash
./status.sh magpie [host...]      # PROVIDER, DAEMON, AGENTS, VERSION, SYNC/MODEL
./status.sh tailscale [host...]   # PRESENT, TAILSCALE_IP, STATE, VERSION
./status.sh t3 [host...]          # PRESENT, SERVICE, MODE, VERSION
```

The overview prints a hint for these commands.

## Pairing a T3 environment

`deploy.sh` installs the `t3 serve` service, but pairing is a separate,
deliberate step: it mints a short-lived token and publishes an endpoint that
only your machine can consume.

```bash
./t3-pair.sh                    # every configured host
./t3-pair.sh instabox-1         # one host
./t3-pair.sh --ttl 30m          # longer window to run the link command
```

Tailscale mode is the default. `t3 pair --tailscale` publishes the server over
Tailscale Serve HTTPS and mints the token against the `https://*.ts.net` URL,
so the pairing endpoint is reachable from any device on the tailnet.

The script prints the link command to run **on your own machine**:

```text
  Environment URL : https://instabox-tys203831.tail3260f2.ts.net
  Pairing code    : KNFFAHPYM4Y5
  Expires         : 2026-11-13T13:02:01.650Z

  t3 environment link https://instabox-tys203831.tail3260f2.ts.net --pairing-code KNFFAHPYM4Y5 --access full-access
```

Then confirm with `t3 environment list` on your machine.

The script never runs the link step itself — the linking machine is the one you
are sitting at. Tokens expire, so re-run `t3-pair.sh` for a fresh one; revoke an
existing link in the remote's Settings → Connections.

If pairing fails with `serve config denied`, the Tailscale node has no
operator set. `deploy.sh` grants it (`sudo tailscale set --operator=$USER`);
if you skipped that, run it on the target once.

## Unpairing a T3 environment

Pairing is two-sided, so tearing it down is too. `t3-unpair.sh` stops the
remote's `t3code` service and removes its Tailscale Serve mapping, then drops
the local link with `t3 environment unlink`.

```bash
./t3-unpair.sh                 # every configured host
./t3-unpair.sh instabox-1      # one host
./t3-unpair.sh --prune-dead    # drop links whose peer is gone or expired
```

Destroying a VM without unpairing leaves a zombie entry in your T3 Code that
can never answer. `t3-unpair.sh` is safe to run after the machine is already
gone: an unreachable remote is skipped and the local link is still removed.

Any tool that destroys instances (an Instabox API agent, a cloud teardown
script) should call `t3-unpair.sh --host <alias>` as part of the destroy, and
must not depend on it succeeding. The contract for those agents is in
[`docs/t3-link-lifecycle.md`](docs/t3-link-lifecycle.md), and the rationale is
in [`docs/ADR-002-symmetric-t3-lifecycle.md`](docs/ADR-002-symmetric-t3-lifecycle.md).

## After deploy

On the target, verify:

```bash
magpie provider test hub    # should pass all 4 API surfaces
magpie daemon status        # the web daemon should be running
magpie ls                   # should show agents with hub/ models
pi --list-models            # should list hub gateway models
```

Or check from the hub:

```bash
./remote-agent-bootstrap/status.sh
```

```
instabox-1         UP       OK        OK        OK       OK        3
```

## Re-deploying

`deploy.sh` is idempotent: re-running it updates the provider, re-syncs
extensions/dotfiles, and re-applies agent routing. Safe to run repeatedly.

## Why so small?

This replaces a 4,000-line kit that re-implemented Magpie's native
backup/restore, sync, and library commands. See `docs/ADR-001-minimal-rewrite.md`.

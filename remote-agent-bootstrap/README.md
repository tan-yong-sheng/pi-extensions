# Remote Agent Bootstrap

Minimal fleet deployment for Magpie + Pi agent on remote Linux hosts.

## What this does

- Installs Tailscale, Magpie, and the `remote-magpie` provider on a target
- Installs the Magpie web daemon as a systemd user service (`--web --lan`)
- Installs T3 Code (headless CLI) and runs `t3 serve` as a systemd user service
- Installs coding agent runtime (`@earendil-works/pi-coding-agent`, opt-out: `--no-coding-agent`)
- Installs the external binaries the extensions need (`dcg`, `pueue`; opt-out: `--no-ext-deps`)
- Syncs `extensions/` and `dotfiles/` from this repo via `git archive HEAD extensions dotfiles`
- Optionally runs `magpie library sync` for skills/MCP/instructions (`--library`)
- Sets agent models to route through the hub gateway

Every component it installs is reported by `status.sh`. The list lives in
[`lib/components.tsv`](lib/components.tsv) and is enforced by
[`scripts/check-components.sh`](scripts/check-components.sh) — see
[ADR-003](docs/ADR-003-component-parity.md).

Targets can be traditional SSH hosts or InstaBox sandboxes. See
[InstaBox sandboxes](#instabox-sandboxes) below.

## Step-by-step guide

See [`GUIDE.md`](GUIDE.md) for the full walkthrough: getting API keys, writing config, deploying, verifying, and troubleshooting.

## What this does NOT do

- No interactive menus, no web console
- No automatic link step for T3 pairing (the operator runs `t3 environment link` on their own machine)
- No uninstall script (use `magpie uninstall --yes` on the target)
- No backup/restore of agent profiles (use `magpie backup`/`restore` directly)

## Configuration

All config lives in `~/.config/remote-agent-bootstrap/` — outside the repo, so secrets never touch git.

```
~/.config/remote-agent-bootstrap/
  config.env      # env vars (gateway key, URL, tailscale key, InstaBox key)
  ssh_config      # standard OpenSSH config (hosts, keys, ports, users)
  ssh.d/          # one file per InstaBox sandbox (managed; do not edit)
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
INSTABOX_API_KEY=ibk-...              # optional; only for instabox: targets
```

`deploy.sh` loads this file automatically. Env vars already set in your shell take precedence.

The file holds secrets: keep it at mode 0600.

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

# Custom coding agent or skip coding agent
./deploy.sh --coding-agent pi
./deploy.sh --no-coding-agent

# Also sync the Magpie library (skills, MCP, instructions)
./deploy.sh --library

# Check fleet status
./status.sh
./status.sh laptop-vm cloud-vm-a
./status.sh pi                  # coding agent drill-down (version, extensions, runtime)
./status.sh magpie              # magpie drill-down
./status.sh t3                  # t3 drill-down
./status.sh tailscale           # tailscale drill-down

# Mint T3 pairing tokens for every host
./t3-pair.sh
./t3-pair.sh laptop-vm
```

### Flags

| Flag | Default | Effect |
|---|---|---|
| `--all` | on (when no host is given) | Deploy to every host in `vms.txt` or `ssh_config` |
| `--host <target>` | — | Deploy to one host |
| `--dry-run` | off | Show what would run, change nothing |
| `--no-t3` | off | Skip the T3 Code install and `t3 serve` service |
| `--no-magpie-daemon` | off | Skip the Magpie web daemon service |
| `--coding-agent <name>` | `pi` | Install named coding agent (currently: `pi`) |
| `--no-coding-agent` | off | Skip installing any coding agent |
| `--no-ext-deps` | off | Skip the extension binary dependencies (`dcg`, `pueue`) |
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
| `INSTABOX_API_KEY` | no | — | InstaBox API key; only needed for `instabox:` targets |
| `INSTABOX_API_URL` | no | `https://api.instabox.sh` | Override the InstaBox API URL (tests) |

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
HOST               PROV    SSH      TAILSCALE  MAGPIE   MGDM     HUB      ROUTING  T3       PI       EXT      DEPS     DOTREPO  DOTFILES
------------------ ------ -------- --------- --------- -------- -------- -------- -------- -------- -------- -------- --------
instabox           manual  UP       OK         OK       OK       OK       OK       OK       OK       OK       OK       OK       DRIFT
```

The columns come from [`lib/components.tsv`](lib/components.tsv), so the
overview always shows every component the deploy installs. Run
`./status.sh --list` for the current list.

Two leading columns are not components:

- **PROV** — where the host comes from: a provider name (`instabox`) for a
  provider-managed target, `manual` for a host you run yourself.
- **SSH** — can the host be reached.

Component columns:

- **TAILSCALE** — Tailscale status (`OK`, `AUTH` if login/stopped, `MISSING`)
- **MAGPIE** — overall Magpie health (`OK` = provider + daemon healthy, `FAIL` = installed but degraded, `MISSING`)
- **MGDM** — the Magpie web daemon (`OK`, `DOWN`, `MISSING`)
- **HUB** — the `remote-magpie` provider test (`OK`, `FAIL`, `MISSING`)
- **ROUTING** — how many key agents point at the hub routing group
- **T3** — T3 CLI installed
- **PI** — Pi coding agent installed
- **EXT** — the extensions tree synced into `~/.pi/agent/extensions`
- **DEPS** — the external binaries the extensions need (`PARTIAL` when some are missing)
- **DOTREPO** — the tracked dotfiles tree synced into `~/.pi/agent/dotfiles`
- **DOTFILES** — whether the target's `~/.config` mirrors that tree (`DRIFT` when it does not)

Service drill-downs — one per component:

```bash
./status.sh magpie [host...]         # PROVIDER, DAEMON, AGENTS, VERSION, SYNC/MODEL
./status.sh magpie-daemon [host...]  # PRESENT, SERVICE, VERSION
./status.sh provider [host...]       # PRESENT, PROVIDER, SYNC/MODEL
./status.sh agent-routing [host...]  # PRESENT, AGENTS ROUTED
./status.sh tailscale [host...]      # PRESENT, TAILSCALE_IP, STATE, VERSION
./status.sh t3 [host...]             # PRESENT, SERVICE, MODE, VERSION
./status.sh pi [host...]             # PRESENT, EXTENSIONS, RUNTIME, VERSION
./status.sh extensions [host...]     # PRESENT, EXTENSIONS, VERSION
./status.sh ext-deps [host...]       # PRESENT, HAVE, TOTAL, MISSING
./status.sh dotfiles-repo [host...]  # PRESENT, FILES, PATH
./status.sh dotfiles [host...]       # PRESENT, MATCHED, TOTAL, DRIFTED PATHS
```

The overview prints a hint for these commands.

> **Without `dcg` the destructive-command guard fails open.** The `DEPS`
> column reports whether it is present, and `deploy.sh` installs it by
> default. Skipping it with `--no-ext-deps` is allowed, but the target then
> runs every command unguarded and nothing warns.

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

## InstaBox sandboxes

The transport layer accepts `instabox:<name>` targets in addition to plain
SSH hosts. The machine lifecycle (create, start, stop, delete) is managed
by `providers/instabox.sh`.

```bash
# Create a sandbox and deploy
./providers/instabox.sh create dev-box --vcpus 4 --mem-mib 8192
./deploy.sh instabox:dev-box

# Check status / stop / start / delete
./providers/instabox.sh list
./providers/instabox.sh stop dev-box
./providers/instabox.sh start dev-box
./providers/instabox.sh delete dev-box

# Snapshots: save, list, restore, delete
./providers/instabox.sh snapshot dev-box --snapshot-name dev-base
./providers/instabox.sh snapshots
./providers/instabox.sh snapshot-restore dev-box --snapshot dev-base
./providers/instabox.sh snapshot-delete dev-base

# Pair T3 for that sandbox
./t3-pair.sh instabox:dev-box
```

`snapshot-delete` refuses to delete a snapshot that a live sandbox was
created from, because the sandbox's data is cleaned up once no sandbox needs
the snapshot. Pass `--yes` to confirm anyway, or delete that sandbox first.

`snapshot-restore` puts a sandbox's disks back to a snapshot's: the sandbox
keeps its ID, name and SSH configuration, but everything written to its disks
since the snapshot is gone. It gets new SSH host keys, so the provider
rewrites the local SSH entry and refreshes the recorded host key afterwards.
Add `--stopped` to leave the sandbox stopped after the restore.

The first `create` mints an SSH token and writes it into
`ssh.d/<name>.conf`; `ssh -F ssh_config <name>` then works as usual. The
`deploy.sh`, `status.sh` and `t3-pair.sh` scripts accept `instabox:<name>`
and `name` interchangeably.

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

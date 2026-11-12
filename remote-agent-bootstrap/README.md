# Remote Agent Bootstrap

Fleet deployment and configuration toolkit for Tailscale, T3 Code, and Magpie across Linux machines and cloud VMs via SSH.

> **Provenance and sanitization.** This kit was developed in a local-only repository
> and moved here in Nov 2026. The fleet's real hostnames, tailnet IPs, public VPS
> IPs, tailnet domain, and operator paths were replaced with placeholders and
> RFC 5737 / RFC 3849 documentation ranges before the move. The ADRs record the
> reasoning and constraints of each decision; the concrete fleet topology lives in
> the operator's local `vms.txt` and `docs/fleet-state.md`, which are not tracked.

## Features

- **Unified Entry Point**: `./main.sh` provides interactive menu and CLI flags.
- **Web UI (`python3 app.py`)**: Serves a browser-based operator console on
  loopback with one command, no configuration. See [Web UI](#web-ui) below.
- **SSH Target Discovery**: Loads target aliases directly from `~/.ssh/config` or allows manual input.
- **Clear Two-Section Dry-Run Inspection**:
  - **Section [1] Core System Software**: Clearly differentiates between T3 Code GUI (`/usr/bin/t3code`), Headless CLI (`~/.local/bin/t3`), and active background daemons.
  - **Section [2] Magpie Configuration & Replica State**: Inspects whether the remote machine's Provider, Agent Routing, and Library actually match the main machine's source of truth.
  - **Detailed Explanation of Actual States & Overwrite Impact**: Describes each state (`EXACT MATCH`, `DIFFERENT`, `MODIFIED`, `NEEDS IMPORT`, `NEEDS REPLAY`, `MATCHED`, `NEEDS SETUP`, `NO MAGPIE`).
- **Component Bootstrap (`bootstrap-vm.sh`)**:
  - **Tailscale**: Installation, authentication key injection, and SSH enablement.
  - **T3 Code**:
    - **Headless**: Installs CLI via `https://t3.codes/install.sh`, sets up `t3 serve` user service.
    - **GUI**: Downloads and installs official `.deb` from GitHub release to `/usr/bin/t3code`.
  - **Magpie**: Headless/TUI installation, optional web daemon.
  - **Remote Provider**: Configures remote-magpie gateway with dynamic URL and key inputs.
  - **Agent Settings**: Applies agent routing models, thinking levels, and effort settings.
  - **Library & RTK**: Extracts skill, MCP, subagent, instruction bundles, and sets up RTK.
  - **Pi Agent**: Installs `@earendil-works/pi-coding-agent` using the package manager
    resolved from `~/.pi/agent/settings.json` `npmCommand` (falling back to
    `bun` → `pnpm` → `npm`). Only the `bun` branch links the binary into
    `~/.local/bin`; `pnpm`/`npm` rely on their own global bin directory being
    on `PATH`.
- **Secret-Free Plan Generation**: Emits `remote-agent-plan.sh` that relies strictly on environment variables without hardcoded credentials or IP addresses.

## Deployment Pipeline

A single `--deploy` (or the generated plan) runs these steps per target, in order:

| # | Step | Detail |
|---|---|---|
| 1 | Upload | Library bundle + bootstrap scripts are `scp`'d to `/tmp` |
| 2 | Bootstrap | `bootstrap-vm.sh` installs Tailscale, T3 Code, Magpie, provider `hub`, agent routing, library, RTK, and the **Pi agent binary** |
| 3 | Pi extensions | `pi-extensions-sync.sh` replicates the host's git-tracked `~/.pi/agent/extensions/` (tracked files only, no `node_modules`, no GitHub token on the target) |
| 4 | Dotfiles | `dotfiles-sync.sh` replicates the tracked `dotfiles/` tree into the target's `$HOME` |
| 5 | Cleanup | Removes staged bundles, scripts, staged keys, and `/tmp/deps` from `/tmp` |

## Web UI

The operator console runs in a browser on the control machine. One command,
nothing to configure:

```bash
cd ~/.pi/agent/remote-agent-bootstrap
python3 app.py
```

That picks a free port, serves the bundled UI (`ui/index.html`), and opens it
in your default browser. The URL carries a one-time token that is printed at
startup, so another local process cannot drive the API by guessing the port.

```bash
python3 app.py --no-open      # serve only; the URL is printed at startup
python3 app.py --port 9000    # pin a port instead of taking a free one
python3 app.py --html FILE    # serve a different UI file
```

`./main.sh --ui` is an equivalent entry point for anyone who expects the flag
on the shell script:

```bash
./main.sh --ui                        # same as python3 app.py
./main.sh --ui --ui-port 9000         # same as python3 app.py --port 9000
```

### What the web UI can and cannot do

The console shows only measured facts. Every value it renders comes from
`main.sh` probing the real hosts over SSH; nothing is simulated, and a value
that could not be measured is shown as `—` rather than guessed.

| Action | In the web UI | Why |
|---|---|---|
| Fleet status | yes | Live probe of each target: reachability, OS, arch, installed software |
| Fleet dry-run inspection | yes | Read-only; probes each target and reports state |
| Generate a deployment plan | yes | Writes a local file; changes nothing remote |
| Deploy | **no** | Prompts for the gateway URL, gateway API key, and Tailscale auth key. Those are fleet credentials, and a browser must never hold them. Run `./main.sh --deploy` in a terminal. |
| Uninstall | **no** | Prompts for an interactive yes/no confirmation. Run `./main.sh --uninstall` in a terminal. |

The API exposes exactly three actions: `dry-run`, `emit-plan`, and
`fleet-status`. Every request must carry the startup token, and the server
binds to `127.0.0.1` only — it is never reachable from the network.

Fleet status comes from `main.sh --fleet-status`, which emits JSON built from
live SSH probes. That keeps the web layer a thin wrapper: the measurement
lives in the Bash code that already owns target parsing and probing, so the
browser cannot report anything the CLI would not.

```bash
./main.sh --fleet-status    # the same JSON the UI renders
```

### Tests

```bash
python3 test_web_ui.py
```

## Quick Start

### 1. Interactive Mode

```bash
cd ~/.pi/agent/remote-agent-bootstrap
./main.sh
```

Menu options:
1. `[1] Manage SSH targets` — Add machines from `~/.ssh/config` or manually.
2. `[2] Probe connectivity to all configured targets` — Verify SSH reachability.
3. `[3] Run fleet dry-run inspection` — View two-section status report.
4. `[4] Generate non-interactive plan script` — Emits `remote-agent-plan.sh`.
5. `[5] Deploy to all configured targets` — Executes deployment.

### 1b. Non-Interactive Deploy

`--deploy` prompts for the gateway URL, API key, and Tailscale auth key when
they are not already in the environment. Supply them as variables to run it
unattended:

```bash
export MAGPIE_GATEWAY_URL="http://<hub-tailscale-ip>:3425"
export MAGPIE_GATEWAY_KEY="<gateway-api-key>"
export TAILSCALE_AUTH_KEY=""     # set to empty to skip the Tailscale prompt
./main.sh --deploy
```

`TAILSCALE_AUTH_KEY=""` (explicitly empty) means "no key" and does **not**
re-prompt; only an unset variable asks.

### 2. Dry-Run Inspection

```bash
./main.sh --dry-run
```
Output format:
```text
==========================================================================================
                             FLEET DRY-RUN INSPECTION                                     
==========================================================================================

--- [1] CORE SYSTEM SOFTWARE (Installed Status) ---
TARGET                 TAILSCALE        T3 CODE                    MAGPIE BINARY         
------------------------------------------------------------------------------------------
laptop-vm          INSTALLED (1.104.5) GUI (/usr/bin/t3code)      INSTALLED (magpie 0.1.3371)

--- [2] MAGPIE CONFIGURATION & REPLICA STATE (Source of Truth vs Target) ---
TARGET                 GATEWAY PROVIDER (*)   AGENT ROUTING (**)       LIBRARY SYNC (***)    
------------------------------------------------------------------------------------------
laptop-vm          MATCHED (id: hub)      MODIFIED (3 on hub)      DIFFERENT (195sk, 13mcp, 6sa)
==========================================================================================
```

## Overwrite Policy & State Explanations

1. **Gateway Provider (`*`)**:
   - `MATCHED` = Provider `hub` is active and configured.
   - `NEEDS SETUP` = Magpie is installed, but provider `hub` is missing.
   - `NO MAGPIE` = Magpie binary is not yet installed.
   - **Overwrite**: Re-adds or updates the `hub` provider pointing to the specified Gateway URL. Other third-party providers on the target machine remain untouched.
2. **Agent Routing (`**`)**:
   - `EXACT MATCH` = Hash matches this host's `agents-setup.sh` and routes to hub.
   - `MODIFIED` = Agents route to hub, but differ from this host's settings.
   - `NEEDS REPLAY` = Magpie is installed, but agent settings have not been applied.
   - `NO MAGPIE` = Magpie binary is not yet installed.
   - The count is the number of agent routing profiles **verified on the target** by `verify-agent-routing.py`, which reads each agent's own config back. `magpie ls` is not used for this: it omits agents whose CLI binary is not installed on the target, even though magpie wrote their config.
   - **Overwrite**: Replays this host's `coding` profile settings, forcing all agent models, thinking, and effort parameters to match this host 1:1.
   - **Not-applied agents** are listed beneath the status table as a warning. They do not block the deploy: a profile can be absent simply because the agent's CLI is not installed on the target, or because the model could not be resolved from the gateway.
3. **Library Sync (`***`)**:
   - `EXACT MATCH` = Canonical SHA-256 fingerprint matches this host 1:1.
   - `DIFFERENT` = Items exist on remote, but contents or versions differ from this host.
   - `NEEDS IMPORT` = Magpie is installed, but library has not yet been imported.
   - `NO MAGPIE` = Magpie binary is not yet installed.
   - **Overwrite**: Backs up existing `~/.config/magpie/library.json` to `library.json.bak-<timestamp>`. Overwrites `library.json` and syncs instructions, MCP servers, subagents, and dereferenced skills.
   - **Target machine-local `projects` metadata is replaced**, because `refresh-bundle.sh` strips `projects` from the bundle and the import overwrites `library.json` wholesale. The pre-deploy file is kept as `library.json.bak-<timestamp>` if you need to recover entries.
   - Any custom unbundled skills created solely on the target machine that do not exist in the bundle will be replaced by the source bundle.
   - RTK hooks for Claude Code, Codex, and Pi are installed and enabled.

## PATH Configuration

Magpie, T3 Code, and RTK install their binaries to `~/.local/bin/`. On minimal Debian/Ubuntu VPS images, this directory is **not** in the default `PATH`.

`bootstrap-vm.sh` automatically persists `~/.local/bin` to PATH during deployment:

| Shell type | Mechanism | File |
|---|---|---|
| Login shells | `/etc/profile.d/zz-local-bin.sh` | sourced by `/etc/profile` |
| Interactive bash | `/etc/bash.bashrc` | sourced by interactive non-login bash |

**Non-interactive SSH** (`ssh host "command"`) does **not** inherit these settings. Automation scripts handle this by exporting PATH inline:

```bash
ssh host 'export PATH="$HOME/.local/bin:$PATH"; magpie ls'
```

For manual interactive use, simply `ssh host` and the tools are available.

## Pi Extension Sync

The host's Pi agent extensions live in a git-tracked repo at `~/.pi/agent`
(`extensions/`; the synced count is whatever `git ls-files extensions/` reports).
`pi-extensions-sync.sh` replicates the **tracked**
files to a remote machine without ever sending GitHub credentials:

```bash
./pi-extensions-sync.sh --host target-vm          # sync
./pi-extensions-sync.sh --host target-vm --dry-run # preview
./pi-extensions-sync.sh --host target-vm --list    # show file list
./pi-extensions-sync.sh --host target-vm --prune   # also drop remote copies of tracked files gone locally
```

Behaviour:
- Only `git ls-files extensions` output is synced — `node_modules` (~453MB) and
  any untracked scratch are never candidates.
- **Third-party-owned extensions are skipped.** `magpie.ts` starts with
  `// magpie: written by magpie, and written again as its models change.` — Magpie
  regenerates it per machine, so the host's copy is not authoritative for a
  target. Detection is by content marker, not filename, so newly Magpie-owned
  extensions are covered automatically. Override with `--include-owned`.
- Remote files that differ are backed up to `<file>.bak-sync` before overwrite.
- Remote-only files (e.g. Magpie-managed `models.json`) are always preserved.
  `--prune` only removes the remote copy of a path that is still tracked but no
  longer exists locally; it never scans the remote tree for extras.
- Idempotent: a second run reports `created=0 changed=0`, with `unchanged` equal to
  the number of synced files for that tree (tracked minus Magpie-owned).
- The remote never sees a GitHub token; only file contents cross the wire.

Extra flags: `--exclude <path>` (repeatable) to skip additional tracked paths.

Requires passwordless SSH to the target. See
`docs/decisions/ADR-007-pi-extension-source-sync.md`.

## Dotfiles Sync

`dotfiles-sync.sh` replicates the host's git-tracked `dotfiles/` tree from the
pi-extensions repo to a remote's `$HOME`:

```bash
./dotfiles-sync.sh --host target-vm          # sync
./dotfiles-sync.sh --host target-vm --dry-run # preview
./dotfiles-sync.sh --host target-vm --list    # show file list
./dotfiles-sync.sh --host target-vm --prune   # also drop remote copies of tracked files gone locally
```

The `dotfiles/` tree is a **$HOME mirror**: `dotfiles/.config/dcg/config.toml`
maps to `~/.config/dcg/config.toml` on the target. Adding a new tracked
directory to the repo extends the sync with no script change.

## Agent Routing Verification

`verify-agent-routing.py` reports which agent routing profiles actually landed
on a machine. It runs automatically after the agents replay during a deploy and
is also used by `--dry-run`.

```bash
./verify-agent-routing.py /path/to/agents-setup.sh   # on the target
./verify-agent-routing.py - < agents-setup.sh         # read the setup script from stdin
```

Output per agent:

```
[ok]      claude  hub/group/router-coding
[ok]      dsh     hub/group/router-coding  (CLI not installed; config verified)
[missing] crush: expected hub/codex/gpt-6-luna - no model setting in ~/.config/magpie/stash.json
```

Notes:
- The selected model is read from the agent's own top-level setting, never by
  searching the file: agent config files embed the whole provider model
  catalog, so a substring search matches every model.
- An agent whose CLI binary is absent is still reported `[ok]` when its config
  is correct — magpie writes the config either way.
- **Crush is the exception.** Its model selection is not in `crush.json`; it
  lives in Magpie's own store at `~/.config/magpie/stash.json` under
  `crush.reconnect` (a JSON string). That entry is only written when the
  `crush` CLI connects to Magpie, so a target without the CLI has nothing to
  verify and is reported `[missing]`. This is a warning, not a deploy blocker.
- With a model catalog (`hub-catalog.txt`) the verifier also checks that the
  gateway can serve the model each config points at. A model that was renamed
  or that belongs to a host-local provider is written without error but fails
  at call time, so it is reported `[unresolvable]`.
- **Always exits 0.** A missing profile is a warning and never blocks a deploy.

See `docs/decisions/ADR-012-agent-routing-verification.md` and
`docs/decisions/ADR-013-agent-model-catalog-validation.md`.

## Agent Model Catalog

`hub-catalog.sh` writes the list of models the hub gateway serves to
`hub-catalog.txt`. It is the reference used to tell a valid model id from a
stale or host-local one.

```bash
./hub-catalog.sh          # refresh hub-catalog.txt from the live gateway
```

The deploy refreshes it automatically. `agents-export.sh` reads the **live**
Magpie catalog (`magpie models`) and refuses to export a setup script that
references a model the gateway does not serve — a stale profile or a
host-local provider fails the export with a ranked suggestion instead of
producing a silently broken remote.

## T3 Environment Pairing

`t3-pair.sh` prepares a remote T3 environment for pairing and prints the command
you run on **your own** machine:

```bash
./t3-pair.sh --host target-vm --ttl 15m
```

It will:
1. Verify `t3 serve` is active on the remote.
2. Publish T3 over **Tailscale Serve** (`t3 pair --tailscale`), producing an
   `https://<host>.<tailnet>.ts.net` URL — never a LAN/localhost URL.
3. Mint a pairing token and print:

```bash
t3 environment link https://<host>.<tailnet>.ts.net \
  --pairing-code <CODE> --access full-access
t3 environment list
```

The link step runs on your local machine, not on the remote. Tokens expire;
re-run the script for a fresh code. See
`docs/decisions/ADR-008-t3-environment-pairing.md`.

## Uninstall

To remove all Magpie, T3 Code, RTK, and agent configuration from a target:

```bash
./main.sh --uninstall
# or for a single host (the script runs on the target, so pipe it in):
ssh <host> 'bash -s -- --all' < ./uninstall-vm.sh
```

Options: `--all`, `--magpie`, `--t3`, `--rtk`, `--pi`, `--agents-config`, `--purge`, `--dry-run`.
Tailscale is always preserved: `--purge` only removes staged `/tmp` files
(bundles, scripts, temporary keys), not Tailscale itself.

# Remote Agent Bootstrap

Minimal fleet deployment for Magpie + Pi agent on remote Linux hosts.

## What this does

- Installs Tailscale, Magpie, and the `remote-magpie` provider on a target
- Installs the Magpie web daemon as a systemd user service (`--web --lan`)
- Installs T3 Code (headless CLI) and runs `t3 serve` as a systemd user service
- Pairs the T3 environment: after every host is installed, `deploy.sh`
  links it into the local T3 Code app's peer list (Labs "Linked
  environments"), so one command leaves the host usable from the CLI.
  The app's Environments catalog is a separate, human-approved credential;
  use `./t3-pair.sh <target>` to add it.
- Installs the coding agent runtime (`@earendil-works/pi-coding-agent`; select with `--coding-agent <name>`)
- Installs the external binaries the extensions need (`dcg`, `pueue`)
- Syncs `extensions/` and `dotfiles/` from this repo via `git archive HEAD extensions dotfiles`, then mirrors `dotfiles/.config/` into the target's `~/.config/`
- Sets agent models to route through the hub gateway

A deploy is deterministic: it installs every component in the registry.
There are no opt-out flags.

Every component it installs is reported by `status.sh`. The list lives in
[`lib/components.tsv`](lib/components.tsv) and is enforced by
[`scripts/check-components.sh`](scripts/check-components.sh) — see
[ADR-003](docs/ADR-003-component-parity.md). The user-facing surface is
organised by top-level product group — see
[ADR-005](docs/ADR-005-grouped-status-surface.md).

Targets can be traditional SSH hosts or InstaBox sandboxes. See
[InstaBox sandboxes](#instabox-sandboxes) below.

## Step-by-step guide

See [`GUIDE.md`](GUIDE.md) for the full walkthrough: getting API keys, writing config, deploying, verifying, and troubleshooting.

## What this does NOT do

- No interactive menus, no web console
- No removal of the sandbox itself (use `providers/instabox.sh delete <name>
  --yes`).
- An uninstall removes what the deploy installed — Magpie and its daemon,
  pi and its global package, t3, the extension binaries (dcg, pueue,
  pueued), the synced extensions and mirrored dotfiles, the user services,
  logind lingering when the deploy turned it on, and Tailscale when the
  deploy installed it — plus the control-plane side (the local T3 link and
  the remote Tailscale Serve mapping). Two things survive on purpose:
  - pi's own data directory, `~/.pi/agent`. The deploy removes the trees it
    synced into it, but the directory holds the agent's settings, credentials
    and session history, so the uninstall does not empty it. The
    `npmCommand` key the deploy backfills into `settings.json` stays with it.
  - a `tailscale set --operator` grant on a host whose Tailscale predates
    the deploy. The grant is what lets `t3 pair --tailscale` write the
    Serve config, and it belongs to Tailscale, not to this kit.

  On apt-based targets, when the deploy did install Tailscale, the uninstall
  removes the whole install: the package, the `tailscaled` unit, the apt
  repository the installer added, and the keyring it trusted. The purge runs
  before the repository file is removed and with the source list emptied, so
  the teardown does not depend on the network.
- No backup/restore of agent profiles (use `magpie backup`/`restore` directly)

## Configuration

All config lives in `~/.config/remote-agent-bootstrap/` — outside the repo, so secrets never touch git.

```
~/.config/remote-agent-bootstrap/
  config.toml     # account keys, machine declarations, control settings
  ssh_config      # standard OpenSSH config (hosts, keys, ports, users)
```

### ssh_config (optional)

Standard OpenSSH format. Lets you specify per-host keys, ports, users, and aliases without touching `~/.ssh/config`. A full example is in [GUIDE.md](GUIDE.md#step-4-configure-targets-ssh_config).

Both `deploy.sh` and `status.sh` automatically pass `-F ~/.config/remote-agent-bootstrap/ssh_config` to `ssh` when this file exists.

**For an InstaBox target, `ssh_config` is not required** (ADR-014). `config.toml` is the only prerequisite. Target discovery reads the declared machines, then the API, and consults `ssh_config` last — for the operator's own SSH hosts, which can carry `ProxyJump` and `Match` that nothing else can express.

```bash
./deploy.sh instabox:dev-box                    # creates it if absent, then deploys
./deploy.sh instabox:dev-box --account work     # name the owning account
./deploy.sh instabox:dev-box --no-create        # use only what already exists
```

### Declaring the fleet

```toml
# ~/.config/remote-agent-bootstrap/config.toml
[accounts.work]
provider = "instabox"
api_key = "ibk_..."

[[accounts.work.machines]]
name = "dev-box"
```

A declared machine is a target. `providers/instabox.sh create` adds the entry; `delete` removes it. A declaration is intent, not proof: the API decides whether the machine is really there.

`providers/instabox.sh sync` reconciles the API's machine list with the declarations — it adds machines the API knows about and reports declarations the API does not. It writes `config.toml`, never `ssh_config`: an SSH block carries a short-lived token that expires, so a synced file of them would be stale the moment it was written.

```bash
./providers/instabox.sh sync                    # every account
./providers/instabox.sh sync --account work     # one account
```

### config.toml

Parsed, never sourced. The kit writes account keys into
a marked region; your own tables live outside it and are never touched.

```toml
# ~/.config/remote-agent-bootstrap/config.toml
# The kit manages the region between these markers:
# remote-agent-bootstrap: managed — do not edit
[accounts.work]
provider = "instabox"               # optional; an account without one is an InstaBox account
api_key = "ibk_..."                  # add with: providers/instabox.sh auth --account work
# remote-agent-bootstrap: end

[control]
MAGPIE_GATEWAY_KEY = "sk-magpie-..."
MAGPIE_GATEWAY_URL = "http://100.x.x.x:3425"
TAILSCALE_AUTH_KEY = "tskey-auth-..."   # optional
```

An account saved with the older `instabox_api_key` name still works — the
kit reads both, and `api_key` wins if both are present (ADR-012).

`deploy.sh` reads `[control]` values automatically. Environment variables
already set in your shell take precedence. The `[control]` keys are declared
once in `RB_CONTROL_KEYS` (`lib/config.sh`); `deploy.sh` exports exactly
those names. The preflight does not check
the Tailscale auth key: no endpoint validates one, and the Admin API never
returns the key secret, so a check could not prove the secret works. The
target's own `tailscale up` is the test, and it fails loudly when the key
is rejected. The file holds secrets: keep it at mode 0600
(`providers/instabox.sh auth` sets it for you).

```bash
# Save an InstaBox key for an account (verifies the key against the API first;
# the key itself is never an argument — auth prompts for it, or read
# INSTABOX_API_KEY / one line of stdin)
./providers/instabox.sh auth --account work

# List every account's machines
./providers/instabox.sh list
```

### Packs (optional)

The registry installs what every target needs. A **pack** installs an app
or CLI only you want - `agent-browser` is the shipped example - without
putting it in `lib/components.tsv`, where ADR-003's parity rule would
force it onto every host.

```toml
# ~/.config/remote-agent-bootstrap/config.toml
[packs]
enabled = ["agent-browser"]
```

A pack is a directory with a `pack.toml` manifest and an `install.sh`.
Three sources are searched:

```
scripts/packs/<name>/        shipped with the kit
~/.config/remote-agent-bootstrap/deploy/<name>/   your own
custom_paths in config.toml  more directories; ~ and relative paths
                             (relative to ~/.config/remote-agent-bootstrap)
```

A name found in two sources is an error, not a shadow. `enabled` is the
only switch that installs; a pack sitting in a directory is not enough,
because `deploy.sh` runs as root. `disabled` is a guard, not a second
switch: it records packs this kit must not install, listing one that is
also enabled is an error, and a registry component has no opt-out.

```bash
./deploy.sh --host laptop-vm     # installs the enabled packs after the components
./status.sh                      # overview gains a `packs` column
./status.sh packs                # per-host pack state
./deploy.sh --uninstall --host laptop-vm   # removes recorded + enabled packs first
```

A pack that declares `uninstall = "script"` gets its `uninstall.sh` run;
one that declares `uninstall = "none"` is named in the output, because
`scripts/teardown.sh` cannot know about it. What gets removed is what the
target recorded as installed (`$HOME/.rb-packs-installed`, written by
every successful pack install) unioned with the enabled list, so disabling
a pack after it was installed does not strand it on the host. The manifest
is a contract:
unknown keys, a name that is not the directory, a missing `install.sh`, a
name in two sources, a pack enabled twice, `after` naming a pack you did
not enable and an `after` cycle all fail the deploy rather than installing
something unexpected.

Authoring your own: copy `scripts/packs/agent-browser/`, keep `name`
equal to the directory, fill in `label`, `purpose`, `probe`, `version`,
`after`, `install` and `uninstall`, and run `scripts/test-packs.sh` plus
`scripts/check-components.sh` before you commit it. Full contract:
`docs/ADR-018-custom-packs.md`.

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

# Tear down what the deploy installed, including the local T3 link
# (both of these do the same thing)
./deploy.sh --uninstall laptop-vm
./uninstall.sh laptop-vm

# Custom coding agent
./deploy.sh --coding-agent pi

# Deploy without pairing; pair later with ./t3-pair.sh laptop-vm
./deploy.sh --no-pair laptop-vm

# Check fleet status
./status.sh
./status.sh laptop-vm cloud-vm-a
./status.sh magpie              # magpie group drill-down
./status.sh t3                  # t3 group drill-down
./status.sh tailscale           # tailscale group drill-down
./status.sh pi                  # coding agent group drill-down
./status.sh dotfiles            # dotfiles group drill-down

# Mint T3 pairing tokens for every host
./t3-pair.sh
./t3-pair.sh laptop-vm

# Pause the whole fleet for the night (programs kept; nothing torn down)
./stop.sh

# Or pause one sandbox
./stop.sh instabox:dev-box

# Bring everything back where it left off, and check the tailnets
./start.sh
```

### Flags

| Flag | Default | Effect |
|---|---|---|
| `--all` | on (when no host is given) | Deploy to every host in `ssh_config` |
| `--host <target>` | — | Deploy to one host |
| `--dry-run` | off | Show what would run, change nothing |
| `--coding-agent <name>` | `pi` | Install named coding agent (currently: `pi`) |
| `--no-pair` | off | Skip the T3 pairing step (pair later with `./t3-pair.sh`) |
| `--no-open` | off | Deprecated no-op; deploy.sh no longer mints app links |
| `--pair-ttl <duration>` | `15m` | Pairing token lifetime |
| `--pair-access <mode>` | `full-access` | Access granted to the local T3 Code app |
| `--uninstall` | off | Remove what the deploy installed (or use `./uninstall.sh`) |

There are no opt-out flags. A deploy installs every component in
`lib/components.tsv`.

### `t3-pair.sh` flags

| Flag | Default | Effect |
|---|---|---|
| `--host <target>` | all hosts | Pair one host instead of every host |
| `--ttl <duration>` | `15m` | Pairing token lifetime (`5m`, `15m`, `1h`) |
| `--access <mode>` | `full-access` | `read-only`, `approval-required`, `auto-accept-edits`, `auto`, `full-access` |
| `--label <text>` | `from-<control-host>` | Label shown in the remote's connections list |
| `--link` | on | Link the environment into the local T3 Code app after pairing |
| `--no-link` | off | Mint the token and print the link command instead of linking |
| `--app-only` | off | Re-offer the app link without re-linking the peer link |
| `--dry-run` | off | Print what would happen, change nothing |

On a terminal with none of the mode flags above, `t3-pair.sh` asks per
host which credential to mint: `[1]` peer link only, `[2]` app link only,
`[3]` both (the default on Enter), `[n]` skip. Flags and non-TTY runs
skip the prompt and pair both, as before.

Tailscale is required for pairing: there is no LAN-only mode. The script
publishes the endpoint over Tailscale Serve HTTPS and refuses to mint a
token when no Serve endpoint is configured, or when the target's Tailscale
control connection is wedged (`DEGRADED`) — a token for an endpoint that
cannot answer would pair a dead environment into the app.

## Pausing and resuming (InstaBox sandboxes)

A sandbox that only waits between tasks can be paused instead of stopped:
pause keeps its programs, stop ends them. These verbs apply only to
InstaBox sandboxes — `stop.sh` reports a bare SSH host as not pausable —
and nothing is torn down by a pause: the Tailscale node, the `t3 serve`
service and the paired T3 environment all come back exactly as they were.

```bash
./stop.sh                       # pause every discovered InstaBox sandbox (programs kept)
./stop.sh instabox:dev-box      # pause one sandbox
./start.sh instabox:dev-box     # resume where it left off; checks the tailnet
./start.sh                      # resume every paused sandbox

# The same verbs, and the rest of the lifecycle, in the provider CLI:
./providers/instabox.sh suspend dev-box
./providers/instabox.sh resume dev-box
./providers/instabox.sh stop dev-box      # deeper: programs end, files kept
./providers/instabox.sh start dev-box     # fresh boot
```

`start.sh` runs one check after the sandbox is up: whether its Tailscale
control connection is actually healthy. A sandbox coming back from a pause
can sit with a wedged tailscaled — the process answers while its long-poll
to the control plane is dead — and the check reports that with the fix
instead of declaring the box up.

### Starting a sandbox that does not exist yet

`start.sh` creates a machine you **name** and that does not exist yet:
`deploy.sh` creates it, installs the stack and pairs it.

```bash
./start.sh instabox:new-box     # creates new-box, deploys it, then starts it
```

A machine that fleet discovery **finds** is never created this way — a
bare `./start.sh` reports the ones that are missing and moves on:

```
  [SKIP] new-box is not created. It is in the fleet but does not exist.
         Creating it costs money; create it deliberately:
         ./start.sh instabox:new-box
```

Naming a machine is an instruction; listing one is not. That is why the
fleet never spends money on your behalf.

## Environment variables

The `[control]` keys (`MAGPIE_GATEWAY_KEY`, `MAGPIE_GATEWAY_URL`,
`TAILSCALE_AUTH_KEY`) are declared in `RB_CONTROL_KEYS` (`lib/config.sh`),
which owns the list. The table below has a row for each of those names;
its other rows are read from the environment directly and are not
`[control]` keys.

| Var | Required | Default | What it controls |
|---|---|---|---|
| `MAGPIE_GATEWAY_KEY` | yes | — | API key for the hub gateway; `deploy.sh` prompts if missing and stdin is a TTY |
| `MAGPIE_GATEWAY_URL` | no | `http://127.0.0.1:3425` | Hub gateway URL |
| `MAGPIE_DAEMON_FLAGS` | no | `--web --lan` | Flags passed to `magpie daemon install` |
| `TAILSCALE_AUTH_KEY` | no | — | Tailscale auth key for non-interactive login |
| `XDG_CONFIG_HOME` | no | `~/.config` | Base config directory |
| `SSH_CONFIG_FILE` | no | `~/.config/remote-agent-bootstrap/ssh_config` | Custom OpenSSH config passed via `-F` |
| `CONFIG_FILE` | no | `~/.config/remote-agent-bootstrap/config.toml` | Override config file path |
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
Gateway URL: hub's Tailscale IP + port, e.g. `http://[REDACTED-TAILSCALE-IP]:3425`.

## Status check

`status.sh` runs on the control machine and checks each configured host.

The surface is organised by **top-level product group**. Each group owns a
set of components, and one wide table shows all of them at once.

Default overview (quick scan):

```text
HOST               SSH      tailscale magpie   t3       pi       dotfiles
------------------ -------- --------- --------- -------- -------- --------
instabox           UP       OK        OK       OK       OK       DRIFT
```

The groups come from [`lib/components.tsv`](lib/components.tsv), so the
overview always shows every group the deploy installs. Run
`./status.sh --list` for the current list and the components each group owns.

One leading column is not a group:

- **SSH** — can the host be reached.

Group columns:

- **tailscale** — Tailscale status (`OK`, `DEGRADED` when the process is up
  but its control connection is wedged, `AUTH` if login/stopped, `MISSING`)
- **magpie** — the Magpie group: provider, daemon and agent routing. `OK`
  only when all three are healthy; `PARTIAL` when the group is up but one
  part is not; `FAIL` when the provider or the daemon is broken
- **t3** — T3 CLI installed
- **pi** — the coding agent group: runtime, extensions and binary
  dependencies. `OK` only when all three are complete
- **dotfiles** — the dotfiles group: the synced tree at
  `~/.pi/agent/dotfiles` and the `~/.config` mirror the deploy writes from
  it (`dotfiles/.config/X` → `~/.config/X`). `OK` when the mirror matches
  the payload, `DRIFT` when it does not

Group drill-downs — one wide table per group:

```bash
./status.sh tailscale [host...]   # PRESENT, TAILSCALE_IP, STATE, ONLINE, HEALTH
./status.sh magpie [host...]      # PRESENT, PROVIDER, DAEMON, ROUTING, VERSION, SYNC/MODEL
./status.sh t3 [host...]          # PRESENT, SERVICE, MODE, VERSION
./status.sh pi [host...]          # PRESENT, EXTENSIONS, DEPENDENCIES, MISSING, RUNTIME, VERSION
./status.sh dotfiles [host...]    # REPO, SYNC, DRIFTED
```

The narrow per-component drill-downs (`provider`, `magpie-daemon`,
`agent-routing`, `extensions`, `ext-deps`, `dotfiles-repo`) are gone. Their
detail sits in the wide table above, and passing one of those names says
which group now owns it.

The overview prints a hint for these commands.

> **Without `dcg` the destructive-command guard fails open.** The `pi`
> group's `DEPENDENCIES` column reports whether it is present, and
> `deploy.sh` installs it by default. Without it the target runs every
> command unguarded and nothing warns.
## Pairing a T3 environment

`deploy.sh` installs the `t3 serve` service, but pairing is a separate,
deliberate step: it mints a short-lived token and publishes an endpoint that
only your machine can consume.

```bash
./t3-pair.sh                    # every configured host
./t3-pair.sh instabox-1         # one host
./t3-pair.sh --ttl 30m          # longer window to run the link command
./t3-pair.sh --no-link          # mint the token, print the link command
```

`deploy.sh` runs that pairing phase by default — peer links only, no
prompt — and `t3-pair.sh` is the manual path.

Tailscale is required. `t3 pair --tailscale` publishes the server over
Tailscale Serve HTTPS and mints the token against the `https://*.ts.net` URL,
so the pairing endpoint is reachable from any device on the tailnet. The
script fails with an explanation when no Serve endpoint is configured, rather
than minting a URL that cannot be reached.

The script links the environment into the local T3 Code app itself:

```text
  Environment URL : https://instabox-<host>.example.ts.net
  Pairing code    : <PAIRING_CODE>
  Expires         : <ISO-8601 timestamp>

  [OK] Linked instabox-1.
```

With `--no-link` it prints the command to run instead:

```text
  t3 environment link https://instabox-<host>.example.ts.net --pairing-code <PAIRING_CODE> --access full-access
```

Confirm the result with `t3 environment list`, and drop the link again with
`./t3-unpair.sh --host <host>`. `deploy.sh --uninstall <host>` drops it too, as
the last step of a full teardown, so removing a host is one command;
`t3-unpair.sh` stays useful when the remote is already gone and only the link
survives.

`deploy.sh` and `t3-pair.sh` turn on the "Linked environments" Labs setting
on both machines (control and target) when they link, so a fresh install
pairs without a trip to Settings → Labs.

`t3 pair` mints a second one-time credential alongside the token: an
`App link` (`t3code://…`) that adds the environment to the desktop app's
**Environments** switcher. There is no CLI for the app's encrypted
connection catalog, so adding the host there needs a human to approve the
link in the app. `deploy.sh` leaves that half alone: run
`./t3-pair.sh <host>` when you want the app's Environments entry, and it
mints and offers the app link for you.

The peer link and the app link are separate credentials. The peer link is
what `t3 environment list` shows; the app link is what puts the host in
the app's **Environments** list. A host can be peer-linked and still
missing from the app, and `deploy.sh` reports the peer link only — the
app link is never minted by a deploy. The summary names which hosts got a
peer link and which failed, and points at `./t3-pair.sh <host>` for the
rest.

Tokens expire, so re-run `t3-pair.sh` for a fresh one; revoke an
existing link in the remote's Settings → Connections.

A deploy that cannot pair a host says so, and says why, in a summary at
the end of the pairing phase. The summary repeats the cause so it
survives a long run or a piped log:

```text
  Pairing: 1 linked, 1 failed, 0 skipped
  (peer links only - ./t3-pair.sh <host> adds the app's Environments entry)
  instabox:work-box-01         linked         https://instabox-work-box-01.example.ts.net
  instabox:work-box-02         failed         tailscale control connection is unhealthy
```

The cause comes from the source that knows it: the remote's own
`PAIR_FAIL` line when the target could not mint a token, and the CLI's
error line when the local link failed. Pair the host again once the
cause is fixed: `./t3-pair.sh <host>`.

If pairing fails with `serve config denied`, the Tailscale node has no
operator set. `deploy.sh` grants it (`sudo tailscale set --operator=$USER`);
if you skipped that, run it on the target once.

## InstaBox sandboxes

The transport layer accepts `instabox:<name>` targets in addition to plain
SSH hosts. The machine lifecycle (create, start, stop, pause, resume,
delete) is managed by `providers/instabox.sh`.

```bash
# Create a sandbox and deploy
./providers/instabox.sh create dev-box --vcpus 4 --mem-mib 8192
./deploy.sh instabox:dev-box

# Check status / stop / start / pause / resume / delete
./providers/instabox.sh list
./providers/instabox.sh stop dev-box
./providers/instabox.sh start dev-box
./providers/instabox.sh suspend dev-box   # pause, keeping running programs
./providers/instabox.sh resume dev-box    # resume where it left off
./delete.sh instabox:dev-box              # uninstall + destroy sandbox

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

`suspend` pauses a running sandbox instead of stopping it: its programs are
kept and `resume` continues them where they left off. `./stop.sh
instabox:dev-box` and `./start.sh instabox:dev-box` are the same two verbs
at the top level. A paused sandbox does not wake on use — only `resume`
(or `start`, which boots fresh) brings it back.

`snapshot-restore` puts a sandbox's disks back to a snapshot's: the sandbox
keeps its ID, name and SSH configuration, but everything written to its disks
since the snapshot is gone. It gets new SSH host keys, so the provider
rewrites the local SSH entry and refreshes the recorded host key afterwards.
Add `--stopped` to leave the sandbox stopped after the restore.

The first `create` mints an SSH token and writes it as a managed `Host`
block in `ssh_config`; `ssh -F ssh_config <name>` then works as usual. The
`deploy.sh`, `status.sh` and `t3-pair.sh` scripts accept `instabox:<name>`
and `name` interchangeably.

### `delete.sh` — uninstall and destroy a sandbox

`delete.sh <target>` runs the uninstall first (remote T3 teardown,
component removal, local T3 link drop, managed SSH entry removal) and then
destroys the sandbox and its disk. The uninstall runs while the VM is alive,
so the cleanup can succeed; deleting the sandbox first would leave stale
local state behind.

A bare `delete.sh` is refused (exit 2) with usage and the discovered fleet
— destroying a disk is irreversible, so targets must be named or `--all`
typed. An absent target is reported and skipped, not a failure.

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
instabox-1         UP       OK        OK       OK       OK       OK
```

## Re-deploying

`deploy.sh` is idempotent: re-running it updates the provider, re-syncs
extensions/dotfiles, and re-applies agent routing. Safe to run repeatedly.

## Why so small?

This replaces a 4,000-line kit that re-implemented Magpie's native
backup/restore, sync, and library commands. See `docs/ADR-001-minimal-rewrite.md`.

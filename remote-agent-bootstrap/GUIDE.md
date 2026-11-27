# Remote Agent Bootstrap — Guide

Step-by-step walkthrough for first-time setup and ongoing use.

## Before you start

You need two machines:

| Machine | Role |
|---|---|
| **Hub** | The control machine where `magpie` runs the gateway (this repo's host). `deploy.sh` runs here. |
| **Target** | A remote Linux VM you want to bootstrapped. `deploy.sh` SSHes into it. |

On the **hub**, you need `ssh`, `scp`, `git`, and `magpie` on PATH.  
On each **target**, you need SSH access (key-based auth recommended) and `sudo` for package installs.

---

## Step 1: Get a gateway API key

On the hub machine:

```bash
magpie gateway-key list
magpie gateway-key add fleet
# → sk-magpie-abcdef...
```

Copy the key. You'll save it into `config.toml` in step 3.

If you already saved a key's secret, reuse it; `magpie gateway-key list` only shows a masked value, so otherwise run `magpie gateway-key add fleet` and save the printed key.

### The key must be allowed on the LAN

Magpie only accepts one gateway key from other machines, the one it calls the LAN key.
A key that works on `127.0.0.1` can still be refused on the hub's Tailscale IP.
Check which key the hub allows:

```bash
magpie --help | grep -i lan
magpie gateway-key list          # the GATEWAY KEY column shows the allowed one
```

If the hub refuses your key with `the API key ending in ... is not an enabled magpie
gateway key`, make the key you are deploying the LAN key in the hub's settings
(`lan`, `lanKey`, `lanKeyId` in `~/.config/magpie/settings.json`), then restart the
gateway process so it reloads the setting.

---

## Step 2: Find the gateway URL

The hub serves Magpie on its Tailscale IP, port 3425:

```bash
tailscale ip -4
# → [REDACTED-TAILSCALE-IP]   (example)
```

So `MAGPIE_GATEWAY_URL=http://[REDACTED-TAILSCALE-IP]:3425`.

Test it from the hub:

```bash
curl http://127.0.0.1:3425/v1/models
# → HTTP 200, list of models
```

From a target, test over Tailscale:

```bash
ssh <target> 'curl -s -o /dev/null -w "%{http_code}" http://[REDACTED-TAILSCALE-IP]:3425/v1/models'
# → 200
```

If you get `000` before the target joins Tailscale, continue through the deploy (it installs Tailscale and authenticates it) and run this check again afterwards; if the target should already be on the tailnet, fix Tailscale first.

---

## Step 3: Write the config file

```bash
mkdir -p ~/.config/remote-agent-bootstrap
```

Create `~/.config/remote-agent-bootstrap/config.toml` (parsed, never sourced):

```toml
[control]
MAGPIE_GATEWAY_KEY = "sk-magpie-abcdef..."
MAGPIE_GATEWAY_URL = "http://[REDACTED-TAILSCALE-IP]:3425"
TAILSCALE_AUTH_KEY = "tskey-auth-..."        # optional; the auth key secret
```

These three are the `[control]` keys, declared in `RB_CONTROL_KEYS`
(`lib/config.sh`).

- `MAGPIE_GATEWAY_KEY` — required. `deploy.sh` prompts for it interactively if missing and stdin is a TTY.
- `MAGPIE_GATEWAY_URL` — optional. Defaults to `http://127.0.0.1:3425` (only right if the target IS the hub).
- `TAILSCALE_AUTH_KEY` — optional. Without it, `deploy.sh` installs Tailscale but you must run `sudo tailscale up` manually on each target. The preflight does not check this key: no endpoint validates an auth key, so the target's own `tailscale up` is the test and it fails loudly when the key is rejected.
- InstaBox keys live under `[accounts.<name>]`, one table per account. Save each with:

  ```bash
  ./providers/instabox.sh auth --account work
  ```

  The account table is written as:

  ```toml
  [accounts.work]
  provider = "instabox"
  api_key = "ibk_..."
  ```

  `provider` is optional (an account without one is an InstaBox account),
  and the older `instabox_api_key` name is still read (ADR-012).

Get the Tailscale auth key from the Tailscale admin console → Settings → Keys → Generate auth key.

### A node keeps falling off the tailnet

If a target deploys cleanly and then drops off the tailnet hours later,
there are **two different faults** that look the same from the outside.
They need different repairs, and the repairs are not interchangeable, so
tell them apart before you act.

| | **Mode A — the node is gone** | **Mode B — the daemon is wedged** |
|---|---|---|
| Daemon journal | `404: node not found` | `PollNetMap: ... context canceled`, `health(warnable=not-in-map-poll)`, `mapresponse-timeout` |
| `tailscale status --json` | `Online: false`; local status alone is not enough | `Online: false`, `BackendState=Running`, `Self.ID` present |
| The control plane | no longer has the node | **still has the node** (`expired: null`, a recent `lastSeen` from a peer) |
| Repair | re-register the node | **restart `tailscaled`** |
| Node identity | changes | **preserved** |

Mode B is the common one for a fleet of sandboxes, because the fleet
auto-suspends when idle (30 minutes) and the daemon comes back holding a
stale long-poll: it keeps asking the coordination server for the network
map and the request is cancelled before it completes. The node never left
the tailnet. Restarting the daemon reconnects it in about a second.

**The kit repairs both, in that order.** `scripts/tailscale.sh` checks
`.Self.Online`; if the node is offline but still has an identity
(`BackendState` is not `NeedsLogin`/`Stopped`/`NoState` and `Self.ID` is
present), it restarts
`tailscaled` first and waits for the *same* node to come back, and it
only re-registers (`tailscale up --reset`) when the restart did not work
or the daemon has no identity left to preserve (`BackendState` is
`NeedsLogin`/`Stopped`/`NoState`, or `Self.ID` is empty). A healthy online
node is never touched.

That order matters: `tailscale up --reset` mints a **new node id**, so
healing a fleet by resetting every node changes every node's identity and
leaves the peers' view of each other stale. Mode B needs no reset, so
Mode B gets no reset.

#### Mode A: the tailnet's node-key policy

Mode A means the control plane dropped the node. It is usually the
tailnet's **node-key expiry policy**, not the auth key's expiry. The two
are easy to confuse, and the fix is different:

- The **auth key** is the door: it lets a new node in. Once a node is
  in, the auth key's own expiry stops mattering to it.
- The **node key** is the device's ongoing identity, and *that* is what
  the tailnet expires. The default is 180 days, and the admin console
  can shorten it to as little as a day.

You can see what the node carries on the host:

```bash
tailscale status --json | grep -o '"KeyExpiry":"[^"]*"'
```

On a healthy box that reads about 180 days after the node was created.
If it is much shorter, the tailnet is shortening it.

**The fix is in the admin console**, under Device management:

1. Check **Key Expiry**. If it is set to days rather than 180 days, that
   is the cause.
2. Check **Device approval**. If it is required, a re-registration waits
   for a human to approve it, which the daemon shows as
   `machineAuthorized=false; authURL=true`.
3. For fleet boxes, **disable key expiry for the device** (available on
   every plan) or move it to an ACL tag, which has key expiry disabled
   by default. These are headless servers; a browser login nobody sees
   is not a recovery plan.

The kit cannot check any of this from the host: `tailscale status --json`
reports `AuthKeyExpiry: null` for the local node, and no endpoint
validates an auth key or reports the tailnet's policy (ADR-015). What it
does do is repair the drop: it re-registers a node the control plane has
dropped, restarts a wedged daemon, and leaves an online node alone so
its identity is preserved.

#### Telling the two modes apart on a live host

```bash
# What identity does the local daemon think it has? BackendState=Running
# with a Self.ID means there is an identity to preserve; NeedsLogin or an
# empty ID means there is not. Neither proves the control plane still has
# the node — that is the next check.
tailscale status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); s=d.get("Self") or {}; print("BackendState:", d.get("BackendState")); print("Online:", s.get("Online")); print("ID:", s.get("ID"))'

# Is the node still in the control plane? Ask a peer on the same tailnet.
tailscale status --json | grep -o '"expired":[^,}]*'
```

A peer that lists the box with `expired: null` and a recent `lastSeen`
is telling you the control plane still has it — that is Mode B, and a
daemon restart is the whole fix. A daemon journal full of `node not
found` and a peer that no longer lists the node is Mode A.

**One measurement trap.** Counting `404` in the daemon journal also
matches the digits inside timing values like `usec=40440858622`. Count
`node not found` instead, and remember that the drop window opens exactly
when the sandbox resumes from its auto-suspend — a resumed daemon
re-registers and is judged against the tailnet's current policy, so a
wake is what exposes a policy problem that was already there.

The `config.toml` file lives outside the repo and is never committed.

---

## Step 4: Configure targets (ssh_config)

**For InstaBox targets you can skip this step.** `config.toml` is the only
prerequisite (ADR-014). The deploy runs over the InstaBox API, not SSH,
and an `instabox:` machine that does not exist yet is created for you
(ADR-013). The API key and a machine name are enough:

```bash
./remote-agent-bootstrap/deploy.sh instabox:dev-box
```

`./deploy.sh --all` and `./status.sh` discover InstaBox machines from the
declared fleet in `config.toml` and from the API.

You still need `ssh_config` for **traditional SSH hosts**, and it is
handy for InstaBox too: it lets you `ssh` a machine by hand. Create
`~/.config/remote-agent-bootstrap/ssh_config` using standard OpenSSH syntax. You can specify custom keys, ports, users, and aliases without modifying `~/.ssh/config`:

```sshconfig
Host instabox
  HostName ssh.instabox.sh
  Port 2222
  User ibssh_zhgrrsy6onceyptfde744nd5w4
  IdentityFile ~/.ssh/id_ed25519

Host cloud-vm-a
  HostName 203.0.113.10
  User ubuntu
  IdentityFile ~/.ssh/id_rsa_cloud
```

`deploy.sh` and `status.sh` automatically detect this file and pass `-F ~/.config/remote-agent-bootstrap/ssh_config` to `ssh`.

`./deploy.sh --all` and `./status.sh` extract simple host aliases (`instabox`, `cloud-vm-a`) from `ssh_config`. If the config uses wildcard or negated `Host` patterns (e.g. `Host !excluded *`), list targets explicitly instead.

Test SSH using your isolated config:

```bash
ssh -F ~/.config/remote-agent-bootstrap/ssh_config instabox 'echo ok'
# → ok
```

If any fail, fix SSH access before running `deploy.sh`.

---

## Step 5: Deploy

Deploy to one host:

```bash
./remote-agent-bootstrap/deploy.sh --host laptop-vm
```

Or all hosts in `ssh_config` (this is also the default when you pass no host):

```bash
./remote-agent-bootstrap/deploy.sh
```

What `deploy.sh` does per host, in order:

1. **SSH check** — confirms the target is reachable.
2. **Tailscale** — installs if missing, starts `tailscaled`, authenticates with your auth key (staged via a 0600 temp file, never in `ps`).
3. **Magpie** — installs the binary if missing (`--tui`).
4. **Magpie web daemon** — `magpie daemon install --web --lan` plus `magpie daemon restart`, with `loginctl enable-linger` so it survives logout.
5. **Provider** — adds `remote-magpie` provider `hub` pointing at your gateway, then runs `magpie provider test hub` to verify all 4 API surfaces.
6. **Agent routing** — sets key agents (pi, claude, codex, opencode, dsh, hermes) to `hub/group/router-coding`.
7. **Coding agent runtime** — installs coding agent (`pi`, via `@earendil-works/pi-coding-agent`). Select a different one with `--coding-agent <name>`.
8. **T3 Code** — installs the headless CLI and runs `t3 serve --host 127.0.0.1 --port 3773` as a systemd user service, and grants the Tailscale node operator role so `t3 pair --tailscale` can publish the endpoint.
9. **Extensions and dotfiles** — syncs tracked Pi extensions and repo dotfiles to `~/.pi/agent/` on the target via `git archive`, then mirrors `dotfiles/.config/` into the target's `~/.config/` so the tracked tree is live.
10. **Extension binary dependencies** — installs the external binaries the synced extensions call, chiefly `dcg` (the destructive-command guard) and `pueue`. Without `dcg` the guard **fails open**: the target runs every command unguarded and nothing warns.

Every step runs on every deploy. There are no opt-out flags: the installed
set is exactly the registry, so a target is never half-configured because a
flag was forgotten.

The order comes from [`lib/components.tsv`](lib/components.tsv), the same
registry `status.sh` reads. Every component the deploy installs is reported
there, and `scripts/check-components.sh` fails the build if the two ever
disagree.

Re-running is safe — every step is idempotent.

---

## Step 6: Verify

On each target:

```bash
magpie provider test hub       # should pass all 4 API surfaces
magpie ls                       # agents should show hub/ models
pi --list-models                # should list hub gateway models
```

Or check from the hub:

```bash
./remote-agent-bootstrap/status.sh                  # compact overview
./remote-agent-bootstrap/status.sh --list           # the group registry
./remote-agent-bootstrap/status.sh magpie           # provider/daemon/routing/sync detail
./remote-agent-bootstrap/status.sh tailscale        # tailscale state/IP/version
./remote-agent-bootstrap/status.sh t3               # t3 install/service/version
./remote-agent-bootstrap/status.sh pi               # runtime/extensions/dependencies detail
./remote-agent-bootstrap/status.sh dotfiles         # dotfile mirror state: ~/.config vs the synced payload
```

The overview shows `SSH` and one column per top-level group (`tailscale`,
`magpie`, `t3`, `pi`, `dotfiles`). The drill-downs drop the SSH column,
which the overview already covers. See
[README.md](README.md#status-check) for what each column means.

### Prove the whole install and removal path

The commands above check the stack from the target's side. To prove that the
deploy installs every component and that the uninstall removes every one of
them, run the fleet verifier:

```bash
cd remote-agent-bootstrap
./scripts/verify-fleet.sh --doctor instabox:work-box-01   # read-only: is it worth driving?
./scripts/verify-fleet.sh --doctor --all                  # read-only: the whole fleet
./scripts/verify-fleet.sh instabox:work-box-01             # deploy, check, uninstall, check, restore
```

The verifier asks the host what it holds, runs the real `deploy.sh`, asks
again, runs the real `uninstall.sh`, asks again, and deploys once more to
restore the host. It compares against what the deploy owned, read from the
install markers — so a host that already had Tailscale keeps it and is not
reported as a failure.

`--doctor` is the cheap first check: it confirms the config is there, the
target is reachable, and its Tailscale state is healthy if installed (absence is
accepted because the deploy installs it). A stale Tailscale
node is the most common reason for a whole host failing at once, and the
doctor names it. It changes nothing.

`--doctor --all` reports every target the configured accounts know about:

```
Discovered targets: instabox:work-box-01 instabox:work-box-02
  ok   the config is at ~/.config/remote-agent-bootstrap/config.toml
  ok   instabox:work-box-01 is reachable
  ok   instabox:work-box-01 is on the tailnet
  ok   instabox:work-box-02 is reachable
  ok   instabox:work-box-02 is on the tailnet

OK: the fleet is worth driving
```

The run is destructive in the middle. Use a disposable host.

---

## Step 7: Pair a T3 environment

The deploy pairs by itself: after installing the stack on every host it
mints a peer-link token on each target and links it into your local T3
Code app, so `deploy.sh` alone leaves the host usable from the `t3` CLI.
Skip it with `--no-pair` and pair later with `t3-pair.sh`, which is also
the way to re-pair when a token has expired — and the way to add the
app's **Environments** entry, which `deploy.sh` deliberately does not
mint:

```bash
./remote-agent-bootstrap/t3-pair.sh              # every configured host
./remote-agent-bootstrap/t3-pair.sh instabox-1   # one host
./remote-agent-bootstrap/t3-pair.sh --no-link    # mint the token only
```

Pairing mints two credentials, and they are separate:

- The **peer link** makes the host usable from the `t3` CLI. It shows up
  in `t3 environment list`.
- The **app link** (`t3code://`) puts the host in the T3 Code app's
  **Environments** list. It is one-time, and a human has to click
  **Allow**.

Only the app link fills the app's list, so `t3-pair.sh` prints it and
tries to open it — `deploy.sh` leaves that half to you because the app
asks for one human **Allow** per environment, which does not belong in
a scripted deploy. If the app did not come to the foreground, the
printed link is the way to use it — there is no second copy of it.

A **peer link expires**. The CLI records the date, and when it passes the
environment stops being reachable and the app's list shows an error with
no explanation. The deploy's final summary therefore prints the expiry of
every link it made, so the date is in front of you before it matters:

```text
  ------------------------------------------------------------
    Peer link expiry — re-pair before these dates
  ------------------------------------------------------------
    instabox:work-box-01              2026-12-17T16:30:13.177Z
    instabox:work-box-02              2026-12-17T16:37:03.151Z
  ------------------------------------------------------------
    A peer link that expires needs ./t3-pair.sh <host> to pair again.
```

Re-pairing is the same command as pairing: `./t3-pair.sh <host>`.

The two credentials get **different tokens**, because a pairing token is
single-use: the first client to redeem it consumes it, and a second
redemption is refused with `auth_invalid`. The peer link and the app are
two clients, so the kit mints twice — one token for each. `t3 pair`
mints one token and prints an app link carrying that same token, so
using a single `t3 pair` output for both would leave one of them dead:
the peer link consumes the token, and the app then gets `auth_invalid`
and reports **"The environment credential is invalid."**

`deploy.sh` pairs the peer link only — no prompt, no terminal needed.
A host that already has a peer link is reported and skipped; a host that
failed to deploy is never offered:

```text
  ------------------------------------------------------------
    Pairing T3 environments (peer links)

    Each host below becomes a peer link (Labs "Linked environments").
    The app's Environments catalog is separate: ./t3-pair.sh <host>
    mints and offers the app link when you want it.
  ------------------------------------------------------------

        [OK] linked (Linked environments): https://instabox-work-box-01.example.ts.net
        [OK] already linked: instabox-work-box-02
```

The phase ends with a summary that names what happened to every host and
why. The cause is repeated there on purpose: the detail lines above are
the first thing a long run scrolls away, and a summary that says only
"failed" sends the operator back through the whole output to find out
why.

```text
============================================================
  Pairing: 1 linked, 1 failed, 0 skipped
  (peer links only - ./t3-pair.sh <host> adds the app's Environments entry)
------------------------------------------------------------
  instabox:work-box-01         linked         https://instabox-work-box-01.example.ts.net
  instabox:work-box-02         failed         tailscale control connection is unhealthy
============================================================
  Fix the cause above, then pair again: ./t3-pair.sh <host>
```

A pairing failure does not fail the deploy: the stack is installed, and
`./t3-pair.sh <host>` pairs the host later. A failed pairing is still
reported loudly, and now with its cause.

Tailscale is required. `t3 pair --tailscale` publishes the server over
Tailscale Serve HTTPS and mints the token against the `https://*.ts.net` URL.
The script links the environment into your local T3 Code app itself:

```text
  Environment URL : https://instabox-<host>.<tailnet>.ts.net
  Pairing code    : <PAIRING_CODE>
  Expires         : <ISO-8601 timestamp>

  [OK] Linked instabox-1.
```

`deploy.sh` and `t3-pair.sh` also turn on the "Linked environments" Labs
setting on both machines (control and target) when they link, so a fresh
install pairs without a trip to Settings → Labs.

`t3 pair` mints a second one-time credential alongside the token: an
`App link` (`t3code://…`) that adds the environment to the desktop app's
environment switcher. There is no CLI for the app's encrypted connection
catalog, so deploy prints the link for you to open — the app asks for one
confirmation, then stores the environment itself.

The two credentials are separate, and a host can have one without the
other:

| Credential | What it does | How you get it |
| --- | --- | --- |
| The peer link | `t3 environment list` shows the host; the CLI can reach it | `t3 environment link`, run by the deploy |
| The app link | The host appears in the app's **Environments** list | `./t3-pair.sh <host>`, which mints and offers the `t3code://` link, then **Allow** |

So a host can be peer-linked and still missing from the app — that is the
normal state after a `deploy.sh`. The deploy pairs the peer link only and
never mints an app link: the app's **Allow** is a human step, and a
scripted deploy cannot (and should not) click it. When you want the app's
Environments entry, run `./t3-pair.sh <host>` — it mints a fresh app link
even for a host that is already peer-linked, because the app has no other
reason to list it. The link is printed as well as opened, so it can be
opened again — it is one-time, and "open it again" is exactly what you
need when the app does not come to the foreground.

Until a human clicks **Allow**, the host is still missing from the app.
That approval cannot be automated from here, and the deploy does not
pretend otherwise: it leaves the app link to `./t3-pair.sh` and says so.

With `--no-link` it prints the `t3 environment link` command for you to run
by hand instead:

```text
  t3 environment link https://instabox-<host>.<tailnet>.ts.net --pairing-code <PAIRING_CODE> --access full-access
```

Confirm the result with `t3 environment list`, and drop the link again with
`./remote-agent-bootstrap/t3-unpair.sh --host <host>`.

Tokens expire (default `--ttl 15m`), so re-run `t3-pair.sh` for a fresh one.
Revoke an existing link in the remote's Settings → Connections.
---

## Ongoing use

| Task | Command |
|---|---|
| Re-deploy all hosts | `./remote-agent-bootstrap/deploy.sh` |
| Deploy one host | `./remote-agent-bootstrap/deploy.sh --host <host>` |
| Check fleet health | `./remote-agent-bootstrap/status.sh` (overview) / `./remote-agent-bootstrap/status.sh magpie|tailscale|t3` |
| Pair a T3 environment | `./remote-agent-bootstrap/t3-pair.sh [host...]` |
| Pause the fleet (programs kept) | `./remote-agent-bootstrap/stop.sh` (or `stop.sh instabox:<name>` for one) |
| Resume the fleet | `./remote-agent-bootstrap/start.sh` (or `start.sh instabox:<name>` for one) |
| Start a box that does not exist yet | `./remote-agent-bootstrap/start.sh instabox:<name>` (creates it) |
| Add a host | Append a `Host` block to `~/.config/remote-agent-bootstrap/ssh_config` |
| Rotate gateway key | Update `MAGPIE_GATEWAY_KEY` in `config.toml`, re-run `deploy.sh` |
| Install an extra tool | Add its name to `[packs] enabled` in `config.toml`, then re-run `deploy.sh` |

### Extra tools (packs)

The kit installs what every target needs. When you want one more app or CLI
on your boxes - `agent-browser` is the shipped example - add it to
`[packs]` in `config.toml` instead of editing the registry:

```toml
[packs]
enabled = ["agent-browser"]
```

Then re-run `./remote-agent-bootstrap/deploy.sh`. `status.sh` gains a
`packs` column, and `./remote-agent-bootstrap/status.sh packs` shows each
host's pack state. `./remote-agent-bootstrap/deploy.sh --uninstall` removes
packs before the components, in reverse order. A pack you write yourself
lives in `~/.config/remote-agent-bootstrap/deploy/<name>/`; the contract is
in `docs/ADR-018-custom-packs.md`.

---

## InstaBox sandboxes (optional)

Instead of managing a machine yourself, you can let InstaBox create one and
reach it over its API.

### 1. Save the API key

```bash
./remote-agent-bootstrap/providers/instabox.sh auth --account work
```

It prompts for the key, verifies it against the API, and writes it under
`[accounts.work]` in `config.toml` with mode 0600. The account table is
written as `provider = "instabox"` plus `api_key = "..."`; an account
already saved with the older `instabox_api_key` name is migrated to that
layout when it is written again (ADR-012).

### 2. Create a sandbox

You have two ways to create one.

**Let the deploy do it (ADR-013).** Name the machine and deploy:

```bash
./remote-agent-bootstrap/deploy.sh instabox:dev-box
```

If the account has no machine with that name, the deploy creates it,
waits for it to run, and deploys to it. The account that should own it
must be unambiguous: with one account configured it is that one, and
with several, name it:

```bash
./remote-agent-bootstrap/deploy.sh instabox:dev-box --account work
```

`--no-create` turns creation off, so the deploy only uses machines that
already exist. `--dry-run` prints what it would do and creates nothing.

**Or use the provider directly:**

```bash
./remote-agent-bootstrap/providers/instabox.sh create --name dev-box --account work
```

The sandbox comes up running, and its SSH entry is written as a managed
`Host` block in `~/.config/remote-agent-bootstrap/ssh_config`. From then on
`ssh -F ~/.config/remote-agent-bootstrap/ssh_config dev-box` works.

Note: a sandbox is billed from the moment it exists. `deploy.sh` reports
every machine it creates. To remove one:

```bash
./remote-agent-bootstrap/providers/instabox.sh delete dev-box
```

`create` also declares the machine in `config.toml`, under the account
that owns it:

```toml
[[accounts.work.machines]]
name = "dev-box"
```

That declaration is the operator's stated fleet. `deploy.sh --all` and
`status.sh` find the machine through it, with no `ssh_config` involved.

### 3. Reconcile the fleet

Machines made outside the kit — in the InstaBox console, say — are not
declared yet. `sync` adds them:

```bash
./remote-agent-bootstrap/providers/instabox.sh sync
```

It adds what the API knows and reports what the file declares but the
API does not:

```
ACCOUNT  work
  dev-box                declared
  other-box              MISSING (declared, but the API does not know it)
```

A declaration the API does not know is reported, never removed: the
file is your intent, and only `delete` removes a declaration.

### 3. Deploy to it

```bash
./remote-agent-bootstrap/deploy.sh instabox:dev-box
```

`instabox:` selects the InstaBox transport. `deploy.sh`, `status.sh` and
`t3-pair.sh` all accept it, and they take the same flags as an SSH host.

### 4. Manage the lifecycle

```bash
./remote-agent-bootstrap/providers/instabox.sh list
./remote-agent-bootstrap/providers/instabox.sh stop    dev-box
./remote-agent-bootstrap/providers/instabox.sh start   dev-box
./remote-agent-bootstrap/providers/instabox.sh suspend dev-box
./remote-agent-bootstrap/providers/instabox.sh resume  dev-box
./remote-agent-bootstrap/providers/instabox.sh delete  dev-box
```

`stop` keeps the SSH entry, so `start` brings the same host back. `suspend`
pauses a running sandbox instead — its programs are kept, and `resume`
continues them where they left off. `./remote-agent-bootstrap/stop.sh` and
`./remote-agent-bootstrap/start.sh` are the same two verbs at the top
level, and with no arguments they act on the whole discovered fleet —
pause or resume is a batch operation, so the fleet is the default and a
named target narrows the run. `start.sh` also checks each sandbox's
Tailscale control connection once it is up, and reports a wedged
node with the fix instead of declaring the box healthy. A paused sandbox
does not wake on use — only `resume` (or `start`) brings it back. `delete` removes the sandbox and its SSH entry. `delete` asks you
to type the sandbox name to confirm, unless you pass `--yes`.

A box that does not exist yet is created when you **name** it:
`start.sh instabox:new-box` creates it, deploys it and pairs it. A bare
`start.sh` never creates anything — a machine in the fleet that is not
created is reported and skipped, because creating a sandbox costs money
and a batch command should not spend it for you.

### 5. Snapshots: the way back

```bash
# Save the sandbox's system files and storage
./remote-agent-bootstrap/providers/instabox.sh snapshot dev-box --snapshot-name dev-base

# List what you have
./remote-agent-bootstrap/providers/instabox.sh snapshots

# Put a sandbox's disks back to a snapshot's, in place
./remote-agent-bootstrap/providers/instabox.sh snapshot-restore dev-box --snapshot dev-base

# Or seed a new sandbox from the snapshot
./remote-agent-bootstrap/providers/instabox.sh create dev-box2 --snapshot dev-base

# Delete a snapshot you no longer need
./remote-agent-bootstrap/providers/instabox.sh snapshot-delete dev-base
```

`snapshot-restore` is destructive by design: everything written to the
sandbox's disks since the snapshot is gone, running programs included. It
asks you to type the sandbox name, unless you pass `--yes`. The sandbox keeps
its ID, name and SSH configuration, but it gets **new SSH host keys**, so the
provider rewrites the local SSH entry and refreshes the recorded host key
afterwards. Add `--stopped` to leave the sandbox stopped after the restore.

`snapshot-delete` refuses to delete a snapshot that a live sandbox was
created from, because the sandbox's data is cleaned up once no sandbox needs
the snapshot. Pass `--yes` to confirm anyway, or delete that sandbox first.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Cannot SSH to <host>` | SSH alias doesn't resolve, key missing, target down | Check `ssh_config`, test `ssh -F ~/.config/remote-agent-bootstrap/ssh_config <host> 'echo ok'`. The kit passes `-F` only when that file exists; a host configured in `~/.ssh/config` alone is reached with plain `ssh <host>` |
| `MAGPIE_GATEWAY_KEY not set` | No `config.toml`, no env var, not a TTY | Set `MAGPIE_GATEWAY_KEY` in `config.toml` or export it |
| `Provider setup failed` | Wrong URL, wrong key, gateway unreachable | Verify `MAGPIE_GATEWAY_URL` from target: `curl <url>/v1/models` |
| `Tailscale: NEEDS AUTH` | `TAILSCALE_AUTH_KEY` missing or invalid | Add key to `config.toml`, or run `sudo tailscale up` manually on target |
| `tailscale` column reads `DEGRADED` | tailscaled is up but its control connection is wedged (long-poll dead; Serve HTTPS times out) | On the target: `sudo systemctl restart tailscaled`; then re-run `./status.sh tailscale` |
| `magpie provider test hub` fails | Gateway not serving, key invalid | On the target (the provider `hub` is configured there): `magpie provider test hub`; on the hub: `curl http://127.0.0.1:3425/v1/models` |
| `401 ... is not an enabled magpie gateway key` from a target, but `200` on the hub's `127.0.0.1` | The key is not the hub's LAN key, so the hub refuses it from another machine | See "The key must be allowed on the LAN" above; point the hub's `lanKey` at that key and restart the gateway |
| Extensions not synced | `PI_AGENT_DIR` wrong, repo not at `~/.pi/agent` | Export `PI_AGENT_DIR=/path/to/repo` before running `deploy.sh` or `status.sh` |
| `MAGPIE MISSING` in status | `magpie` not on the remote non-interactive PATH | The probe exports `~/.local/bin` and `~/.magpie/bin`; if magpie lives elsewhere, add it to the remote PATH |
| `DAEMON DOWN` in `./status.sh magpie` | The Magpie daemon service is not running | On the target: `magpie daemon status`, then `magpie daemon install --web --lan && magpie daemon restart` |
| `T3 MISSING` in overview / `./status.sh t3` | The `t3` CLI is not installed | Re-run `deploy.sh` (T3 is always installed), or check `~/.local/bin/t3` on the target |
| `MODE: gui` in `./status.sh t3` but should be `daemon` | T3 is running in GUI mode instead of daemon mode | On the target: stop the GUI process and run `t3 serve` for headless daemon mode |
| `t3 pair` fails with `TailscaleServeFailedError` or `serve config denied` | The Tailscale node has no operator, so `tailscale serve` is refused | On the target: `sudo tailscale set --operator=$USER`. `deploy.sh` does this for you |

---

## Security notes

- `config.toml` contains your gateway API key and Tailscale auth key. Keep it out of git — it lives in `~/.config/`, outside the repo.
- `deploy.sh` stages secrets to the target via stdin (0600 temp files) and deletes them after use. They never appear in `ps` output.

---

## What's deliberately out of scope

- **Uninstall** — `./deploy.sh --uninstall <host>` (or `./uninstall.sh <host>`,
  the same thing as a command of its own) tears down what the deploy
  installed: Magpie and its daemon, pi and its global package, t3, the
  extension binaries (dcg, pueue, pueued), the synced extensions and
  mirrored dotfiles, the user services, logind lingering when the deploy
  turned it on, Tailscale when the deploy installed it, and the
  control-plane side (the local T3 link and the remote Tailscale Serve
  mapping). Two things survive on purpose: pi's own data directory
  (`~/.pi/agent` — settings and session history, so the deploy's
  `npmCommand` key stays with it), and a `tailscale set --operator` grant on
  a host whose Tailscale predates the deploy.
- **Web console** — removed; `status.sh` covers fleet health.
- **Parallel deployment** — `deploy.sh` stays sequential.

The old 4,000-line kit is preserved on branch `feat/remote-agent-bootstrap-kit` if you ever need those features again.

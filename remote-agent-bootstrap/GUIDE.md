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

Copy the key. You'll paste it into `config.env` in step 3.

If you already have a key, `magpie gateway-key list` shows it. Do not create a new one unless you want to rotate.

---

## Step 2: Find the gateway URL

The hub serves Magpie on its Tailscale IP, port 3425:

```bash
tailscale ip -4
# → 100.94.91.88   (example)
```

So `MAGPIE_GATEWAY_URL=http://100.94.91.88:3425`.

Test it from the hub:

```bash
curl http://127.0.0.1:3425/v1/models
# → HTTP 200, list of models
```

From a target, test over Tailscale:

```bash
ssh <target> 'curl -s -o /dev/null -w "%{http_code}" http://100.94.91.88:3425/v1/models'
# → 200
```

If you get `000`, Tailscale isn't reachable from that target yet — fix Tailscale first.

---

## Step 3: Write the config file

```bash
mkdir -p ~/.config/remote-agent-bootstrap
```

Create `~/.config/remote-agent-bootstrap/config.env`:

```bash
MAGPIE_GATEWAY_KEY=sk-magpie-abcdef...
MAGPIE_GATEWAY_URL=http://100.94.91.88:3425
TAILSCALE_AUTH_KEY=tskey-auth-...        # optional
```

- `MAGPIE_GATEWAY_KEY` — required. `deploy.sh` prompts for it interactively if missing and stdin is a TTY.
- `MAGPIE_GATEWAY_URL` — optional. Defaults to `http://127.0.0.1:3425` (only right if the target IS the hub).
- `TAILSCALE_AUTH_KEY` — optional. Without it, `deploy.sh` installs Tailscale but you must run `sudo tailscale up` manually on each target.

Get the Tailscale auth key from the Tailscale admin console → Settings → Keys → Generate auth key.

The `config.env` file lives outside the repo and is never committed.

---

## Step 4: Configure targets (ssh_config)

Create `~/.config/remote-agent-bootstrap/ssh_config` using standard OpenSSH syntax. You can specify custom keys, ports, users, and aliases without modifying `~/.ssh/config`:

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

If you don't create a `vms.txt`, `./deploy.sh --all` and `./status.sh` automatically extract the host names (`instabox`, `cloud-vm-a`) from `ssh_config`.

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

Or all hosts in `vms.txt`:

```bash
./remote-agent-bootstrap/deploy.sh --all
```

What `deploy.sh` does per host, in order:

1. **SSH check** — confirms the target is reachable.
2. **Tailscale** — installs if missing, starts `tailscaled`, authenticates with your auth key (staged via a 0600 temp file, never in `ps`).
3. **Magpie** — installs the binary if missing.
4. **Provider** — adds `remote-magpie` provider `hub` pointing at your gateway, then runs `magpie provider test hub` to verify all 4 API surfaces.
5. **Extensions** — `git archive HEAD extensions dotfiles | ssh tar -x` syncs tracked Pi extensions and dotfiles to `~/.pi/agent/` on the target.
6. **Library** — runs `magpie library sync` on the target.
7. **Agent routing** — sets key agents (pi, claude, codex, opencode, dsh, hermes) to `hub/group/router-coding`.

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
./remote-agent-bootstrap/status.sh
```

Expected output:

```
HOST                 SSH        MAGPIE     PROVIDER   AGENTS
-------------------- ---------- ---------- ---------- ----------
laptop-vm            UP         OK         OK         6
```

---

## Ongoing use

| Task | Command |
|---|---|
| Re-deploy all hosts | `./remote-agent-bootstrap/deploy.sh --all` |
| Deploy one host | `./remote-agent-bootstrap/deploy.sh --host <host>` |
| Check fleet health | `./remote-agent-bootstrap/status.sh` |
| Add a host | Append it to `~/.config/remote-agent-bootstrap/vms.txt` |
| Rotate gateway key | Update `MAGPIE_GATEWAY_KEY` in `config.env`, re-run `deploy.sh` |
| Override host list | `VMS_FILE=/path/to/file ./status.sh` |

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Cannot SSH to <host>` | SSH alias doesn't resolve, key missing, target down | Check `~/.ssh/config`, test `ssh <host>` manually |
| `MAGPIE_GATEWAY_KEY not set` | No `config.env`, no env var, not a TTY | Set `MAGPIE_GATEWAY_KEY=` in `config.env` or export it |
| `Provider setup failed` | Wrong URL, wrong key, gateway unreachable | Verify `MAGPIE_GATEWAY_URL` from target: `curl <url>/v1/models` |
| `Tailscale: NEEDS AUTH` | `TAILSCALE_AUTH_KEY` missing or invalid | Add key to `config.env`, or run `sudo tailscale up` manually on target |
| `magpie provider test hub` fails | Gateway not serving, key invalid | On hub: `magpie provider test hub`; on target: `curl <url>/v1/models` |
| Extensions not synced | `PI_AGENT_DIR` wrong, repo not at `~/.pi/agent` | Set `PI_AGENT_DIR=/path/to/repo` in `config.env` |

---

## Security notes

- `config.env` contains your gateway API key and Tailscale auth key. Keep it out of git — it lives in `~/.config/`, outside the repo.
- `deploy.sh` stages secrets to the target via stdin (0600 temp files) and deletes them after use. They never appear in `ps` output.
- `vms.txt` lists real SSH hostnames — it is intentionally not committed to the repo.

---

## What's deliberately out of scope

- **T3 Code pairing** — use `t3 pair --tailscale` manually on targets that need it.
- **Uninstall** — use `magpie uninstall --yes` on the target.
- **Web console** — removed; `status.sh` covers fleet health.
- **Dry-run fingerprinting** — removed; `deploy.sh` is idempotent so re-running is safe.

The old 4,000-line kit is preserved on branch `feat/remote-agent-bootstrap-kit` if you ever need those features again.

# ADR-014: Serve the Operator Console as a Loopback Web UI

## Status

Accepted — implemented as `app.py` + `web_api.py` + `ui/index.html` (2026-11-12).

## Context

`main.sh` drives the fleet from an interactive Bash menu. That works, but the
menu's structure has been growing: the prototype console for this kit reached
nine top-level screens, a per-host fleet table, an environment-variable grid
with per-host scope, a script editor with a saved-script library, and a batch
runner. None of that fits the `read -p` + `case` loop well.

Three ways out of a pure-Bash menu were considered.

### Option A — a browser UI on the control machine

`main.sh` keeps every action it has today. A Python stdlib HTTP server binds
`127.0.0.1`, serves an HTML console, and runs the existing shell actions on
request.

### Option B — a curses TUI on the control machine

Interactive terminal UI, either hand-rolled with `read` or with a framework
such as `dialog`/`whiptail` (both already present on the control machine).

### Option C — keep the Bash menu and extend it

Add screens to the `case` statement as they are needed.

## Decision

**Option A.** The console is served on `127.0.0.1` by a Python stdlib server
and opens in the operator's browser.

Option B was rejected because mouse support over SSH and inside TMUX is
unreliable, and because a curses grid cannot present a live log stream, a
per-host status table, or a script editor with a readable diff.

Option C was rejected because the cost is not linear. Adding a screen to a
`case` statement means a prompt, a validation branch, an invalid-input path,
and a Back affordance — and the same shape is then re-implemented on every
submenu. The prototype reached 23 numbered buttons and 14 distinct screens
before the number-key scheme was abandoned; that surface was the argument for
a web UI in the first place.

ADR-002 forbids GUI dependencies on the **target** VMs, because they are
headless cloud machines with no GTK, WebKit, or X11. That constraint does not
apply here: this server runs on the **control** machine, which already has a
browser and a Python 3 interpreter. Nothing is installed on the targets.

### The seam is the shell, not a rewrite

The web server does not reimplement fleet logic. Each API action runs
`main.sh` with a flag that already exists:

| API action | Shell equivalent |
|---|---|
| `dry-run` | `./main.sh --dry-run` |
| `emit-plan` | `./main.sh --emit-plan` |
| `fleet-status` | `./main.sh --fleet-status` |

So the web UI can do nothing the CLI cannot. When `main.sh` grows an action,
the API grows an entry; when it changes, both paths change together.

### The console shows measured state only

The first version of the console was a prototype with nine screens whose
content was fabricated: a hardcoded fleet of invented hosts with invented
addresses, architectures, latencies and versions, an environment-variable grid
holding invented keys, pairing tokens that were never issued, and progress
bars that animated without anything running. It looked like a working fleet
tool and would have been mistaken for one.

Those screens were deleted. The console now renders only what `main.sh`
measures:

- The fleet table comes from `./main.sh --fleet-status`, which SSHes to each
  target and reports reachability, OS, arch, and installed software.
- A field with no measurement is `null` in the JSON and `—` in the table. It
  is never a placeholder value, and never a guess.
- Actions run the real flags and stream their real output over SSE.

The measurement deliberately lives in the Bash layer rather than in Python.
`main.sh` already owns target parsing and SSH probing; putting the probe
behind `--fleet-status` means the browser reports exactly what the CLI
reports and cannot drift from it. The richer screens are not coming back
unless each one has a real source to read from.

### Only non-interactive actions are exposed

`deploy_targets` prompts for the Magpie gateway URL, the gateway API key, and
the Tailscale auth key. `uninstall_targets` prompts for a yes/no confirmation.
Neither is reachable from the browser:

- The API runs `main.sh` with no TTY. A `read -p` there blocks forever on
  stdin, so the request would hang rather than fail.
- A browser must never hold fleet credentials. The gateway API key and the
  Tailscale auth key grant access to the whole fleet; putting them in a page
  that a browser may cache, log, or sync is a materially worse risk than
  typing them into a terminal.

The API therefore exposes exactly `dry-run`, `emit-plan`, and `fleet-status`.
Deploy and uninstall stay terminal-only, and the console says so instead of
pretending the button exists.

### Loopback and token

The server binds `127.0.0.1` only. It is not reachable from the network and
is never port-forwarded. Every request must also carry a token generated at
startup and printed to the console, so another process on the same machine
cannot drive the API by guessing the port. The port itself is chosen by the
OS (`--port 0`), so two concurrent sessions do not collide.

## Consequences

- The fleet kit gains a browser-based console without adding a runtime
  dependency. Python 3 standard library only; `python3` was already a hard
  requirement of `main.sh`.
- The operator needs a browser on the control machine. It already had one.
- Deploy and uninstall remain a two-step experience: inspect in the browser,
  act in the terminal. This is a deliberate friction, not an oversight.
- The console HTML is a committed asset. It carries no fleet details at all:
  the hosts it shows are read at runtime from `vms.txt`, which is gitignored
  precisely because it names real SSH hosts. A test fails the build if a live
  hostname, address, or mock host ever appears in the HTML.
- Live output is streamed over Server-Sent Events, not request/response. A
  fleet probe takes long enough that a synchronous response would time out
  and lose the operator's view of progress.

## Alternatives reconsidered

- **A framework** (FastAPI, Flask). Both need an install. The stdlib server
  is a few hundred lines and needs nothing, in a kit whose whole point is
  that it runs with one `python3` and a `bash`.
- **A separate web app repository.** The UI and the API are one feature; two
  repositories would split the change and double the review surface.
- **Exposing deploy with a credential form.** Rejected for the reasons above.
  If it is ever needed, the credentials should go to a file on disk that
  `main.sh` reads, never through the page's JavaScript state.

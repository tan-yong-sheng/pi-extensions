# ADR-003: The user surface — few entrypoints, and a way to undo it

## Status

Accepted — implemented as `providers/instabox.sh {snapshot,snapshots,create --bootstrap}`
and `deploy.sh --uninstall` (2026-11-13).

Amends ADR-001, which dropped the uninstall script; see "Changes to ADR-001".

## Context

ADR-001 replaced a 4,081-line fleet kit with three scripts and said so plainly:

> Drop: interactive menus, dry-run fingerprinting, web console, uninstall script…

and set the contract as:

> Deploy is one command per host: `MAGPIE_GATEWAY_KEY=... ./deploy.sh <host>`

Two gaps have since appeared.

**The surface grew a fourth entrypoint.** ADR-002 added the transport seam and,
with it, a provider lifecycle CLI. The toolkit now has four top-level scripts:
`deploy.sh`, `status.sh`, `t3-pair.sh`, `providers/instabox.sh`. Each does one
job, but the operator now has to know which of four files holds the command they
want. `providers/instabox.sh` is also nested one level deeper than the others,
which makes it less discoverable than the job it does.

**There is no way to undo a deploy.** ADR-001 dropped `uninstall-vm.sh` because
`magpie uninstall` already does the hard part — restoring each agent's own
settings. But that reasoning only covered Magpie. A deploy now also installs
Tailscale, T3 Code, the Pi coding agent, and a synced `extensions/` tree, and
none of that is removed by `magpie uninstall`. The operator who wants a clean
host has to know the teardown order and write the `rm` commands themselves.

This ADR answers both, because they are the same question: *what is the
operator's surface?*

## Decision

### 1. Four entrypoints, and that is the surface

No `rb` wrapper, no unified dispatcher, no plugin loader. The operator's
surface is:

| Script | The one job |
|---|---|
| `deploy.sh` | Make a target ready |
| `status.sh` | Say what a target has |
| `t3-pair.sh` | Pair a T3 environment |
| `providers/instabox.sh` | Manage InstaBox sandboxes |

The reasoning is ADR-001's: the toolkit is small, and each script is
self-contained enough to read top to bottom. A dispatcher would add a layer
whose only job is to decide which of four scripts to run, and it would have to
stay in sync with all four.

**But the fourth entrypoint moves up.** `providers/instabox.sh` becomes
`instabox.sh` at the top level, next to the others. It is a peer, not a
sub-feature, and burying it one directory down made it harder to find than
the work it does. The `providers/` directory disappears.

**And the surface stays small by discipline, not by a framework.** The rule
that keeps it at four:

> A new script needs a job that no existing script does. Anything else is a
> flag on an existing script.

`create --bootstrap` is the test case. "Create a sandbox and then deploy to
it" is one operator intent, so it is one flag, not a second script.

### 2. Creating and deploying is one command

```
./providers/instabox.sh create --name dev-box --bootstrap
```

`--bootstrap` chains `deploy.sh` onto the create. Without it, `create` prints
the exact next command to run. With it, the operator types one line and ends
with a working host.

`create` prints the sandbox **name**, not its machine ID. The name is what
the operator uses everywhere else — the SSH alias, the deploy target, the
`status.sh` argument — so the instructions must use it too.

### 3. Undoing is a first-class operation

`deploy.sh --uninstall <target>` removes what the deploy installed, on the
target and in the local config, in reverse order:

| Order | What | How |
|---|---|---|
| 1 | Magpie agents and settings | `magpie uninstall --yes` (native; restores each agent's own settings) |
| 2 | Magpie web daemon | `magpie daemon uninstall` |
| 3 | Pi coding agent runtime | remove the install the deploy made |
| 4 | Synced extensions and dotfiles | remove the synced trees only |
| 5 | T3 Code and its service | `systemctl --user disable --now t3code`, remove the runtime |
| 6 | Tailscale | `tailscale logout`, stop the service |
| 7 | Local SSH config entry | remove `ssh.d/<name>.conf` |
| 8 | The sandbox itself | `providers/instabox.sh delete` (only for `instabox:` targets, and only with `--yes`) |

Rules that make it safe:

- **It never removes the user's own files.** Only the paths the deploy
  created. The Magpie config directory and the agent config files are Magpie's
  to remove, and it does that.
- **It stops at the sandbox.** Deleting the sandbox is destructive and
  irreversible, so `--uninstall` does not do it by default. It says what
  `providers/instabox.sh delete` would remove and leaves that a separate,
  explicit act.
- **It is reversible in the only way that matters.** The sandbox's disk is
  preserved unless it is explicitly deleted, and a snapshot can be taken
  first (`providers/instabox.sh snapshot`).

### 4. A snapshot is the way back

`providers/instabox.sh snapshot <name>` saves a sandbox's system files and
storage. A snapshot outlives the sandbox it came from, and either restores the
sandbox (`POST /v1/machines/{id}/restore`) or seeds a new one
(`create --snapshot <id>`).

This is what makes the destructive operations safe to offer at all. Before
deleting a sandbox, take a snapshot; the delete is then recoverable.

## Changes to ADR-001

ADR-001 dropped the uninstall script because `magpie uninstall` covers Magpie.
That reasoning was right about Magpie and wrong about the deploy as a whole,
which now installs four more things. ADR-001's "Drop: … uninstall script" line
is therefore withdrawn, and its "one command per host" consequence is
extended, not replaced: `deploy.sh` takes `--uninstall` rather than a new
script.

## Alternatives considered

### A single `rb` entrypoint with subcommands
Rejected for now. It is one file that decides which of four scripts to run,
and it adds a layer to maintain. The four scripts are each short enough to
read in one sitting, and `--help` on each is better documentation than a
dispatcher would provide.

**This is the decision most likely to be revisited.** The trigger is
concrete: if the toolkit grows past about six entrypoints, or if an operator
regularly forgets which script does what, a dispatcher earns its keep. Until
then, four scripts with clear names is less machinery.

### A `make`-style task runner
Rejected. It adds a dependency (GNU make is not guaranteed on the control
machine), and the scripts already are the tasks.

### Interactive menus
Rejected, as in ADR-001. A menu hides the command, which makes the action
harder to reproduce and to script.

### `deploy.sh` creating and deleting sandboxes directly
Rejected. A deploy that can destroy the thing it deploys to is a bigger
blast radius than a deploy that only reaches it. Lifecycle stays in the
provider CLI, where the destructive commands are the obvious ones.

### Making `--uninstall` also delete the sandbox
Rejected. Deleting a sandbox destroys its disk irreversibly, and folding that
into a routine teardown flag is how accidents happen. The uninstall stops at
the boundary and tells the operator exactly what the next command would do.

## Consequences

- The operator's surface is four scripts at the top level, one of which
  (`instabox.sh`) manages sandboxes and the other three of which work on any
  target.
- Creating and bootstrapping a sandbox is one command.
- Every install is undoable, and the undo does not touch the user's own
  files.
- The toolkit can lose a sandbox's disk only through an explicit, confirmed,
  separate command.
- `providers/` disappears; `instabox.sh` moves to the top level.

## Verification

- `bash -n` on every script; `scripts/check-components.sh` reports registry
  parity
- `providers/instabox.sh snapshot tanyongshengdotcom` — saved
  `sn_agq5ktexfnx2cmoz22st2vckzi`, status `ready`
- `providers/instabox.sh delete tanyongshengdotcom --yes` — revoked the SSH
  tokens, waited for the operation, removed `ssh.d/tanyongshengdotcom.conf`
- `providers/instabox.sh create --name tanyongshengdotcom --bootstrap` —
  created the sandbox and deployed to it in one command; the target ended
  with Magpie 0.1.4066, T3 Code 0.1.9, Pi 1.5.2, 33 extensions and the
  dotfiles tree, and `ssh -F ssh_config tanyongshengdotcom` connected
- `deploy.sh --uninstall <target>` — restores each agent's settings and
  removes the installed components, leaving the sandbox itself alone

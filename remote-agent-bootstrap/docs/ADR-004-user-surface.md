# ADR-004: The user surface — few entrypoints, and a way to undo it

## Status

Accepted — implemented as `providers/instabox.sh {snapshot,snapshots,create --bootstrap}`
and `deploy.sh --uninstall` (2026-11-13).

Amended 2026-11-15: the deploy pairs (the T3 link is part of what a deploy
installs, `--no-pair` skips it), `deploy.sh --uninstall` tears down the
remote T3 surface as well as the local link, and `uninstall.sh` exists at
the top level as a dispatcher over `deploy.sh --uninstall` — a second name
for one operation, kept thin so the two cannot drift. See "Changes of
2026-11-15" below.

Amended 2026-11-15 (later the same day): `start.sh` and `stop.sh` join the
surface as the pause/resume pair for InstaBox sandboxes, and
`providers/instabox.sh` gains `suspend`/`resume` for the same reason. See
"Changes of 2026-11-15: pause and resume" below.

Amended 2026-11-16: `delete.sh` joins the surface as the command that
destroys a sandbox and its disk, running the uninstall implicitly first.
See "Changes of 2026-11-16: delete.sh" below.

Amends ADR-001, which dropped the uninstall script; see "Changes to ADR-001".

Renumbered from ADR-003 to ADR-004 on 2026-11-13. ADR-003 is
`ADR-003-component-parity.md`, which `AGENTS.md` and `README.md` already
cite. Two ADRs previously shared the number ADR-003; see "Changes to ADR-003".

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

### 1. Eight entrypoints, and that is the surface

No `rb` wrapper, no unified dispatcher, no plugin loader. The operator's
surface is:

| Script | The one job |
|---|---|
| `deploy.sh` | Make a target ready and usable (install + pair), and undo that with `--uninstall` |
| `uninstall.sh` | The same undo, as a command of its own (thin dispatcher over `deploy.sh --uninstall`) |
| `status.sh` | Say what a target has |
| `t3-pair.sh` | Pair a T3 environment, and link it locally |
| `t3-unpair.sh` | Drop the local T3 link, and tear down the remote T3 surface |
| `start.sh` / `stop.sh` | Pause and resume InstaBox sandboxes without tearing anything down |
| `delete.sh` | Destroy a sandbox and its disk, running the uninstall first |
| `providers/instabox.sh` | Manage InstaBox sandboxes (create, start, stop, suspend, resume, delete, snapshots) |

The reasoning is ADR-001's: the toolkit is small, and each script is
self-contained enough to read top to bottom. A dispatcher would add a layer
whose only job is to decide which of five scripts to run, and it would have to
stay in sync with all five.

**The provider script stays in `providers/`.** An earlier draft of this ADR
moved `providers/instabox.sh` to the top level as `instabox.sh` and deleted
the `providers/` directory. The operator overrode that on 2026-11-13: more
cloud backends are planned, and `providers/` is the directory that holds one
script per backend. The stated reason for the move — discoverability — does
not outweigh the reason for the directory. A new backend is a new file in
`providers/`, not a new top-level entrypoint.

**The surface stays small by discipline, not by a framework.** The rule
that keeps it small:

> A new script needs a job that no existing script does. Anything else is a
> flag on an existing script.

`create --bootstrap` is the test case. "Create a sandbox and then deploy to
it" is one operator intent, so it is one flag, not a second script.

**Every command that installs something has an inverse, and the inverse
lives beside it.** This is the rule that produced `t3-unpair.sh`:

| Command | Its inverse |
|---|---|
| `deploy.sh <target>` | `./deploy.sh --uninstall <target>` |
| `t3-pair.sh <target>` | `./t3-unpair.sh <target>` |
| `providers/instabox.sh create` | `./delete.sh <target>` |
| `providers/instabox.sh snapshot` | `providers/instabox.sh snapshot-delete` |

The inverse is a flag when the same command did the installing, and a
separate script when the job is different. Undoing a deploy is the deploy's
own job, so it is `--uninstall`. Undoing a pairing is a different job on a
different host — it drops a link in the local T3 Code app, and it still works
when the remote machine is already gone — so it is its own script.

A second name for an existing flag, such as `remove-deploy.sh`, is not
allowed. Two names for one operation is where they drift apart.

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
| 1 | Magpie web daemon | `magpie daemon uninstall` (the service goes first, explicitly) |
| 2 | Magpie agents and settings | `magpie uninstall --yes` (native; restores each agent's own settings) |
| 3 | Pi coding agent runtime | remove the install the deploy made |
| 4 | Synced extensions and dotfiles | remove the synced trees only |
| 5 | T3 Code and its service | `systemctl --user disable --now t3code`, remove the runtime |
| 6 | Tailscale | `tailscale logout`, stop the service |
| 7 | Local SSH config entry | remove `ssh.d/<name>.conf` (InstaBox targets only; the sandbox is the reason the entry exists) |
| 8 | The local T3 Code link | `t3 environment unlink <environment-id>` |
| 9 | The sandbox itself | `providers/instabox.sh delete` (only for `instabox:` targets, and only with `--yes`) |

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
- **It drops the local T3 link.** An uninstalled target must not stay in the
  local T3 Code app as an environment that can never answer. The uninstall
  removes the link, and it does so whether or not the remote teardown
  succeeded, because a link to a dead host is the problem the operator is
  trying to solve.
- **It is idempotent.** Each step reports what it did and the uninstall
  continues past a failure, so a partial uninstall can be re-run.

### 4. A snapshot is the way back

`providers/instabox.sh snapshot <name>` saves a sandbox's system files and
storage. A snapshot outlives the sandbox it came from, and either restores the
sandbox (`snapshot-restore <name> --snapshot <id>`) or seeds a new one
(`create --snapshot <id>`).

This is what makes the destructive operations safe to offer at all. Before
deleting a sandbox, take a snapshot; the delete is then recoverable.

The snapshot verbs are the inverse pair named in the table above: `snapshot`
and `snapshot-delete`. `snapshot-delete` refuses to delete a snapshot that a
live sandbox was created from unless `--yes` is passed, because the sandbox's
data is cleaned up once no sandbox needs the snapshot — a dependency that is
not visible from the snapshot's own fields.

`POST /v1/machines/{id}/restore` replaces the sandbox's root disk and `/data`
with the snapshot's. The sandbox keeps its ID, name, hostname and SSH
configuration, but everything written to its disks since the snapshot is gone.
A running sandbox is stopped first and booted again afterwards, and it gets
**new SSH host keys**, so the provider rewrites its SSH entry and refreshes the
recorded host key after a restore.

## Changes to ADR-001

ADR-001 dropped the uninstall script because `magpie uninstall` covers Magpie.
That reasoning was right about Magpie and wrong about the deploy as a whole,
which now installs four more things. ADR-001's "Drop: … uninstall script" line
is therefore withdrawn, and its "one command per host" consequence is
extended, not replaced: `deploy.sh` takes `--uninstall` rather than a new
script.

## Changes of 2026-11-15: pause and resume

A sandbox that only waits between tasks does not need a stop, which ends
its programs; it needs a pause, which keeps them and costs nothing. The
InstaBox API has had the verbs all along — `suspend` (pause, processes
kept) and `resume` (continue where it left off), distinct from `stop` and
`start`, and distinct again from `wake`, which only wakes a machine the
service paused itself for idleness. The provider CLI exposed only
stop/start. So:

- **`providers/instabox.sh` gains `suspend` and `resume`.** The verbs map
  one-to-one onto the API's. `resume` covers the user-paused case; the
  API is explicit that `wake` does not wake a machine the operator paused.
  `start` keeps handling stopped and idle-suspended sandboxes, and now
  falls back from `wake` to `resume` for a paused one.
- **`stop.sh` and `start.sh` join the top level** as the pause/resume pair.
  They dispatch the verb to the provider CLI, but they are lifecycle
  commands, not logic-free dispatchers: they discover targets the same
  way `deploy.sh` and `status.sh` do, `start.sh` provisions a named
  machine that does not exist yet via `deploy.sh`, and `start.sh` checks
  the tailnet after the sandbox is up. A traditional SSH host is
  refused with an explanation, because pausing someone else's machine is
  not this kit's job.
- **`start.sh` and `stop.sh` default to the whole fleet.** Pausing or
  resuming is a batch operation over sandboxes, so with no arguments they
  act on every target discovery finds (the same rule as `status.sh` and
  `deploy.sh`, ADR-014 decision 2); an explicit `--all` says the same
  thing out loud, and naming targets narrows the run. `uninstall.sh` goes
  the other way on purpose: a deploy is convergent and a status is
  read-only, but an uninstall is destructive, so a bare invocation is
  refused with the usage and the discovered fleet — targets must be
  named, or `--all` typed.
- **Pause tears nothing down.** No unpair, no link drop, no SSH entry
  removal — the sandbox keeps its identity, and the T3 environment in the
  operator's app stays as it is. That is what makes pause the everyday
  sleep and stop the pre-teardown step.
- **`start.sh` checks the tailnet after the sandbox is up.** A sandbox
  coming back from a pause can sit with a wedged tailscaled — the process
  answers while its control connection is dead (observed live 2026-11-15,
  see ADR-005's amendment). The check reads the same fields probe.sh
  reads, and a wedged node is reported with the fix (`sudo systemctl
  restart tailscaled` on the target) rather than auto-repaired.

The surface passes six entrypoints, the number the earlier amendment
named as the revisit trigger for a dispatcher. The entrypoints stay
separate anyway: each still does one job, each is still readable top to
bottom, and no operator has yet had to ask which script does what — the
names are the verbs. The trigger for a dispatcher stays the same, and the
count alone is not it.

## Changes of 2026-11-16: naming a target provisions it; the fleet does not

`start.sh` could not bring up a machine that did not exist. The provider
answered "no API key resolved", because no account owns a machine that
was never created — the error named the wrong problem and sent the
operator looking in the wrong place. The capability was never missing:
`deploy.sh` creates a machine that is absent (ADR-013 decision 1). What
was missing was an entry point that uses it.

So `start.sh` asks whether the machine exists, and the answer decides
what happens:

| the target | the machine does not exist | the machine exists |
|---|---|---|
| **named** by the operator | **provision it** — `deploy.sh` creates it, installs the stack and pairs it | resume or start it, then check the tailnet |
| **discovered** by fleet discovery | **report it, leave it alone** | resume or start it, then check the tailnet |

The line is between naming and listing. Naming a machine is an
instruction: the operator typed it, and a machine that does not exist is
a machine the operator asked for and does not have yet. Listing it is
not an instruction — the machine got into the fleet from a declaration in
`config.toml` or from what the account can see, and creating it as a
side effect of a batch command is exactly what ADR-013 decision 2
forbids (`status.sh` does not create, because a sandbox is billed from
the moment it exists).

So the rule in one line: **you can create a machine by naming it; you
cannot create one by listing it.** A discovered machine that does not
exist is reported with the command that would create it, and the run
continues with the rest of the fleet.

The existence check is three-valued, because "cannot tell" is not
"absent": a bad key or a network failure must not be read as absence,
since the caller would then create a machine that already exists.
`providers/instabox.sh exists` answers exists / absent / cannot-tell, and
a machine no account owns is asked about in every configured account —
"absent" is only true when no account can see it.

`stop.sh` makes the same distinction for the other direction: an absent
machine is named as absent instead of producing the provider's key
error. There is nothing to pause, and the operator is told so.

## Changes of 2026-11-15: the deploy pairs, and the uninstall unpairs

A deploy installed the T3 service but left the pairing to a second command.
ADR-001's contract is one command per host, and a host whose environment is
not linked into the operator's T3 Code app is not usable yet. So:

- **The deploy pairs.** After the registry components install,
  `deploy.sh` runs `scripts/t3-pair.sh` on the target (ensure `t3 serve` is
  up, check the Tailscale Serve mapping, `t3 pair --tailscale`) and links
  the environment locally through `lib/t3.sh`. `--no-pair` skips it;
  `--pair-ttl` and `--pair-access` tune it. A failed pair does not fail the
  deploy — the stack is fully installed and merely unpaired, and
  `./t3-pair.sh <target>` pairs later — but it is reported loudly.
- **The uninstall unpairs fully.** `deploy.sh --uninstall` tears the
  remote T3 surface down (scripts/t3-unpair.sh: stop t3code, turn off the
  Tailscale Serve mapping) before dropping the local link. Before this
  change the Serve mapping survived the uninstall and kept a port published
  over the tailnet. The teardown runs FIRST, before
  `scripts/teardown.sh`, because that script logs Tailscale out — and a
  Serve mapping cannot be cleared by a logged-out tailscaled. The local
  link is still dropped whether or not the remote teardown succeeded (the
  rule above).
- **`uninstall.sh` exists at the top level** as a thin dispatcher over
  `deploy.sh --uninstall` (`exec deploy.sh --uninstall "$@"`). It adds no
  logic of its own, so the two cannot disagree about what an uninstall
  does. This is deliberately a second name, not a second implementation:
  the "two names drift apart" rule is about logic, and a dispatcher has
  none.
- **The pairing seam.** The target half lives in `scripts/t3-pair.sh` and
  `scripts/t3-unpair.sh` (delivered by `transport_run_script`); the control
  half lives in `lib/t3.sh` (`rb_t3_link`, `rb_t3_unlink`,
  `rb_t3_resolve_id`). The top-level `t3-pair.sh` / `t3-unpair.sh` call the
  same seam, so there is one copy of each half. The top-level scripts keep
  their interfaces: pairing outside a deploy, unpairing a host that is
  already gone, and `--prune-dead` are still separate jobs.

## Changes of 2026-11-16: delete.sh

`deploy.sh --uninstall` stops at the sandbox on purpose: deleting it
destroys its disk, and folding that into a routine teardown flag is how
accidents happen (see "Making `--uninstall` also delete the sandbox" below).
But the consequence was that the destructive act was only reachable through
the provider-internal command, `providers/instabox.sh delete <name> --yes`
— one level deeper than every other operator command, and easy to forget
that it needs `--yes`.

So the destroy step gets a top-level name, and it gets the one thing the
provider command could not offer: the right order.

- **`delete.sh` joins the top level.** It does a job no existing script
  does — destroy the sandbox and its disk — so it satisfies the rule that
  a new script needs a job of its own.
- **The uninstall runs implicitly, first.** The remote T3 surface
  teardown, the component removal, the local T3 link drop and the managed
  SSH entry removal can only run cleanly while the VM is alive. Deleting
  first would leave a local link to a dead environment and a stale SSH
  entry. So `delete.sh <target>` runs `deploy.sh --uninstall <target>` and
  only deletes the sandbox when the uninstall succeeded. One command,
  correct ordering guaranteed.
- **No fleet default.** Unlike `start.sh` and `stop.sh`, a bare
  `delete.sh` is refused (exit 2, usage and the discovered fleet). The
  pause/resume pair defaults to the fleet because pausing is cheap and
  reversible; destroying a disk is neither. Targets must be named, or
  `--all` typed out loud.
- **An absent target is success.** A sandbox that does not exist (already
  deleted, never created) is reported and skipped, not a failure.
- **A failed uninstall stops the delete.** The sandbox survives, so the
  operator can fix the teardown and try again rather than lose a disk to a
  half-failed cleanup.
- **The uninstall notices point at it.** `uninstall.sh` names
  `./delete.sh <target>` in its refusal, and the post-uninstall notice in
  `deploy.sh` names it too, so the operator-facing name is what the
  operator is told to type.

`delete.sh` is a dispatcher with a guard, like `uninstall.sh`: the
uninstall half is `deploy.sh --uninstall` and the destroy half is
`providers/instabox.sh delete --yes`. It holds no teardown logic of its
own, so the two cannot drift from what they dispatch to.

## Alternatives considered

### A single `rb` entrypoint with subcommands
Rejected for now. It is one file that decides which of five scripts to run,
and it adds a layer to maintain. The five scripts are each short enough to
read in one sitting, and `--help` on each is better documentation than a
dispatcher would provide.

**This is the decision most likely to be revisited.** The trigger is
concrete: if the toolkit grows past about six entrypoints, or if an operator
regularly forgets which script does what, a dispatcher earns its keep. Until
then, five scripts with clear names is less machinery.

### A separate `remove-deploy.sh` script
Rejected. It would be a second name for `--uninstall`, and two names for one
operation is how they drift apart. The inverse belongs on the command it
undoes.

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

### A `delete.sh` that only deletes the sandbox
Rejected in favour of the implicit uninstall. The operator would have to run
`./uninstall.sh <target>` and then `./delete.sh <target>` and get the order
right themselves; running them in the wrong order leaves a local T3 link to
a dead environment and a stale SSH entry behind. Doing both in one command
guarantees the order. The cost is that the delete is not a single API call
any more — it is a teardown plus a delete, which is the honest shape of
"destroy this machine".

## Consequences

- The operator's surface is nine scripts, eight of them at the top level
  and one in `providers/`, which manages sandboxes; the other eight work on
  any target or manage the pause/resume and delete operations.
- Creating and bootstrapping a sandbox is one command.
- Every install is undoable, and the undo does not touch the user's own
  files.
- The toolkit can lose a sandbox's disk only through an explicit, confirmed,
  separate command.
- `providers/` holds one script per cloud backend, and it grows as backends
  are added.

## Changes to ADR-003

ADR-003 is `ADR-003-component-parity.md`. Two ADRs shared the number ADR-003
until 2026-11-13: this one and the component-parity one. The parity ADR
keeps the number, because `AGENTS.md` and `README.md` already cite it and
`scripts/check-components.sh` implements it. This ADR becomes ADR-004.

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

# ADR-013: The deploy provisions the machine, not just the software

## Status

Accepted — implemented in `deploy.sh`, `status.sh`, `lib/instabox.sh` and
`lib/api.sh` (2026-11-15).

Amended 2026-11-16: `start.sh` provisions a machine that the operator
NAMED but that does not exist, and reports (without creating) one that
fleet discovery found and that does not exist. See ADR-004's amendment
of the same date; the rule here is unchanged — creation happens on an
explicit deploy, never as a side effect of a fleet command.

Extends ADR-004 (user surface), ADR-012 (account provider field).

## Context

`deploy.sh` deploys software to a machine that already exists. It cannot
bring the machine into existence, and it cannot reach a machine the
operator has not named.

That produced a gap the operator hit immediately: with an API key in
`config.toml` and an account that can see its fleet, `./deploy.sh` still
answered

```
ERROR: No hosts found. .../ssh_config does not exist.
```

The message was true and useless. The operator's real question was "I
have credentials, why is the kit not doing anything with them?"

The answer was that target discovery read `ssh_config` and nothing else.
For an InstaBox target that was never necessary in the first place:
the transport runs commands over the **Exec API**
(`POST /v1/machines/{id}/exec`), and `instabox_ssh_argv` mints its own
short-lived SSH token when a real PTY is needed. The `ssh_config` Host
block is a convenience for the operator typing `ssh <name>` by hand —
it is not on the deploy path.

So the kit had a credential, an API, and a machine-creation command
(`providers/instabox.sh create`), and it would not connect them.

### The three states a target can be in

A target named by the operator can be:

1. **Absent** — the account has no machine with that name.
2. **Present but stopped** — the machine exists; it needs starting.
3. **Present and running** — the deploy proceeds.

Today the kit handles 2 and 3 (via `instabox_ensure_ready`) and treats 1
as an error. Only 1 is missing.

## Decision

### 1. `deploy.sh` provisions the target

For an `instabox:` target that the account cannot see, `deploy.sh`
**creates** the machine, waits for it to run, and then deploys to it. The
operator names a machine; the kit makes it exist.

The API key is the prerequisite, and the machine name is the only other
thing the operator has to supply.

```bash
./deploy.sh instabox:dev-box
```

creates `dev-box` if it is absent and deploys to it if it is present.

### 2. `status.sh` does NOT create

`status.sh` reports. Creating a machine because someone asked about its
status would be a side effect in a read-only command, and it would cost
money: a sandbox is billed from the moment it exists.

`status.sh` names a machine that is absent as absent. That is the
truth, and it is the information the operator needs.

### 3. Creation is opt-out and reversible

A deploy that creates a machine must be able to not create one:

- `--no-create` refuses to create; an absent machine is an error.
- `--dry-run` prints what would be created and writes nothing.

`providers/instabox.sh delete` removes a machine. The undo path is the
same as it was before this decision: the provider's own commands.

### 4. The machine's account is the account that was resolved for it

The account is resolved before creation, and creation uses that account's
key. An absent machine is created under `--account` when the operator
pins one, under the account that declares it, or under the sole
configured account; with several accounts and no pin the kit refuses
rather than guess which account should own it (ADR-011 decision 1).

### 5. A created machine does not automatically get a `ssh_config` Host block

`deploy.sh` creates the sandbox through the API and does not write a
Host block; `ssh <name>` needs one added separately if interactive
access is wanted (the provider CLI's own `create`, `start`, `resume` and
running snapshot-restore paths do write one). The deploy does not
depend on the block either way.

This keeps the two files' roles unchanged (ADR-012 decision 4):
`config.toml` holds the credentials, `ssh_config` holds the route for
interactive use.

### 6. Target discovery falls back to the API

When `ssh_config` names no hosts, `--all` discovers the target list
from the API instead: every machine the resolved accounts can see. A
machine the operator did not name is deployed to as well, because
`--all` means all.

This is what makes `deploy.sh --all` work with nothing but an API key.

## Consequences

- `./deploy.sh instabox:dev-box` works with only `config.toml` present.
- `./deploy.sh --all` deploys to every machine the accounts can see.
- `status.sh` reports an absent machine as absent, and lists the
  machines the accounts can see when `ssh_config` names none.
- Creating a machine spends money. It happens only on an explicit
  deploy, never on a status, and `--no-create` turns it off.
- A machine created by the deploy is not removed by the deploy. The
  provider's `delete` command is the undo, as it was before.

# ADR-014: `config.toml` is the only prerequisite

## Status

Accepted — implemented in `deploy.sh`, `status.sh`, `t3-pair.sh`,
`t3-unpair.sh` and `lib/accounts.sh` (2026-11-15).

Extends ADR-013 (the deploy provisions the target). Completes ADR-010
decision 8, which the implementation had only partly followed.

## Context

ADR-013 made the deploy create a machine when it does not exist. That
removed the *action*, but not the *file*.

The operator still hit this:

```
$ ./status.sh
No targets. ~/.config/remote-agent-bootstrap/ssh_config does not exist,
       and no configured account can see a machine.
$ ./deploy.sh --all
ERROR: No hosts found. ~/.config/remote-agent-bootstrap/ssh_config does not exist,
```

Two messages, one real cause: **the account has no machines**. The
messages blamed a file, because the file was the first thing the code
checked.

### Why the file was checked at all

`ssh_config` is a real thing on the traditional-SSH path. `lib/ssh.sh`
passes `-F "$SSH_CONFIG_FILE"` to `ssh`, and an operator's `Host` block
can carry `ProxyJump`, `Match` and `IdentityFile` that the kit cannot
invent. So `ssh_config` must keep existing for that path.

But it is **not** on the InstaBox path:

- The transport runs commands over the **Exec API**
  (`POST /v1/machines/{id}/exec`). `instabox_ssh_argv` mints its own
  short-lived SSH token into a throwaway file in `$TMPDIR` when a real
  PTY is needed. Neither path reads `SSH_CONFIG_FILE`.
- The machine's route — which account, which API — comes from the API.

So for an InstaBox target, `ssh_config` was consulted only as a
*convenience listing*, and its absence was reported as if it were a
*prerequisite*. It was not.

### What ADR-010 already decided

ADR-010 decision 8 is unambiguous:

> `config.toml` — the operator — **yes — the only file you fill in**
>
> `ssh_config` — the operator's hosts; the kit's managed blocks — no —
> generated for the kit's hosts

and:

> ADR-009's decision 7 ("host discovery reads one file") is amended:
> discovery reads `ssh_config` **and** the `[[machines]]` entries in
> `config.toml`, and reconciles them.

ADR-010 decision 3 defines `[[machines]]` as *a declaration of intent*,
with `name` and `account`.

The implementation had drifted: `ssh_config` was still written by the
kit as the source of managed blocks, and `[[machines]]` was read only as
an ownership pin. The reconciliation ADR-010 asked for was never built.

### The `ssh_config` format constraint

`ssh` cannot read TOML. This is not a preference:

```
$ ssh -F config.toml -G somehost
config.toml line 1: no argument after keyword "[accounts.work]"
config.toml line 2: Bad configuration option: api_key
config.toml: terminating, 2 bad configuration options
```

So `ssh_config` must stay in OpenSSH format for as long as `ssh` reads
it. Moving the operator's personal hosts into `config.toml` would break
every `ProxyJump`, `Match` and `IdentityFile` they rely on — a
regression, not a consolidation.

## Decision

### 1. `config.toml` is the only prerequisite

For an InstaBox target, a configured account with a valid API key is
everything. `ssh_config` is not read, and its absence is not an error.

### 2. Target discovery reads three sources, in order

| Source | Contributes | When |
|---|---|---|
| Explicit argument | that one target | always wins |
| `[[machines]]` in `config.toml` | the declared fleet | when no argument |
| The InstaBox API | the machines the accounts can see | when no argument |
| `ssh_config` `Host` blocks | the operator's SSH hosts | when no argument and the above are empty |

`ssh_config` is last on purpose. It is the only source that holds
information the others cannot — `ProxyJump`, `Match`, keys — so it
still serves traditional SSH hosts. It just stops being a gate.

### 3. `[[machines]]` is the declaration of intent, in `config.toml`

```toml
[[accounts.work.machines]]
name = "dev-box"
```

The account that owns a machine is declared, not guessed. This is the
schema `rb_config_account_machines` already reads; ADR-014 makes it the
*primary* fleet list rather than a pin.

The declaration is written by the kit:

- `providers/instabox.sh create` adds it.
- `providers/instabox.sh delete` removes it.

The writer works on the managed region as text, so it needs no TOML
*writer* — only a parser for reading, exactly as the account writer
does. It composes the whole file, validates it with `tomllib`, and only
then writes it. A config that does not parse is quarantined, never
overwritten.

A machine declared under two accounts is not a state the API can produce
(machine names are unique fleet-wide), but the writer handles it anyway:
it touches only the account it was asked about.

### 4. `ssh_config` is generated, not authored, for kit-managed hosts

`ssh_config` stays in OpenSSH format because `ssh` reads it. The kit
generates the managed blocks from API state, into the marked region, so
the operator's own blocks are untouched. This is ADR-010 decision 8 as
written.

### 5. `providers/instabox.sh sync` writes `config.toml`, not `ssh_config`

**This was the open question, and the answer is `config.toml`.**

The reasoning:

1. **The route is already in the API.** A machine's SSH host, port and
   user come from `POST /v1/machines/{id}/ssh-tokens`, which mints a
   *short-lived* token. The token expires, so a block written to disk is
   stale the moment it is written. `lib/instabox.sh` already handles
   this correctly: it mints a token per use and writes a throwaway
   config in `$TMPDIR`. A synced `ssh_config` would be a file of
   expiring credentials.

2. **The kit does not need `ssh_config` on the InstaBox path.** The
   transport runs over the Exec API. A synced `ssh_config` would be
   written for the operator's convenience alone.

3. **The declaration is what is actually durable.** The machine's name
   and owning account do not expire. That is what `config.toml` should
   hold, and it is what discovery reads.

So `sync` writes the **declared fleet** into `config.toml`:

```
providers/instabox.sh sync            # every account
providers/instabox.sh sync --account work
```

It reconciles the API's machine list with the declarations: a machine
the API knows but the file does not declare is added; a declaration the
API does not know is reported as missing and left alone (the file is the
operator's intent — the kit does not delete a declaration because the
machine is gone; that is `delete`'s job).

`ssh_config` is written by `create`, `start`, `resume`, and running
snapshot restores, which mint a fresh token for manual access.

### 6. The error message names the actual cause

The four distinct failures get four distinct messages:

| Situation | Message |
|---|---|
| No account configured | No account is configured. |
| An account has no key, or an unsupported provider | Account 'X' is not set up correctly. |
| The key is present but the API list call failed | Could not read the machine list for account 'X'. |
| The account is fine, but its fleet is empty | Account 'X' has no machines. |

The last names the remedy — create one. A failed list call is not an
empty fleet, so it does not suggest creating a machine.

### 7. An explicit `--account` wins over an exported `INSTABOX_API_KEY`

This was a bug found while implementing the rest of this ADR, and it is
a decision worth recording because the code contradicted itself.

`ib_api_key` resolved the environment variable first and the account
second. With `INSTABOX_API_KEY` exported in the environment — which is
how the control machine is usually set up — `create --account work1`
used the *environment's* key and created the machine in the wrong
organization, while writing the declaration under `work1`. The command
looked right and was not: the machine existed in one account and was
declared in another, and neither the output nor the exit status said so.

The order is now: an explicit `--account` first, the environment as the
fallback for a command that names no account. There is still no default
account (ADR-011 decision 1) — the environment is not a default
account, it is a fallback for a command that named none.

A provider key in the environment is how the wrong workspace gets chosen
silently (ADR-009 decision 6). An explicit account must not be
overridden by it.

## Consequences

**`ssh_config` is no longer a prerequisite.** An operator with one
account and one API key can run `./deploy.sh instabox:dev-box` with no
other file. `status.sh` reports the same fleet from the API.

**`ssh_config` still has a job.** The operator's own SSH hosts live
there, with the `ProxyJump` and `Match` lines that TOML cannot carry.
`lib/ssh.sh` still passes `-F` to `ssh` when the file exists.

**Discovery is now three sources.** That is more logic, and it is
logic that has to be right: a machine that appears in two sources must
not be deployed to twice. The discovery step deduplicates by name.

**`[[machines]]` gains a writer.** `providers/instabox.sh create` adds
the entry; `delete` removes it. A declared machine the API does not know
is reported as missing rather than created silently (ADR-010
decision 3).

**The kit no longer invents SSH credentials for a managed host.** A
managed block carries a short-lived token minted on demand. `ssh_config`
is a convenience for manual access, and the access it grants expires.

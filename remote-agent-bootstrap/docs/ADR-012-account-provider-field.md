# ADR-012: An account names its provider; the key name does not

## Status

Accepted — implemented in `lib/config.sh`, `lib/accounts.sh` and
`providers/instabox.sh` (2026-11-15).

Supersedes nothing. Extends ADR-006 (local config and accounts) and
ADR-011 (account resolution).

## Context

The account table in `config.toml` names the provider's key directly:

```toml
[accounts.work]
instabox_api_key = "ibk_..."
```

That name carries two things at once: the fact that the account has a key,
and the fact that the key belongs to InstaBox. The second half is the
problem. A second provider needs a second key field:

```toml
[accounts.work]
instabox_api_key = "ibk_..."

[accounts.lab]
hetzner_api_key = "hwk_..."
```

and every reader that touches a key has to know which field to read, or
read both and guess. `lib/accounts.sh` and `providers/instabox.sh` each
carry their own key lookup today, and a second provider would multiply
that.

The alternative is to keep the provider out of the key name and give the
account a provider field:

```toml
[accounts.work]
provider = "instabox"
api_key = "ibk_..."
```

Now the key field is the same for every provider, and the provider is one
explicit fact about the account.

The cost is that this breaks the config the operator already has. Their
live `config.toml` says `instabox_api_key`, and a reader that only knows
`api_key` sees no key at all — the account silently has none, and the
deploy fails with "machine not found in any configured account" for a
reason that has nothing to do with the machine.

## Decision

### 1. The provider is an optional field; an account without one is an InstaBox account

```toml
[accounts.work]
provider = "instabox"
api_key = "ibk_..."
```

An account that names no provider is treated as `instabox`. The kit had
exactly one provider when this layout was introduced, and a config written
before the field existed must keep working. The default is a decision
about *reading*, not about writing: new accounts always name their
provider.

An account that names a provider the kit does not have is an **error**,
reported before any API call. A key for an unknown provider is a key for a
system the kit cannot drive; skipping it silently would deploy to the
wrong place, and treating it as a search candidate would produce a
confusing "machine not found" instead of the real cause.

### 2. `api_key` is the current key name; `instabox_api_key` stays readable

Both are accepted on read:

- `api_key` — the current name. Provider-independent, so a second
  provider needs no new field.
- `instabox_api_key` — the legacy name. Still read, so a config written
  before the generalization keeps working.

When both are present, `api_key` wins. It is the current name; the legacy
one is on its way out.

New writes use the general layout. `providers/instabox.sh auth` writes:

```toml
[accounts.work]
provider = "instabox"
api_key = "ibk_..."
```

and an account saved in the legacy layout is **migrated** to the general
layout when it is written again — the write replaces the account's whole
table, so an account never ends up half-migrated.

### 3. The key never enters the environment to be looked up

The key is read from the account table by the code that needs it, for the
account that owns the machine. It is exported as `INSTABOX_API_KEY` only
for the duration of one target's work and unset afterwards; it is not
indexed by field name or resolved from a global "which account is
current" setting.

The reason is the failure mode this layout prevents. With the provider in
the key name, "which field holds the key for account X" is a question
every reader has to answer, and a reader that answers it wrong reads a
key from the wrong provider. With the provider named once, the lookup is
unconditional: `api_key` of the account that owns the machine.

### 4. The connection details and the credentials stay in different files

`config.toml` holds the credentials. `ssh_config` holds the connection
details. An account in `config.toml` does not make a machine a target on
its own: the machine still needs a `Host` block in
`~/.config/remote-agent-bootstrap/ssh_config`, or an explicit `--host`.

The reason is that the two files answer different questions. "Which
account owns this machine?" is answered by the API and recorded in
`config.toml`. "How do I reach it?" is answered by the SSH config, which
may need `ProxyJump`, `IdentityFile`, or a `Match` block that the kit
cannot know. A machine with credentials but no route is a machine the
kit cannot deploy to, and pretending otherwise would fail later, on the
first SSH call, with a less useful message.

## Consequences

- The operator's existing `config.toml` keeps working with no edit.
- The next `providers/instabox.sh auth --account <name>` migrates that
  account to the general layout.
- `lib/config.sh` has one place that knows about the two key names
  (`rb_config_account_key`). No other module reads a key field directly.
- A second provider needs a new provider implementation and a
  `provider = "<name>"` value, not a new key field and not a change to
  every key reader.
- The legacy name is a permanent reader, not a scheduled removal. It is
  removed only when no config in the wild uses it.

# ADR-006: Local configuration layout and multi-account credentials

## Status

Accepted (2026-11-14). Implemented on this branch (2026-11-16): `config.toml`
is parsed with `tomllib`, never sourced; `config.env` and `target.env` are
gone; accounts carry a provider-independent `api_key`.

Amends ADR-002 decision 5. Decisions 1, 2 and 3 are amended or superseded by
`docs/ADR-009-configuration-layout.md`. The account fallback chain in
Consequences is further amended by `docs/ADR-011-account-resolution.md`: there
is no default account. Decision 4's `personal`/`tier` record is extended by
`docs/ADR-016-direct-secrets.md`, which uses it to report whether the operator
can create Secret values at all.

## Context

ADR-002 put every credential in one file, `config.env`, and one file was
enough while there was one InstaBox account and no notion of values that
belong to a target rather than to the control machine.

Two pressures break that:

1. **Two planes, one file.** `INSTABOX_API_KEY`, `MAGPIE_GATEWAY_KEY` and
   `TAILSCALE_AUTH_KEY` are the control machine's credentials. A GitHub token
   minted for the fleet is a different thing: it is delivered *to* targets and
   is worthless on the control machine. Keeping both in `config.env` means
   `deploy.sh` sources a target token into its own environment — and, via
   `set -a` (`deploy.sh:77`), into every child it starts.
2. **More than one account.** An operator can hold keys for a work workspace
   and a personal one. `INSTABOX_API_KEY` has no room for a second key, and
   `create` has no way to say which to use.

Naming is the third question, because a machine's name is also its SSH alias.
ADR-002 decision 6 gave every managed machine one file, `ssh.d/<name>.conf`.
Two machines with one name overwrite each other's entry without an error:
`write_ssh_entry` does `cat > "$path"` (`providers/instabox.sh:184`).
ADR-009 removes `ssh.d/`, so the managed entry is a marked block in
`ssh_config`; the same overwrite risk applies and is answered there.

## Decision

### 1. Two flat files, split by plane

*Superseded by ADR-009: there are no flat files. `config.env` and
`target.env` become `[control]` and `[target]` sections of one
`config.toml`. The reasoning below is kept because it explains why the two
planes must stay apart.*

```
~/.config/remote-agent-bootstrap/
├── config.env      # 0600 — control plane
├── target.env      # 0600 — values delivered to targets
├── ssh_config      # 0600 — every host, operator's and managed
└── ssh_known_hosts # 0600 — host keys
```

*Amended by ADR-009: `ssh.d/` is removed and `ssh_config` holds every host.
`ssh_known_hosts` is the existing file for managed host keys; ADR-009 makes it
the file every host uses.*

`config.env` holds credentials the control machine uses:
`INSTABOX_API_KEY`, `MAGPIE_GATEWAY_KEY`, `TAILSCALE_AUTH_KEY`.
`target.env` holds values the bootstrap delivers to a target: `GH_TOKEN`, and
whatever else a hook asks for.

The format is the same in both files, `KEY=value`, so there is no new parser
and no new file type. A value is only ever in one of the two files, and
`target.env` is never sourced by anything that talks to the provider API.

### 2. Machine names are bare and unique fleet-wide

The alias is the machine name. No `<account>__<name>` composite. A per-account
prefix would buy per-account hook overrides, and ADR-008 declines those, so it
would be a naming tax for an unused capability.

*Amended by ADR-008 (2026-11-15): decision 2 of that ADR introduces tag-based
target selection for hooks, which serves the same capability without the
naming convention. The reasoning below is kept because it explains what the
change was reacting to.*

Uniqueness is a rule with a check, not a convention:

- `create` refuses a name whose managed entry already names a different
  machine ID. (ADR-009: the managed entry is a marked block in `ssh_config`.)
- `PATCH /v1/machines/{id}` accepts `name`, so a rename is the repair.

`ssh_config` holds the operator's hand-written hosts and the kit's managed
blocks. (Amended by ADR-009: it is no longer split with `ssh.d/`.)

### 3. `--account` selects the key; the key selects the workspace

*Superseded by ADR-009 decision 2: the key is `[accounts.<name>].instabox_api_key`
in `config.toml`, not a prefixed environment variable. The reasoning below
stands.*

```
--account work   →  WORK_INSTABOX_API_KEY   (falls back to INSTABOX_API_KEY)
--account        →  INSTABOX_API_KEY
```

There is no `WORK_INSTABOX_ORG`. An API key belongs to exactly one workspace
and reaches nothing outside it, and `GET /v1/orgs` called with a key lists
only that workspace (verified live; see Verification). So `--org` cannot
select a workspace different from the key's, and a variable that claims to
is a trap. `--org` stays for the case where it is already correct, and its
only job now is to be refused when it disagrees with the key.

`--account` is not a `create` option. Every entrypoint that reaches an
InstaBox API route resolves the key the same way: `deploy.sh instabox:<name>`,
`status.sh`, `t3-pair.sh`, and the provider CLI. A machine created with
`--account work` is unusable by the rest of the kit otherwise.

### 4. `auth` records what the key can do

`providers/instabox.sh auth [--account NAME]` writes the prefixed key and
prints the workspace it reached: `id`, `name`, `personal`, `tier`, `role`.

`personal` is not decoration. ADR-007 depends on it: a personal workspace's
key can never carry `workspace:admin`, which decides whether Org Secrets are
available at all.

### 5. This amends ADR-002 decision 5, not its principle

ADR-002 said "one credential store". The store is still one directory, with
one format, written by one `auth` command. What changed is that the store now
has two scopes, and a value's scope is visible from the file it lives in.

Trigger to revisit: a second provider whose credentials want sections and
per-account defaults (AWS keys), or per-target scoping of `target.env`
(values a target may not receive).

## Consequences

- `deploy.sh` gains a `target.env` loader. It must read values explicitly, not
  with `set -a`: exporting a GitHub token into every `git`/`ssh`/`scp` child
  is an avoidable local exposure. *(ADR-009: the loader reads
  `[target]` from `config.toml`, and `set -a; . "$CONFIG_FILE"` is removed from
  all five scripts — the exposure is closed at the mechanism, not mitigated by
  file placement.)*
- Existing single-account setups keep working: `INSTABOX_API_KEY` unprefixed is
  the default, and `--account` is optional. *(ADR-009: the fallback chain is
  `[accounts.<name>]` → `[accounts.default]` → `[control].instabox_api_key` →
  `$INSTABOX_API_KEY`. ADR-011 removes the chain: with one account configured,
  discovery finds the machine and `--account` still works; anything else
  fails.)*
- `ssh.d/<name>.conf` stays the only per-machine file, so deletion is still
  one `rm`. (Amended by ADR-009: there is no per-machine file. A managed
  block is removed from `ssh_config` by scope, and the operator's blocks are
  untouched.)
- A name collision is now a refusal at `create` time rather than a silent
  overwrite at `ssh-config` time.

## Alternatives Considered

### `<account>__<name>` machine names
Rejected. It exists to give each account its own hook overrides, and ADR-008
declines per-account overrides. The operator names `work-dev-box` by hand in
the rare case two accounts both want `dev-box`.

*Amended by ADR-008 (2026-11-15): ADR-008 decision 2 provides tag-based hook
targeting instead. A hook can select machines across accounts by tag, so the
naming convention still buys nothing.*

### `secrets.toml`
Rejected. A second format, a parser, and a TOML dependency for a file that
holds `KEY=value` lines.

### One `credentials.d/<account>.env` per account
Rejected for now. More files, and the common case is one or two accounts. The
prefix convention reads as well and keeps `config.env` the single file the
operator edits. Revisit with the second provider.

### `WORK_INSTABOX_ORG` plus `--account` implying `--org`
Rejected. It assumes a key spans workspaces, which the API does not allow
(verified live). Keeping the variable would make `create` refuse its own
defaults.

## Verification

Live against `https://api.instabox.sh` with a free-tier personal-workspace key
(2026-11-14):

| Check | Observed |
|---|---|
| `GET /v1/orgs` with `X-API-Key` | 200; exactly one workspace; `personal:true`, `kind:"personal"`, `tier:"free"`, `role:"admin"` |
| `POST /v1/machines` with `name` | 202 in an earlier session (ADR-002); name must match `^[a-z0-9][a-z0-9-]{0,62}$` |
| Duplicate `name` in one workspace | **Not verified.** The free plan is 1 machine and that machine exists; a create cannot run |

The duplicate-name refusal this ADR specifies is enforced locally, because the
server's answer is unknown. That is deliberate: a local check cannot be
regressed by an API change.
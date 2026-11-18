# ADR-007: Delivering secrets and environment to remote hosts

## Status

Proposed (2026-11-14). No implementation yet. Amends ADR-002 (secret delivery
is a provider capability behind the transport seam, not a branch inside
`deploy.sh`).

## Context

The bootstrap installs an agent runtime on hosts that need credentials they do
not have: a GitHub token for `gh` and `git`, and whatever a lifecycle hook
declares (ADR-008). Three mechanisms looked plausible, and this ADR exists
because a live test removed two of them for the reference account.

The kit authenticates with `X-API-Key` only (`lib/api.sh:112-116`). There is no
session, cookie or bearer support anywhere, and adding one would mean the
control machine holding an owner credential.

The mechanisms, as the API actually behaves:

| Mechanism | Reaches | API-key usable | Real value in the box |
|---|---|---|---|
| Per-user Vault (`PUT /v1/vault/{name}`) | every machine the *user* owns | **No** — sign-in sessions only | depends on item |
| Org Secrets, `delivery:"proxy"` | HTTPS:443 request headers | **Only with a non-personal workspace's `workspace:admin` key** | no, placeholder |
| Org Secrets, `delivery:"env"` | login shells | same | yes |
| Org Secrets referenced as `directSecrets` | a home path, via tmpfs | same | yes, not on disk |
| `env` on `POST /v1/machines` (InstaBox) | login shells, whole machine | yes (`machines:write`) | yes |
| A `0600` file written over the transport (SSH) | login shells | n/a | yes |

Live evidence for the two striking rows is in Verification.

## Decision

### 1. No Vault

`GET /v1/vault` answers `403 permission_denied` — "API keys cannot be used on
this route; use a sign-in session". The Vault also assumes the caller's
identity, not a workspace's, which a key does not carry. Rejected outright.

### 2. The baseline is the target plane, not the proxy

> **Deferred, 2026-11-16.** `PLAN.md` §2a records the decision not to build
> target-plane credential delivery in this work: `[target]` has no production
> consumer today, and whether the kit should deliver credentials to SSH hosts
> at all is a separate product question. Decision 2 therefore stays the
> recorded baseline without a delivery path behind it. Decision 3 — selection
> of Secrets that already exist, through `directSecrets` — does not depend on
> it and is the slice that proceeds.

Every deploy delivers values the operator controls directly:

- **InstaBox:** `env` in `POST /v1/machines`, which is what `create` gains
  `--env-file` for. This is not a later optimisation: `env` is fixed at
  create, and `UpdateMachineRequest` has no `env` field (verified), so there is
  no after-the-fact route to set it.
- **SSH:** `target.env`, written to a `0600` file over the transport. (ADR-009
  §3.7 later centralised the config into one `config.toml`, so an
  implementation would stage from `[target]` rather than from a file of its
  own.)

This works on every transport, needs no provider scope, and is the behaviour a
`deploy.sh` can promise. It also states its cost plainly: **the real value is
in the box**, readable by every process there, and present in snapshots and
forks.

### 3. Org Secrets are an optional layer, set by the operator, selected by the kit

Tier 1 (proxy) is the only mechanism that keeps a credential out of the box,
and it is worth supporting where the account allows it. The split is:

- **Values:** set by a signed-in operator, outside the kit
  (`instabox secrets set GH_TOKEN --host api.github.com --host github.com`).
  A personal workspace's API key cannot do this: the route answers
  `403 missing_scope`, `requiredScopes:["workspace:admin"]`, with the hint that
  a personal org's key cannot carry that scope.
- **Selection:** done by the kit with the ordinary key, because
  `machines:write` may change selections: `envSecrets` / `directSecrets` on
  `POST /v1/machines`, or `PATCH /v1/machines/{id}/secrets`.

The kit never authenticates as the owner. That keeps `lib/api.sh` a one-auth-
mode client.

### 4. Delivery is declared per (secret, target), never inferred

There is no "try proxy, fall back to env". A proxy Secret that the workload
cannot use fails *inside* the sandbox at request time (`401`), where
`deploy.sh` is not looking, and nothing in the kit probes it. The provision
spec names the mechanism for each value, and `deploy.sh` does what it says.

This also means the decision has a target dimension, not only a secret
dimension: one token can be proxy-delivered on an InstaBox machine and written
to a file on an SSH host.

### 5. Env delivery reaches login shells only

Both `delivery:"env"` and `directSecrets` variables are loaded by
`/etc/profile.d/zz-instabox-secrets.sh`; the docs exclude "systemd units,
cron, `bash -c` without `-l`". The kit's SSH transport runs
`ssh host "bash '$script'"` (`lib/ssh.sh:63-65`), which is not a login shell,
so today an env Secret is invisible to a hook on an SSH target while the same
hook sees it on InstaBox. The transport interface therefore grows an explicit
env channel (or runs staged scripts as login shells on both transports).
`deploy.sh` stays provider-neutral either way.

### 6. What the spec must state per value

- the reference (a `target.env` key, or an org Secret name),
- where it may be delivered (create-time `env`, target file, proxy, env
  Secret, direct Secret file),
- and what it must not do (a proxy Secret cannot carry a login file; a
  `directSecrets` path cannot be a file the box already owns).

### 7. Preference order, with the exposure named

When a non-personal workspace with a `workspace:admin` key exists, prefer
proxy for API tokens and `directSecrets` files for login files
(`~/.config/gh/hosts.yml`, `~/.ssh/id_ed25519`), because neither puts the value
on disk or in a snapshot. Without one — the reference account's situation —
the target plane is the only option, and the spec must say so and require a
fine-grained token rather than a broad one.

## Consequences

- The kit gains no session auth. `lib/api.sh` stays one mode.
- `create --env-file` is required in v1, because `env` is create-only. (Deferred
  with decision 2.)
- Tier 1/2 is gated on a capability the operator may not have. `auth` records
  `personal`/`tier` (ADR-006) and `status.sh` can report "proxy delivery
  unavailable: personal workspace" instead of surfacing a `403` mid-deploy.
- A hook that installs a login file from a proxy placeholder needs
  `gh auth setup-git` (or an equivalent credential helper) to return the
  placeholder; the token itself never lands.
- Secrets are selected, never invented: the kit cannot create a value, so a
  missing Secret is a deploy failure with a message, not a prompt.

## Alternatives Considered

### The Vault as the fleet-wide mechanism
Rejected. Requires a session; the kit has none; and a Vault item applies to
"the caller's live machines", which is a user-level side effect the kit should
not own.

### Sign-in sessions inside the kit (device-code flow)
Rejected. It would make the control machine hold an owner credential to write
one variable, and it puts a long-lived session file beside the API keys.

### `target.env` only, and no Org Secrets support at all
Rejected, but only just. It is what the reference account can use today. The
selection half of Org Secrets is cheap and needs no new auth, and it is the
only path to "the token is never in the box", so it stays as an optional
layer rather than being deleted.

### Automatic fallback from proxy to env
Rejected as unimplementable: the failure appears in the sandbox at request
time, not in the deploy.

## Open Questions

1. Can a signed-in session write Secrets to a **personal** workspace on the
   free tier? The route's scope rule says a personal org's *key* cannot carry
   `workspace:admin`; whether a session may is untested. One command settles
   it: `instabox login && instabox secrets set RB_PROBE --direct < /dev/null`,
   then read the Secret list back with the key.
2. Is `PATCH /v1/machines/{id}/secrets` with a plain `machines:write` key
   accepted on a personal workspace? Untested, because no Secret could be
   written to select.
3. Rotation: does a rotated `target.env` value reach a target whose hook did
   not re-run? ADR-008's marker must include the value, or this fails silently.

## Verification

Live against `https://api.instabox.sh`, free tier, personal workspace, key used
from a `0600` file (2026-11-14):

| Check | Observed |
|---|---|
| `GET /v1/vault` with `X-API-Key` | `403 permission_denied`, "API keys cannot be used on this route; use a sign-in session" |
| `GET /v1/machines/{id}/vault` with `X-API-Key` | **200** — `{"enabled":true,"items":[],"applied":{...}}`. The machine-scoped read is allowed with a key even though `/v1/vault` is not |
| `PUT /v1/orgs/{id}/secrets/RB_PROBE` with `X-API-Key` | `403 missing_scope`, `requiredScopes:["workspace:admin"]`, hint "a personal org's API key cannot carry workspace:admin" |
| `GET /v1/orgs/{id}/secrets` with `X-API-Key` | 200, metadata only, values never returned |
| `GET /v1/machines` after the probe | unchanged: one machine, `suspended`; no Secret created |
| `CreateMachineRequest` / `UpdateMachineRequest` / `ExecRequest` | OpenAPI: create has `env`, `envSecrets`, `directSecrets`, `secrets`, `vault`; **update has no `env`**; exec has `envs`, `secretEnvs` |
| Proxy round trip (`gh auth setup-git`, `git ls-remote https://…`) | **Not verified** — blocked by `workspace:admin` |
| `directSecrets` file into `~/.config/gh/hosts.yml` | **Not verified** — same blocker |
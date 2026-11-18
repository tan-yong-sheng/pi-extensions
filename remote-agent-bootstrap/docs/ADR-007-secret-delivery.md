# ADR-007: Delivering secrets and environment to remote hosts

## Status

Accepted (2026-11-14). Amended 2026-11-16: the Org Secrets conclusion is
corrected, and Direct Secrets are specified. Amends ADR-002 (secret delivery
is a provider capability behind the transport seam, not a branch inside
`deploy.sh`).

The 2026-11-14 conclusion — "Org Secrets are an optional layer, and without a
`workspace:admin` key the target plane is the only option" — was right about
*writing values* and wrong about *selecting* them. Writing a value needs
`workspace:admin`; selecting an existing value needs `machines:write`, and
reading delivery status needs `machines:read`. The correction is recorded in
§Amendment below and in ADR-016.

## Amendment: the block was on writing values, not on selecting them

The 2026-11-14 ADR concluded that Org Secrets were effectively unavailable to
the reference account, because the only route it had verified for touching
Secrets was the value-write route, and that route answers `403
missing_scope` with `requiredScopes:["workspace:admin"]`.

That reasoning does not carry over. There are two separate operations:

| Operation | Route | Scope needed |
|---|---|---|
| Create or replace a Secret's **value** | `PUT /v1/orgs/{id}/secrets/{name}` | `workspace:admin` |
| Select an existing Secret **on a machine** | `directSecrets` on create; `PATCH /v1/machines/{id}/secrets` | `machines:write` |
| Read a machine's Secret **status** | `GET /v1/machines/{id}/secrets` | `machines:read` |

A personal workspace's key can never carry `workspace:admin`, so the operator
creates and rotates values outside the kit. It does not need that scope to
*select* a Secret that already exists. So the split stands: **the operator
owns the value; the kit names it.**

Three consequences follow, and they are what ADR-016 specifies:

1. The kit never creates, replaces or rotates a Secret value. It has no
   business holding `workspace:admin`, and it would not use it if it could.
2. Proxy Secret delivery is not implemented. Proxy delivery substitutes a
   placeholder into HTTPS port 443 request headers, so it cannot carry a
   credential used in a request body, a credential sent over plain HTTP to a
   private address, or a credential used in request signing. The kit's own
   credentials need all three.
3. Direct Secret delivery is the mechanism. A Direct Secret's value lands in
   the machine, as an environment variable, as a file at a home-relative
   path, or both. The value is on the machine either way — Direct delivery
   buys rotation and status visibility, not isolation from the machine.

The rest of this ADR's decisions stand. Ordinary create-time `env` stays, for
ordinary machine configuration that is not a secret. Delivery is declared per
value, never inferred; there is no fallback tier, because a fallback fails
inside the sandbox at request time where the deploy is not looking. Secrets
are selected, never invented.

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

*Amended 2026-11-16: the target plane is not built. This decision describes
the mechanism that was designed; the implementation landed differently, and
the difference is recorded here rather than left to be discovered.*

Every deploy delivers values the operator controls directly:

- **InstaBox:** `env` in `POST /v1/machines`. This is not a later optimisation:
  `env` is fixed at create, and `UpdateMachineRequest` has no `env` field
  (verified), so there is no after-the-fact route to set it.
- **SSH:** `target.env`, written to a `0600` file over the transport.

This works on every transport, needs no provider scope, and is the behaviour a
`deploy.sh` can promise. It also states its cost plainly: **the real value is
in the box**, readable by every process there, and present in snapshots and
forks.

**What the implementation actually does.** `create --env-file` was never
built, and `[target]` has never had a production consumer: the reader
(`rb_config_get target KEY`) exists, but the only production read of a
credential is from `[control]`. The Tailscale auth key and the Magpie gateway
key are staged to the target as a mode-0600 file (`deploy.sh` `stage_secret`)
and read back by the component scripts from that file. So the value does land
in the box — the way decision 2 predicts — but it arrives by the transport
rather than by a target-plane table.

The difference is not cosmetic. A transport-staged file is a value the kit
carries, so the kit can deliver it to any target it can reach, SSH included.
A Direct Secret is a value the provider holds, so only the provider can
deliver it. The two mechanisms are not substitutes, and ADR-016 keeps them
apart.

Whether the kit must deliver credentials to traditional SSH hosts at all is
an open product question, decided separately. The `[target]` table stays in
the configuration schema: removing it is a schema change with its own
compatibility path, and it is not this ADR's business.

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

*Amended 2026-11-16:* whether a Direct Secret's environment variable is
visible to the scripts the kit runs is settled by the provider's own
contract, not by inference. The exec route runs `cmd` with `bash -lc` — a
login shell — and a Direct Secret's `env` destination is exported by login
shells, so on an InstaBox target the kit's staged script inherits it. The SSH
transport runs `ssh host "bash 'script'"`, which is not a login shell, so the
same script sees nothing there. ADR-016 records the finding, and the kit
reports it rather than promising it.

### 6. What the spec must state per value

- the reference (a `target.env` key, or an org Secret name),
- where it may be delivered (create-time `env`, target file, proxy, env
  Secret, direct Secret file),
- and what it must not do (a proxy Secret cannot carry a login file; a
  `directSecrets` path cannot be a file the box already owns).

### 7. Preference order, with the exposure named

*Amended 2026-11-16: proxy delivery is not implemented, so this preference
order is reduced to what remains.*

When a non-personal workspace with a `workspace:admin` key exists, prefer
proxy for API tokens and `directSecrets` files for login files
(`~/.config/gh/hosts.yml`, `~/.ssh/id_ed25519`), because neither puts the value
on disk or in a snapshot. Without one — the reference account's situation —
the target plane is the only option, and the spec must say so and require a
fine-grained token rather than a broad one.

**What remains after the amendment.** Proxy is out: it cannot carry a
credential used in a request body, a credential sent over plain HTTP to a
private address, or a credential used in request signing, and the kit's own
credentials need all three. So the order is: **ordinary create-time `env`
for configuration that is not a secret; Direct Secrets for a credential the
operator keeps in InstaBox.** Both put the value in the box. The difference is
that Direct Secrets are selected by name, so the operator rotates them in
InstaBox and the next deploy installs the new value into a running machine,
and so the kit can report whether each one landed.

## Consequences

- The kit gains no session auth. `lib/api.sh` stays one mode.
- The kit never holds `workspace:admin`, so it can never create or rotate a
  Secret's value. The operator does that in InstaBox.
- Direct Secret delivery is a provider capability. The kit selects; the
  provider delivers; the operator owns the value.
- Secrets are selected, never invented: the kit cannot create a value, so a
  missing Secret is a deploy failure with a message, not a prompt.
- A Direct Secret's value is on the machine. Direct delivery buys rotation
  and status visibility; it does not buy isolation from the machine.

*Superseded by the 2026-11-16 amendment, kept because the reasoning still
applies to what replaced it:*

- ~~`create --env-file` is required in v1, because `env` is create-only.~~
  Not built. The create path carries a Direct Secret selection instead
  (ADR-016), and ordinary create-time `env` remains available for
  configuration that is not a secret.
- ~~Tier 1/2 is gated on a capability the operator may not have. `auth`
  records `personal`/`tier` (ADR-006) and `status.sh` can report "proxy
  delivery unavailable: personal workspace" instead of surfacing a `403`
  mid-deploy.~~ Proxy is not implemented at all, so the tier does not exist.
  The capability the operator may not have — creating values — is reported
  as a fact about their account instead of surfacing as a `403` mid-deploy.
- ~~A hook that installs a login file from a proxy placeholder needs
  `gh auth setup-git` (or an equivalent credential helper) to return the
  placeholder; the token itself never lands.~~ No placeholder is involved.
  A Direct Secret's file destination is the mechanism for a credential a
  script must read.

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

*Amended 2026-11-16:* Direct Secrets do not keep the token out of the box —
the value is on the machine, as it is under the target plane. What they buy is
rotation without rebuilding the machine, and a status the operator can read.
That is enough to keep them, and the honest version of the case is this one
rather than the "never in the box" claim above.

### Automatic fallback from proxy to env
Rejected as unimplementable: the failure appears in the sandbox at request
time, not in the deploy.

## Open Questions

1. Can a signed-in session write Secrets to a **personal** workspace on the
   free tier? The route's scope rule says a personal org's *key* cannot carry
   `workspace:admin`; whether a session may is untested. One command settles
   it: `instabox login && instabox secrets set RB_PROBE --direct < /dev/null`,
   then read the Secret list back with the key.
2. ~~Is `PATCH /v1/machines/{id}/secrets` with a plain `machines:write` key
   accepted on a personal workspace?~~ **Settled 2026-11-16.** The route
   accepts the ordinary machine key; it needs `machines:write` only. The
   earlier "untested" note was an artefact of the same confusion the amendment
   corrects: no Secret could be written to select, so the selection route
   could not be exercised.
3. Rotation: does a rotated `target.env` value reach a target whose hook did
   not re-run? ADR-008's marker must include the value, or this fails silently.
   **Partly superseded:** a Direct Secret's rotation reaches a running
   machine through the provider's re-delivery call, without the hook re-running
   (ADR-016). A transport-staged value still has the problem.
4. Is a Direct Secret's environment variable visible to the scripts the kit
   runs? **Settled 2026-11-16.** On an InstaBox target, yes: the exec route
   runs a login shell (`bash -lc`), and a Direct Secret's `env` destination is
   exported by login shells. On an SSH target, no: the transport runs
   `ssh host "bash 'script'"`, which is not a login shell. The kit reports the
   visibility rather than assuming it (ADR-016).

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
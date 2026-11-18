# ADR-016: Direct Secrets — the operator owns the value, the kit selects it

## Status

Accepted — specified on 2026-11-16, to be implemented under
`.scratch/instabox-direct-secrets/` (see the spec and the tickets).

Amends ADR-007 (secret delivery). Extends ADR-006 (local config and
accounts) and ADR-009 (configuration layout).

## Context

The kit's credential paths are unsatisfactory in one of two ways.

**The values live in the control machine's config.** A GitHub token, a
database URL, a provider API key — these sit in
`~/.config/remote-agent-bootstrap/config.toml`, in a file the kit parses and
that holds several credentials at once. The operator manages a growing pile of
secrets by hand, with no rotation story and no record of which credential
reached which machine.

**The values live on the machine and nowhere else.** The kit's create-time
environment delivery puts the real value inside the sandbox, readable by every
process there, and it is fixed at create time: `UpdateMachineRequest` has no
`env` field, so there is no route to change it afterwards. Rotating a token
means recreating the sandbox.

InstaBox has a third option the kit does not use. An **Org Secret** holds a
value in the org, and a sandbox *selects* which Secrets it receives and where
each one lands — as an environment variable, as a file at a home-relative
path, or both. The operator creates and rotates the value inside InstaBox; the
kit only ever names it.

ADR-007 concluded that Org Secrets were unavailable to the kit, because the
only route it had verified for touching Secrets was the value-write route, and
that route needs a scope a personal org's key cannot carry. That reasoning
did not carry over: writing a value and selecting a value are different
operations, with different scopes. ADR-007 is amended accordingly.

## Decision

### 1. The kit selects; it never creates a value

| Operation | Scope needed |
|---|---|
| Create or replace a Secret's value | `workspace:admin` |
| Select an existing Secret on a machine | `machines:write` |
| Read a machine's Secret status | `machines:read` |

A personal workspace's key can never carry `workspace:admin`. So the
operator creates and rotates values outside the kit, and the kit names them.
This keeps `lib/api.sh` a one-auth-mode client: the kit never authenticates as
the owner, never holds a session, and never sees a value.

### 2. The declaration lives in a machine-keyed table, outside the managed region

```toml
[accounts.work.direct_secrets]
dev-box = [
  { secret = "GH_TOKEN",      env = "GH_TOKEN" },
  { secret = "PROD_PG",       env = "DATABASE_URL" },
  { secret = "OPENCODE_AUTH", file = ".local/share/opencode/auth.json" },
]
```

The table holds **references only**. `secret` names an existing Org Secret.
`env` and `file` are destinations; at least one is required.

Two shapes were tried and rejected, both by experiment rather than by reading
the code:

| Shape | Why it fails |
|---|---|
| A `direct_secrets` field on the machine's own declaration block | The machine writer buffers each declaration and, for the machine it writes, drops the whole block and appends a fresh one carrying only the name. The references are erased. |
| An array-of-tables whose header names the machine | TOML attaches that key *inside the last array element*. The machine name ends up hanging off one Secret rather than being its own entry. |

The sibling table survives a machine add, a machine removal, and an account
rewrite — all three verified by running the real writers against a fixture.

**Outside the managed region, deliberately.** The kit never writes this table.
The region exists so the kit can rewrite what it owns; a table the kit does not
own gains nothing by being inside it, and being outside it survives any future
change to the region writers.

### 3. Selection is declared, never inferred; there is no fallback

There is no "try Direct, fall back to create-time environment" and no "try
proxy". A Secret delivered by a mechanism the workload cannot use fails
*inside* the sandbox, at request time, where the deploy is not looking. The
declaration names the mechanism; the kit does what it says.

### 4. Proxy Secret delivery is not implemented

Proxy delivery substitutes a placeholder into HTTPS port 443 request headers.
It cannot carry a credential used in a request body, a credential sent over
plain HTTP to a private address, or a credential used in request signing. The
kit's own credentials need all three, so a proxy tier could not serve them.
Implementing it would be a promise the kit cannot keep.

### 5. Ordinary create-time environment delivery stays, unchanged

`env` on the create request remains create-only and remains the right tool for
ordinary machine configuration that is not a secret. The two mechanisms
coexist: create-time environment for configuration, Direct Secrets for a
credential the operator keeps in InstaBox.

### 6. Reconciliation replaces the selection in full, and an empty declaration clears it

The provider's update route replaces each supplied field wholesale and treats
an omitted field as unchanged. So the reconcile step is mandatory rather than
optional: a machine whose declaration is now empty must be actively cleared,
or a Secret the operator removed keeps being delivered forever.

Reconciliation therefore runs on **every** deploy, not only on create. It is
idempotent. A machine that declares nothing and has nothing selected is left
alone — the route is not called, because there is nothing to change. A machine
that declares nothing and *does* have a selection is cleared.

### 7. The reconcile step lives behind the transport seam

It is provider-shaped work, so it belongs to the InstaBox transport. The deploy
script carries no provider branch for it, and the SSH transport gains no
provider-shaped work. That is ADR-002's rule.

The step runs once the target is ready — after the machine exists and is
running, and before the components are installed. A Secret that is selected but
not yet delivered is useless to a component that starts immediately.

A delivery problem the provider reports as *pending* does not fail the deploy.
The route's own contract is that a successful response does not mean every path
has been delivered. The step reports the provider's status; it does not claim a
success it cannot verify.

### 8. A missing or unusable Secret fails the deploy, with a message

Selection rejects unknown names, names that resolve to a Secret with the wrong
delivery mode, and names from another org. None of these can be recovered by
retrying, so each is a deploy failure that names the problem: which Secret,
which machine, and which of the three reasons applies. The kit does not prompt,
and it does not skip silently. A deploy that selected fewer Secrets than
declared is a deploy that did not do what was asked.

### 9. Names and paths are validated before any API call

- An environment name matches `^[A-Za-z_][A-Za-z0-9_]{0,127}$`, is not a
  reserved name (shell variables such as `PATH`, `HOME`, `BASH_ENV`, `ENV`,
  `IFS`, session and trust-store variables), and carries no `INSTABOX_` or
  `SSH_` prefix.
- A file path is home-relative, has no `..` components, and is at most 255
  characters.
- A Secret name matches the identifier pattern.

Validation happens on the control machine, before the request, while the kit
still knows which declaration is at fault.

### 10. Status reporting goes in the provider's existing surface

The kit's status output is organised by product group, and every group has a
drill-down enforced by the component-parity check. Secrets are neither a
component nor a product area, so a new group would be a new concept in the
status surface for something that is a provider concern.

Delivery status therefore belongs to the provider's own surface — the listing
verb, which already reports each sandbox's name, id, state and local material.
The listing gains the selected Secret names and the provider's delivery status
for each. No new status group, no new drill-down, no new top-level script.

The status output never contains a value. The provider's read route returns
metadata and status only, and the kit prints only what that route returns.

### 11. A preflight check for referenced Secrets

The deploy validates its credentials before it spends money (ADR-015).
Referenced Secrets are the same kind of thing. The preflight lists the org's
Secret metadata — which needs only `machines:read` — and checks that every
referenced Secret exists in the org that owns the machine. A missing Secret is
a preflight failure with a message.

The check is advisory in one direction only: if the org's Secret list cannot be
read, the deploy continues and the selection step reports the problem, because
an unreadable list is not proof of a missing Secret.

### 12. Environment visibility to the kit's own scripts

**Settled 2026-11-16: on an InstaBox target, a Direct Secret's environment
variable IS visible to the scripts the kit runs.**

Two facts combine. The provider's exec route runs `cmd` with `bash -lc` — a
login shell as the sandbox's login user, after the login profile (the
provider's OpenAPI, `POST /v1/machines/{id}/exec`). A Direct Secret's `env`
destination is exported by login shells (the same document's `DirectSecret`
schema: "its real value as the variable `env` (exported by login shells)"). A
login shell that exports a variable hands it to everything it starts, so the
kit's staged script inherits it. Reproduced locally with the kit's exact
shape: a login shell running `bash script.sh` sees the profile-exported
variable in the inner script.

**The SSH transport differs.** `ssh host "bash 'script'"` is not a login
shell, so the same script on a traditional SSH host sees nothing. That
asymmetry belongs to the two transports, not to the Secret.

So the kit reports the visibility in its status output, because "it depends on
the transport" is a fact an operator needs before writing a hook that reads a
credential — and because a future change to the exec route's shell would
otherwise silently break that hook.

### 13. Direct Secrets put real values on the machine

Stated plainly because it is the property most easily misread. A Direct
Secret's value is present on the machine, readable by processes there. File
destinations are backed by the provider's tmpfs secret store and reachable
through a home-relative symlink, so the value is not written to the machine's
disk — but it is still on the machine.

Direct delivery buys rotation and status visibility. It does not buy isolation
from the machine.

### 14. The machine name is the key, and an unused key is reported

Machine names are constrained to `^[a-z0-9][a-z0-9-]{0,62}$`, so they are valid
TOML bare keys and need no quoting.

A key naming a machine that does not exist is inert: nothing selects it. The
kit reports it rather than deleting it, because the declaration is the
operator's intent, and the machine may simply not have been created yet.

### 15. The target plane is not built, and this ADR does not build it

The configuration schema has a `[target]` table, documented as per-target
secrets delivered to a machine and never exported. It has never had a
production consumer: the reader is called from the configuration library, from
a comment in the deploy script, and from test scripts. It is not in the
operator documentation.

So there is nothing to deprecate, because no operator has ever used it. The
decision worth recording is that **the target plane is not built, and Direct
Secrets are not its replacement for every transport.**

- **Direct Secrets are InstaBox-only.** They are a provider capability. A
  traditional SSH host has no provider to hold a Secret.
- **The credentials the kit delivers today do not come from `[target]`.** The
  Tailscale auth key and the Magpie gateway key are read from `[control]`,
  staged to the target over the transport as a mode-0600 file, and read back by
  the component scripts from that file.
- **The kit's own credentials are not Direct-Secret-shaped.** The gateway key
  travels as a file the component reads; a Direct Secret's environment variable
  reaches the kit's scripts on an InstaBox target, but not on an SSH host,
  because only the provider's exec route runs a login shell. A file
  destination is the shape that works on every transport.
- **The SSH path is undecided.** Whether the kit must deliver credentials to
  traditional SSH hosts at all is a product question this ADR does not answer.

So: the `[target]` table stays in the schema, because removing it is a schema
change with its own compatibility path. No production code path reads it, and
this ADR adds none. If the kit later decides it must deliver credentials to
SSH hosts, that work gets its own decision and its own mechanism; it does not
revive `[target]` by default, and it does not reuse the Direct Secrets
mechanism, because that mechanism is provider-shaped.

## Consequences

- The operator keeps secret values in InstaBox, not in the control machine's
  config file. The config file holds references and destinations.
- Rotating a credential happens in InstaBox and reaches a running machine on
  the next deploy, without rebuilding the machine.
- The kit never holds `workspace:admin` and never sees a Secret's value.
- The kit's own credentials are unaffected. They come from `[control]` and are
  staged over the transport, because they must work on every transport.
- A Direct Secret's value is on the machine. A file destination keeps it off
  the disk; nothing keeps it away from processes on the box.
- A setup that uses no Org Secrets is unaffected: an account with no
  `direct_secrets` table declares nothing, and the reconcile step issues no
  request.

## Alternatives Considered

### Write Secret values from the kit
Rejected. It needs `workspace:admin`, a personal org's key can never carry it,
and the kit has no business holding a scope that can rewrite every credential
in an org.

### Proxy Secret delivery
Rejected. See decision 4.

### Fall back from Direct Secrets to create-time environment
Rejected. See decision 3.

### Put the references on the machine's declaration block
Rejected. The machine writer destroys them. See decision 2.

### A new status group for Secrets
Rejected. Secrets are a provider concern, not a product area. See decision 10.

## Open Questions

1. Can a signed-in session create a Secret in a personal free org? Untested;
   the InstaBox command-line client is not installed in the environment this
   was designed in. It does not block selecting Secrets that already exist.
2. Whether the kit must deliver credentials to traditional SSH hosts at all.
   See decision 15.

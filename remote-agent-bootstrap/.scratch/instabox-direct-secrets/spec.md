# InstaBox Direct Secrets — the kit selects Org Secrets, the operator owns the values

Status: ready-for-agent
Category: enhancement

## Problem Statement

An operator running the remote-agent-bootstrap kit over InstaBox sandboxes has
nowhere good to put a credential that the sandbox needs but the control machine
should not carry around. The kit's own credential paths are all unsatisfactory
in one of two ways:

- **The values live in the control machine's config.** A GitHub token, a
  database URL, a provider API key — these are written into
  `~/.config/remote-agent-bootstrap/config.toml` on the control machine, in a
  file that the kit parses and that holds several credentials at once. The
  operator ends up managing a growing pile of secrets by hand, with no
  rotation story and no record of which credential reached which sandbox.
- **The values live on the sandbox and nowhere else.** The kit's existing
  create-time environment delivery puts the real value inside the sandbox,
  readable by every process there, and it is fixed at create time: the update
  request has no environment field, so there is no route to change it
  afterwards. Rotating a token means recreating the sandbox.

InstaBox has a third option the kit does not use: **Org Secrets**. A Secret
holds a value in the org, and a sandbox *selects* which Secrets it receives
and where each one lands — as an environment variable, as a file at a
home-relative path, or both. The operator creates and rotates the value
inside InstaBox; the kit only ever names it.

The operator wants that. They want the kit to honour the selection they
declared, and they want the kit to stop being the place where secret values
are kept.

Two things make this less trivial than "add a field".

First, **the kit has to be able to name a Secret that does not exist yet, and
fail honestly when it does.** A missing Secret is a deploy failure with a
message, not a prompt and not a silent skip.

Second, **the natural place to put the selection in `config.toml` is a place
the kit's own writers will destroy.** The machine-declaration writer rewrites
the block it manages and drops everything else in it. That was found by
running the writer, not by reading it.

## Solution

The operator declares, in `config.toml`, which existing InstaBox Org Secrets
each machine should receive and where each should land:

```toml
[accounts.work.direct_secrets]
dev-box = [
  { secret = "GH_TOKEN",      env = "GH_TOKEN" },
  { secret = "PROD_PG",       env = "DATABASE_URL" },
  { secret = "OPENCODE_AUTH", file = ".local/share/opencode/auth.json" },
]
laptop-vm = [
  { secret = "GH_TOKEN", env = "GH_TOKEN" },
]
```

The table holds **references only**. The value lives in InstaBox. The operator
creates it there, rotates it there, and the kit never sees it.

When the kit deploys to a machine, it reconciles that machine's selection
against the API: the machine ends up with exactly the Secrets the operator
declared, in exactly the destinations declared, and nothing left over from a
previous selection.

The kit reports what it selected and what the provider says about delivery,
without ever printing a value.

## User Stories

1. As an operator, I want the kit to deliver a credential to a sandbox that
   I keep in InstaBox, so that I stop copying secret values into the control
   machine's config file.
2. As an operator, I want to rotate a credential in InstaBox and have the
   sandbox receive the new value, so that I can rotate without rebuilding
   sandboxes.
3. As an operator, I want the kit to select Secrets per machine, so that a
   credential reaches the machine that needs it and not the others.
4. As an operator, I want to declare the same Secret for several machines by
   name, so that I do not repeat the reference for each one.
5. As an operator, I want to give a Secret a different environment variable
   name on the machine than the Secret's own name, so that the credential
   lands under the name the workload expects.
6. As an operator, I want to receive a Secret as a file at a home-relative
   path, so that a tool that reads a credential file works without me
   writing one.
7. As an operator, I want to receive one Secret as both an environment
   variable and a file, so that two workloads can share one credential.
8. As an operator, I want to declare a Secret with no destination for a
   machine, so that the reference is inert rather than wrong.
9. As an operator, I want the kit to refuse a declaration that names no
   destination, so that a typo fails loudly instead of silently selecting
   nothing.
10. As an operator, I want the kit to refuse an environment name that the
    machine reserves, so that the deploy does not fail later inside the
    sandbox for a reason I cannot see.
11. As an operator, I want the kit to refuse a file path that escapes the home
    directory, so that a Secret cannot be written outside the machine's home.
12. As an operator, I want a deploy to fail with a clear message when a
    declared Secret does not exist in the org, so that I learn about the
    typo rather than finding a missing credential later.
13. As an operator, I want a deploy to fail with a clear message when the
    Secret exists but with a delivery mode my declaration cannot use, so that
    the mismatch is explained at the point of the deploy.
14. As an operator, I want a deploy to fail with a clear message when my
    account key cannot select Secrets, so that I know whether to fix the key
    or to change the account.
15. As an operator, I want to see which Secrets the kit selected for a
    machine, so that I can confirm the configuration reached the API.
16. As an operator, I want to see the provider's delivery status for each
    selected Secret, so that I know whether the credential actually landed.
17. As an operator, I want the kit never to print a Secret value in its
    output, so that a deploy log is safe to paste.
18. As an operator, I want the kit never to write a Secret value into the
    control machine's config, so that my config holds references only.
19. As an operator, I want removing a Secret from a machine's declaration to
    remove it from that machine, so that a decommissioned credential stops
    being delivered.
20. As an operator, I want a deploy that declares no Secrets to leave the
    machine's Secret selection empty, so that a removed declaration does not
    leave a stale selection behind forever.
21. As an operator, I want a deploy to be safe to run twice, so that the
    selection ends up the same both times.
22. As an operator, I want a dry run to show which Secrets would be selected
    and which would be removed, without changing anything.
23. As an operator, I want the kit to keep my own tables in the config file
    untouched, so that the kit does not interfere with my notes.
24. As an operator, I want the machine-declaration writer to leave my Secret
    references alone when it adds or removes a machine, so that my
    declarations are not silently deleted by an unrelated operation.
25. As an operator, I want the account writer to leave my Secret references
    alone when it saves a new API key, so that rotating my key does not
    disturb my Secret declarations.
26. As an operator, I want the kit to tell me about a reference to a machine
    that does not exist, so that I can see it is inert rather than guess.
27. As an operator, I want to know whether my account can create Secret values
    at all, so that I know whether to create the value in InstaBox by hand.
28. As an operator, I want the kit to tell me that the provider cannot
    deliver a Secret to a machine without breaking the deploy, so that a
    failed deploy is explained.
29. As an operator, I want the kit's configuration to have one documented way
    to declare a credential per machine, so that I do not maintain a
    configuration table that nothing reads.
30. As an operator, I want the kit to keep the target-plane table in its
    configuration schema while it decides separately whether to build it, so
    that a schema change does not land as a side effect of this feature.
31. As an operator, I want a credential that a component script reads to
    arrive as a file rather than an environment variable, so that the
    component can read it the way it reads its other staged values.
32. As an operator, I want the kit to work unchanged for a setup that uses no
    Org Secrets at all, so that adopting this changes nothing until I use it.
33. As an operator, I want the kit to work unchanged for a traditional SSH
    host, so that this feature is about the InstaBox provider and not about
    every target.
34. As an operator, I want the ordinary create-time environment delivery to
    keep working, so that the non-secret configuration I set today is
    unaffected.
35. As an operator, I want to know that a Secret delivered to a machine is
    readable by processes on that machine, so that I do not mistake Direct
    Secrets for a way to keep a value off the box.
36. As an operator, I want the kit to tell me whether a Secret's environment
    variable is visible to the scripts the kit runs, so that I know whether
    my hook can read it.
37. As an operator, I want the kit's status output to mention a Secret
    selection that the provider reports as not delivered, so that I find out
    before the workload does.
38. As an operator, I want the kit to leave a Secret's value out of the
    provider's audit trail requests it makes, so that the value never travels
    anywhere it does not need to.

## Implementation Decisions

### 1. The kit selects; it never creates a value

Creating or replacing a Secret value requires `workspace:admin`, and a
personal org's API key can never carry that scope — the write route answers
`403 missing_scope` with `requiredScopes: ["workspace:admin"]`. Selecting a
Secret on a machine needs only `machines:write`, and reading delivery status
needs `machines:read`.

So the split is: the operator creates and rotates values in InstaBox; the kit
names them. This matches ADR-007's rule that Secrets are selected, never
invented, and keeps `lib/api.sh` a one-auth-mode client.

### 2. The declaration lives in a machine-keyed table, outside the managed region

This is the decision that experiment forced, and it is the one most likely to
be got wrong.

A `direct_secrets` field written on a machine declaration block does not
survive. The machine writer buffers each declaration, and for the machine
being written it drops the whole block and appends a fresh one carrying only
the name. Any other key in that block is lost. This was confirmed by running
the writer against a fixture, not by reading it.

The alternative nested form is also wrong, for a different reason: an
array-of-tables whose header names a machine does not create a per-machine
entry. TOML attaches that key *inside the last array element* instead. The
parse shows the machine name hanging off the last Secret, not as its own
entry.

So the references live in a sibling table keyed by machine name, outside the
marked region:

```toml
[accounts.work.direct_secrets]
dev-box = [
  { secret = "GH_TOKEN", env = "GH_TOKEN" },
  { secret = "PROD_PG", env = "DATABASE_URL" },
  { secret = "OPENCODE_AUTH", file = ".local/share/opencode/auth.json" },
]
```

This shape was verified against the real writers: it survives a machine
add, a machine removal, and an account rewrite. Both writers were run against
a fixture carrying this table and the table came through unchanged, with the
machine declarations, the account table and the operator's own tables intact.

The table sits outside the region because the kit never writes it. The region
exists so the kit can rewrite the parts it owns; a table the kit does not own
buys nothing by being inside it, and being outside it survives any future
change to the region writers.

### 3. Selection is declared, never inferred; there is no fallback

There is no "try Direct, fall back to create-time environment" and no "try
proxy". A Secret delivered by a mechanism the workload cannot use fails
*inside* the sandbox, at request time, where the deploy is not looking. The
declaration names the mechanism; the kit does what it says.

### 4. Proxy Secrets are not implemented

Proxy delivery substitutes a placeholder into HTTPS port 443 request headers.
It cannot carry a credential used in a request body, a credential sent over
plain HTTP to a private address, or a credential used in request signing. The
kit's own credentials need all three. Proxy delivery is therefore not a
candidate for the kit's credentials, and implementing a tier that cannot serve
them would be a promise the kit cannot keep.

### 5. Ordinary create-time environment delivery stays, unchanged

Plain environment configuration on the create request is still create-only —
the update request has no environment field — and it remains the right tool
for ordinary machine configuration that is not a secret. The two mechanisms
coexist: create-time environment for configuration, Direct Secrets for
credentials the operator keeps in InstaBox.

### 6. Reconciliation replaces the selection in full, and an empty declaration clears it

The update route replaces each supplied field wholesale and treats an omitted
field as unchanged. That makes the reconcile step mandatory rather than
optional: a machine whose declaration is now empty must be actively cleared,
or a selection the operator removed keeps being delivered forever.

So reconciliation runs on **every** deploy, not only on create. It is
idempotent — the same declaration produces the same selection — and it is the
only thing that removes a Secret the operator took out of the declaration.

A machine that declares nothing and has nothing selected is left alone: the
route is not called, because there is nothing to change. A machine that
declares nothing and *does* have a selection is cleared.

### 7. Where the reconcile step runs, and what it must not do

The reconcile step belongs to the InstaBox transport, behind the transport
seam, not in the deploy script. The deploy script carries no provider branch
for it. That is ADR-002's rule, and it keeps the SSH transport free of
provider-shaped work.

The reconcile step runs once the target is ready — after the machine exists
and is running, and before the components are installed. A Secret that is
selected but not yet delivered is useless to a component that starts
immediately, so selection comes before installation.

The step must not fail the whole deploy on a delivery problem that the
provider reports as pending. The route's own contract is that a successful
response does not mean every path has been delivered. The step reports the
provider's status; it does not claim success it cannot verify.

### 8. A missing or unusable Secret fails the deploy, with a message

Selection rejects unknown names, names that resolve to a Secret with the
wrong delivery mode, and names from another org. None of these can be
recovered by retrying, so each is a deploy failure that names the problem:
which Secret, which machine, and which of the three reasons applies.

The kit does not prompt, and it does not skip silently. A deploy that
selected fewer Secrets than declared is a deploy that did not do what was
asked.

### 9. The environment name and file path are validated before any API call

The provider's rules, verified against the live schema:

- An environment name matches `^[A-Za-z_][A-Za-z0-9_]{0,127}$`, is not a
  reserved name (shell variables such as `PATH`, `HOME`, `BASH_ENV`, `ENV`,
  `IFS`, session and trust-store variables), and carries no `INSTABOX_` or
  `SSH_` prefix.
- A file path is home-relative, has no `..` components, and is at most 255
  characters.
- A Secret name matches the same identifier pattern as an environment name.

Validation happens on the control machine, before the request. A declaration
that cannot be delivered is a configuration error, and the kit catches it
while it still knows which line of the operator's file is at fault.

### 10. Status reporting goes in the provider's existing surface, not a new status group

The kit's status output is organised by product group, and every group has a
drill-down enforced by the component-parity check. Secrets are not a
component and not a product area, so a new group would be a new concept in
the status surface for something that is a provider concern.

Delivery status therefore belongs to the provider's own surface — the listing
verb, which already reports each sandbox's name, id, state and local
material. The listing gains a column for selected Secret names and the
provider's delivery status for each.

The status output never contains a value. The provider's read route returns
metadata and status only, and the kit prints only what that route returns.

### 11. A preflight check for referenced Secrets

The deploy validates its credentials before it spends money. Referenced
Secrets are the same kind of thing: a deploy that will fail on a typo should
fail in the preflight, not after a machine has been created and billed.

The preflight lists the org's Secret metadata — which needs only
`machines:read` — and checks that every referenced Secret exists in the org
that owns the machine. A missing Secret is a preflight failure with a
message. The check is advisory in one direction only: if the org's Secret
list cannot be read, the deploy continues and the selection step reports the
problem, because an unreadable list is not proof of a missing Secret.

### 12. Environment visibility to the kit's own scripts

**Settled, 2026-11-16: on an InstaBox target, a Direct Secret's environment
variable IS visible to the scripts the kit runs.**

The earlier draft of this spec assumed the opposite, and the assumption was
wrong. Two facts combine:

- The provider's exec route runs `cmd` with `bash -lc` — a **login shell** as
  the sandbox's login user, after the login profile (from the provider's
  OpenAPI, `POST /v1/machines/{id}/exec`: "Runs `cmd` with `bash -lc` as the
  sandbox's login user… after exporting `envs` and changing to `cwd`").
- A Direct Secret's `env` destination is exported by login shells (from the
  OpenAPI's `DirectSecret` schema: "its real value as the variable `env`
  (exported by login shells)").

A login shell that exports a variable hands it to everything it starts, so the
kit's staged script inherits it. Reproduced locally with the kit's exact
shape — a login shell running `bash script.sh`:

```
$ HOME=… bash -lc 'bash script.sh'
inner script sees: value-from-profile
```

So a hook, or any component script, can read a Direct Secret delivered with an
`env` destination — on an InstaBox target.

**The SSH transport is different.** `ssh host "bash 'script'"` is not a login
shell, so the same script on a traditional SSH host sees nothing:

```
$ bash script.sh
inner script sees: <absent>
```

That asymmetry is a property of the two transports, not of the Secret. It
matters because the kit's own credentials are staged over the transport as a
file, which is why the file destination exists and why the kit's own
credentials are not Direct-Secret-shaped.

**What the kit does with this.** The kit reports the visibility in its status
output, because "it depends on the transport" is a fact an operator needs
before writing a hook that reads a credential — and because a future change
to the exec route's shell would otherwise silently break that hook.

### 13. Direct Secrets put real values on the machine

This is stated plainly because it is the property most easily misread. A
Direct Secret's value is present on the machine, readable by processes there.
File destinations are backed by the provider's tmpfs secret store and
reachable through a home-relative symlink, which means the value is not
written to the machine's disk — but it is still on the machine.

Direct delivery buys rotation and status visibility. It does not buy
isolation from the machine.

### 14. The machine name is the key, and an unused key is reported

Machine names are constrained to `^[a-z0-9][a-z0-9-]{0,62}$`, so they are
valid TOML bare keys and need no quoting.

A key naming a machine that does not exist is inert: nothing selects it. The
kit reports it rather than deleting it, because the declaration is the
operator's intent, and the machine may simply not have been created yet.

### 15. What changes in the provider's API layer

Three new calls, all in the provider's API layer, alongside the existing
create and list calls:

- **Select**: replace a machine's Secret selection. Sends the direct
  references for that machine.
- **Read**: read a machine's selections and delivery status. Metadata only.
- **Refresh**: ask the provider to re-deliver a machine's managed Secrets in a
  running sandbox. Takes no body. This is what makes a rotation reach a
  machine that is already running.

The refresh call is what makes the rotation story real: the operator changes
the value in InstaBox, and the next deploy asks the provider to install the
new value into the running sandbox. Existing processes must still reload
their own environment — the provider says so, and so does the kit.

### 16. The create path carries the selection too

A machine created with a selection is created with it, so a fresh sandbox
never has a window where it is running without the credential it was declared
with. Both create paths — the provider's own create verb and the deploy's
provisioning path — build the same selection from the same declaration.

### 17. The target plane is not built, and the decision to leave it unbuilt is recorded here

The kit's configuration schema has a `[target]` table, documented as
per-target secrets delivered to a machine and never exported. It has never
had a production consumer: the value reader is called from the configuration
library, from a comment in the deploy script, and from three test scripts.
It is not in the operator documentation.

So there is nothing to deprecate, because no operator has ever used it. The
decision worth recording is that **the target plane is not built, and Direct
Secrets are not its replacement for every transport.**

The reasoning:

- **Direct Secrets are InstaBox-only.** They are a provider capability. A
  traditional SSH host has no provider to hold a Secret, so the question of
  delivering a credential to it does not go away with this feature.
- **The credentials the kit actually delivers today do not come from
  `[target]`.** The Tailscale auth key and the Magpie gateway key are read
  from the control plane, staged to the target over the transport as a
  mode-0600 file, and read back by the component scripts from that file.
  `[target]` was never the source of those values.
- **The kit's own credentials are not Direct-Secret-shaped.** The gateway key
  travels to the target as a file the component reads; a Direct Secret's
  environment variable is loaded into login shells, and the kit runs its
  scripts without a login shell, so an environment destination is the wrong
  shape for a value a component script must read. A file destination is the
  right shape, and that is the case the file destination exists for.
- **The SSH path is undecided.** Whether the kit must deliver credentials to
  traditional SSH hosts at all is a product question this feature does not
  answer.

What this means concretely:

- The `[target]` table stays in the configuration schema, because removing it
  is a schema change with its own compatibility path, and it is not this
  feature's business.
- No production code path reads it, and this feature adds none.
- If the kit later decides it must deliver credentials to SSH hosts, that
  work gets its own decision and its own mechanism. It does not revive
  `[target]` by default, and it does not reuse the Direct Secrets mechanism,
  because that mechanism is provider-shaped.

### 18. Two ADRs move, and one is amended

The implementation branch already implements the subject matter of ADR-006,
ADR-007, ADR-009 and ADR-011, but their ADR files live on the
`docs/secrets-hooks-spec` branch. ADR-007 in particular still carries the
conclusion that Org Secrets are blocked, which this work overturns: the block
was on *writing values*, not on *selecting* them.

So the ADR set that governs this area moves onto the branch that implements
it, ADR-007 is amended to separate value writes from machine selection and
to specify Direct Secrets, and a new ADR records the secret-delivery design
decided here. ADR-006 and ADR-009 and ADR-011 move without amendment.

## Testing Decisions

### What makes a good test here

A good test asserts what the operator can observe: what the kit sends to the
API, what it reports, and what it refuses. It does not assert on internal
function names, on the shape of an intermediate value, or on the order of
calls that the operator cannot see. The tests are behavioural, and they run
without a network and without a sandbox, so no test ever bills a machine.

### The seams

Three seams, chosen because each covers a contract the operator can
distinguish, and each with existing prior art in the kit.

**Seam 1 — the provider's API surface, over a faked API.** The provider's
request function is replaced with a stub that records each request — method,
path and body — to a file, because the code under test runs inside command
substitutions and a variable written there does not survive. The tests assert
that:

- a create carries the machine's direct references in the request body;
- the reconcile step issues the selection request against the right machine;
- the selection body carries one entry per reference, with the destination
  the operator declared;
- an empty declaration issues a selection request with an empty list;
- a machine with nothing declared and nothing selected issues no request;
- the status read reports the provider's delivery status per Secret;
- the refresh request is issued with no body;
- no request body contains a Secret value.

Prior art: the provisioning tests, which already fake the API this way and
assert on recorded requests.

**Seam 2 — the config reader.** The reader is asked for the references of one
account and one machine, and the assertions cover both what it returns and
what it refuses:

- it returns the references for the machine named, and none for a machine
  that is not named;
- it returns an empty list for an account with no declarations;
- it refuses an environment name that does not match the required pattern;
- it refuses an environment name with a forbidden prefix;
- it refuses a file path containing `..`;
- it refuses a reference with neither an environment nor a file destination;
- it refuses a reference with no Secret name;
- it reads references for a machine that does not exist, so the kit can
  report them.

Prior art: the config tests, which use a fixture config file and a
`check label want got` helper.

**Seam 3 — writer durability.** The machine writer and the account writer are
run against a fixture config carrying a `direct_secrets` table, and the
assertions are that the table comes through byte-identical after:

- a machine is added;
- a machine is removed;
- the account's key is rewritten.

Each writer has its own existing test file, and the assertions are additions
to those files rather than a new file.

Prior art: the existing writer tests for both writers.

### One seam fewer, honestly

The ideal number of seams is one. It is not one here, and it should not be
made to be: seam 1 is the API contract, seam 2 is the config contract, and
seam 3 protects a property that is invisible in the others and that was
already found to be false once. Merging them would not reduce the number of
assertions, only the number of files.

### A test that fails when the feature is removed

The writer-durability assertions fail if the `direct_secrets` table is read
from the machine declaration block instead of the sibling table, because the
writer erases it there. That is the regression this seam exists to catch, and
it is caught by a test that never touches the network.

## Out of Scope

- **Writing Secret values.** The kit never creates, replaces or rotates a
  Secret value. The operator does that in InstaBox. A route that imports a
  batch of Secrets requires `workspace:admin`, which a personal org's key
  cannot carry, and the kit has no business holding that scope.
- **Proxy Secret delivery.** It cannot serve the kit's own credentials, and
  implementing a tier that cannot would be a promise the kit cannot keep.
- **The personal free workspace's ability to write Secrets.** Whether a
  signed-in session can write a Secret in a personal org is untested, and the
  InstaBox command-line client is not installed in the environment this was
  designed in. This does not block selecting Secrets that already exist.
- **The provider's command-line client's renamed features.** The client
  offers secret-related options that are not yet enabled for these accounts.
  The kit uses the HTTP API, which is available.
- **Deleting a Secret.** Deleting a Secret is an operator action in
  InstaBox, and it removes that Secret's grants on every machine at once.
- **Environment delivery to traditional SSH hosts.** The SSH transport stages
  its own file over the transport. This feature is about the InstaBox
  provider. Whether the kit must deliver credentials to SSH hosts at all is
  an open product question, decided separately from this feature.
- **A new status group or a new top-level script.** The provider's listing
  surface gains the reporting; the status groups are unchanged.
- **Reconciling the provider's machines against the config.** The existing
  sync verb already does that, in the other direction, and is untouched.
- **Reading Secret values.** No route returns them, and the kit does not
  try.
- **The provider's proxy acknowledgement and guest environment
  installation being treated as one thing.** The provider reports them
  independently, and so does the kit.

## Further Notes

### Where this came from

The design was settled against two sources rather than by preference: the
live InstaBox OpenAPI, for the request and response contracts; and the kit's
own config writers, run against fixtures, for the placement of the
declaration. The second source overturned the first attempt. A shape that
looked natural — the references on the machine's own declaration block — is
destroyed by the kit's own writer, and that was only visible by running it.

### The two shapes that were tried and rejected

| Shape | Why it fails |
|---|---|
| References on the machine declaration block | The machine writer drops the whole block for the machine it writes and appends a fresh one with only the name. The references are erased. |
| An array-of-tables header naming the machine | TOML attaches the key inside the *last array element*. The machine name ends up hanging off one Secret rather than being its own entry. |

### The open question that remains

Whether a signed-in session can create a Secret in a personal free org is
untested. One operator action settles it:

```sh
instabox login
instabox secrets set RB_PROBE --direct < /dev/null && instabox secrets rm RB_PROBE --yes
```

If a session can, the operator can create values without any other access.
If it cannot, the operator needs a workspace with an admin key to create
values, and the kit still selects Secrets created there. Either way the
kit's behaviour is the same, which is why this is a question about the
operator's setup and not about the kit.

### The divergence this lands in

The two branches have diverged, and the implementation branch already
implements the configuration work whose ADRs live on the other branch. This
spec targets the implementation branch, because that is where the code and
the tracker configuration are. Part of the work is moving that ADR set
across, so that the branch that implements a decision is also the branch that
records it.

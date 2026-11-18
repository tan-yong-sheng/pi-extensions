# ADR-011: Account resolution by discovery

## Status

Accepted (2026-11-14). Implemented on this branch (2026-11-16): there is no
default account, and a machine's account is resolved from the API, with a
declaration pinning it.

Amends ADR-009 decisions 2 and 3, and resolves ADR-009 open question 1.

## Context

ADR-009 decision 2 gave the InstaBox key a fallback chain:

```
[accounts.<name>] → [accounts.default] → [control].instabox_api_key → $INSTABOX_API_KEY
```

and decision 3 made the fleet a flat declaration:

```toml
[[machines]]
name    = "dev-box"
account = "work"
```

Both are wrong for a multi-account setup, and wrong in the same way: **they
make the wrong account reachable without anyone noticing.**

### The silent fallback

With a fallback chain, an operator who has `work` and `personal` configured
and forgets `--account` gets `[accounts.default]`, or `[control]`, or the
environment. Each of those is a plausible key, so the command succeeds — on
the wrong workspace. A deploy that quietly targets the wrong account's
sandboxes is worse than a command that refuses to run, because the operator
has no signal that anything went wrong.

ADR-009 kept the chain for one reason: *"an existing single-account setup
keeps working with no file edit at all."* That reason applies to the first
migration only. It is not a property worth carrying forward.

### The manual declaration

ADR-009 decision 3 asks the operator to write down which account owns each
machine. That is a **derivable fact**, and declaring it creates a third source
of truth that can disagree with the other two:

- An InstaBox sandbox created in the web console has no entry until the
  operator adds one by hand.
- A sandbox moved between workspaces has a stale entry.
- The `account` value is a bare string in one table pointing at a table
  elsewhere in the file. A typo is not a parse error — it is a wrong key.

Three facts make derivation possible:

1. **A key reaches exactly one workspace.** ADR-006 verified live: `GET
   /v1/orgs` with a key returns exactly one org, and the key reaches nothing
   outside it.
2. **A machine name is unique fleet-wide.** ADR-006 decision 2.
3. **A machine lives in exactly one workspace.**

Together: *which account owns machine X* is a question the API can answer.
For each configured account, `GET /v1/machines` with that account's key lists
that account's machines; the account that lists X is the one that owns X.

The account is therefore **discovered, not declared**.

### The flat shape

ADR-009 decision 3 put `[[machines]]` at the top level with an `account`
string per row. That separates a machine from the key it depends on by a
string reference, and scatters the fleet across the file instead of grouping
it under the account that owns it.

The operator's actual question — *"which machines does this account own?"* —
is answered more directly when the machines live under the account.

## Decision

### 1. There is no default account

`[accounts.default]` does not exist. `[control].default_account` does not
exist. `$INSTABOX_API_KEY` is not a fallback.

An account is resolved explicitly, by one of two routes:

- **Discovery**, for a machine the operator names (decision 2).
- **`--account NAME`**, for a command that is not about a named machine.

If neither yields an account, the command fails and says which accounts it
tried. There is no chain, and no silent selection.

```
$ deploy.sh dev-box
ERROR: 'dev-box' was not found in any configured account.
       Searched: work, personal
       Add it to the account that owns it, or check the machine name.
```

The single-account case is not a special case. With one account configured,
discovery finds the machine in it, and `--account` still works.

### 2. A machine's account is discovered from the API

Resolving a machine name to an account:

1. List the machine names each configured account can see, via
   `GET /v1/machines` with that account's key.
2. The account whose list contains the machine is that machine's account.
3. The command then proceeds with that account's key.

The lookup is a cache for the duration of one command. The kit does not
persist "machine X belongs to work" anywhere, because it re-derives it.

**A machine two accounts both claim is an error, not a coin flip.** The kit
stops and names both accounts:

```
ERROR: 'dev-box' is listed by both the 'work' and the 'personal' account.
       Machine names must be unique fleet-wide. Rename one of them, or
       remove the stale entry.
```

The API's duplicate-name rule across workspaces is not verified (ADR-006
records the within-workspace rule as unverified for the same reason — the
free plan has one machine), so the kit checks this itself rather than
assuming the server rejects it.

**Discovery is only needed for a machine the operator named.** A command that
acts on the whole fleet — `deploy.sh` with no host, `status.sh --all`,
`t3-unpair.sh --prune-dead` — resolves each host's account separately, using
the same rule. A fleet spanning two accounts deploys each host with its own
key.

### 3. Machine declarations are nested under their account, and optional

```toml
[accounts.work]
instabox_api_key = "ibk_..."

[[accounts.work.machines]]
name = "dev-box"

[[accounts.work.machines]]
name = "build-box"

[accounts.personal]
instabox_api_key = "ibk_..."

[[accounts.personal.machines]]
name = "laptop-vm"
```

One account, many machines, grouped with the key they depend on. There is no
`account = "..."` string to mistype: the nesting *is* the reference.

The declaration is **optional**. It exists for two things:

- **Pinning.** An entry says "this machine belongs to this account", and
  discovery stops searching. Useful when a machine is stopped, or when
  discovery is ambiguous.
- **Intent.** It records the fleet the operator intends to run, so a machine
  that the API cannot see right now is reported rather than silently
  absent.

With no declarations at all, the kit behaves exactly as before this ADR:
hosts are discovered from `ssh_config`, and each host's account is resolved
by discovery.

**TOML shape constraints**, verified with `tomllib`:

| Shape | Result |
|---|---|
| `[[accounts.work.machines]]` | valid — an array of tables under an account |
| `[accounts.work.machines]` | valid, but a single table; not usable for "many machines" |
| both under the same account | **invalid** — `Cannot overwrite a value` |

So an account uses the array form `[[accounts.<name>.machines]]`. An account
with no machines simply omits the section.

### 4. `providers/instabox.sh list` lists every account

```
$ providers/instabox.sh list

ACCOUNT  work
NAME               ID                        STATE     DESIRED
dev-box            mch_abc123                running   running
build-box          mch_def456                stopped   running

ACCOUNT  personal
NAME               ID                        STATE     DESIRED
laptop-vm          mch_ghi789                running   running
```

One section per configured account, each from that account's `GET
/v1/machines`. An account whose key is missing or whose request fails prints
its error and the command continues — one unusable key must not hide another
account's fleet.

`list` needs no `--account` and no machine name, because the whole point is
to show every account's fleet at once. `list --account work` narrows the
output to that one account, for an operator who wants the old single-account
view.

### 5. `--account` is an explicit override, never a default

`--account NAME` means *"use this account's key"*. It never means *"fall back
to this"*.

For a command that acts on a named machine, `--account` overrides discovery.
The kit checks that the machine is actually visible to that account, and
fails if it is not, rather than deploying with a key that cannot see the
target:

```
ERROR: 'dev-box' is not visible to account 'work'.
       It is visible to account 'personal'.
```

For a command that acts on an account but not on a named machine — `auth`,
`create` — `--account` is required, because the verb has no machine to
discover an account from. `list` is the exception: with no `--account` it
lists every account (decision 4), and with one it narrows to that account.

### 6. `create` records the machine under the account that made it

`providers/instabox.sh create --account work dev-box` writes a
`[[accounts.work.machines]]` entry for the new machine, because the kit
knows which account's key created it. `delete` removes it.

This is a convenience, not a requirement: a machine created outside the kit
simply has no declaration and is discovered like any other.

## Consequences

- **A wrong-workspace deploy is no longer silent.** Every account resolution
  names the account it used, and an ambiguous or absent one fails.
- **A console-created sandbox works with no configuration.** It is discovered
  like any other machine. ADR-009 open question 1 is answered by discovery;
  no `--adopt` verb is needed.
- **`--account` is required for `providers/instabox.sh` verbs that act on an
  account but not on a named machine** — `auth`, `create`, `snapshot*`.
  `list` is the exception: no `--account` lists every account.
- **Fleet mode costs one API call per account per host.** With two accounts
  that is two calls per host. The list result is cached for the duration of
  one command, so a fleet deploy of N hosts across 2 accounts is 2 list
  calls, not 2N.
- **ADR-009's `[accounts.default]`, `[control].default_account` and the
  `$INSTABOX_API_KEY` fallback are removed.** An existing single-account
  setup must add `[accounts.<name>]` — one table — but no other change.
- **The kit must read `[accounts.*]` generically.** The set of accounts is
  whatever the file declares, so the parser iterates the `accounts` table
  rather than looking for known names. This is also what makes decision 4
  work.
- **`[[accounts.<name>.machines]]` is written by the kit** when `create` adds
  an entry, so it must live inside a marked region. TOML forbids declaring
  the same table twice, so the region for one account's machines is
  contiguous and the kit replaces it whole.

## Alternatives Considered

### Keep the fallback chain

Rejected. A fallback exists to make the common case convenient. In a
multi-account setup it is the mechanism by which the wrong account gets
chosen, and it does so successfully — which is what makes it dangerous. The
single-account convenience it protects is served by discovery: with one
account configured, discovery finds the machine.

### Keep `[[machines]]` flat with an `account` string

Rejected. It separates a machine from the key it depends on by a string
reference across the file, and a typo in that string is a wrong key rather
than an error. Nesting puts the machines beside the key, which is where the
operator's question points.

### Make `[[machines]]` mandatory

Rejected. It makes the operator maintain a list the API already knows, and
it blocks every sandbox that was not created by the kit. Discovery covers
those cases; a declaration is a convenience and a pin, not a precondition.

### Discover the account by trying each key until one works

Rejected. It is discovery with an extra step: the kit would still have to
list each account's machines to know whether a *different* account also
claims the name. Listing first gets the ambiguity check for free.

### One account per command invocation

Rejected. A fleet that spans two accounts would then need two invocations, and
an operator who forgets runs the second command over hosts the first already
covered. Per-host resolution makes the fleet a single command, and each host
still gets the right key.

### Keep the account's machines in a separate table per account

Rejected. TOML's duplicate-table rule means an account's key and its machine
list cannot both be appended independently; the kit would have to rewrite
whole regions to add a machine. Nesting them keeps one account's content
contiguous, which is what region replacement needs.

## Open Questions

1. **Does a key see only its own workspace's machines?** **Answered 2026-11-14:
   no.** Verified twice with two real keys and a live sandbox: the owning
   account saw it, the other account's key did not, and the two lists were
   disjoint. ADR-006's live check of one-org-per-key also held on a second
   independent pair. Decision 2 stands.
2. **Does the discovery lookup fit inside the kit's timeout budget?** A
   fleet deploy now waits for one list call per account before the first
   target is touched. If an account's key is slow or hanging, the fleet
   deploy waits. A per-account timeout and a clear failure may be needed.
3. **Should a pinned declaration that disagrees with discovery win, or
   fail?** Decision 3 says a pin stops the search, so the pin wins. If the
   API says otherwise, the pin is stale — but silently ignoring the API
   would let a stale pin send a command to the wrong account. Failing on
   disagreement may be the safer rule.
4. **Does `[[accounts.<name>.machines]]` need more than `name`?** A machine
   the operator wants to record might also carry the shape it should have
   (`--vcpus`, `--mem-mib`), so a fleet can be recreated from the file. ADR-009
   open question 2 asks the same about the flat form.

## Verification

Facts established while writing this ADR:

| Fact | Evidence |
|---|---|
| `[[accounts.work.machines]]` is valid TOML | `tomllib` parses it; result `{'accounts': {'work': {'instabox_api_key': ..., 'machines': [{'name': ...}]}}}` |
| `[accounts.work.machines]` and `[[accounts.work.machines]]` cannot coexist | `tomllib.TOMLDecodeError: Cannot overwrite a value` |
| A nested `[[accounts.<name>.machines]]` survives inside a marked region | a region containing `[accounts.work]` + `[accounts.work.machines]` parses; `tomllib` reads `accounts.work.machines` |
| Two `[[accounts.work.machines]]` entries may live in separate regions | two regions parse to `machines: [{'name': 'dev-box'}, {'name': 'build-box'}]` |
| A key reaches exactly one workspace | ADR-006 Verification: `GET /v1/orgs` with `X-API-Key` → 200, exactly one workspace |
| Machine names are unique fleet-wide | ADR-006 decision 2 |
| Duplicate machine names across workspaces are not rejected by the API | ADR-006 Verification: "Not verified" — the free plan has one machine, so a create cannot run |
| `ib_list_machines` walks every page | `lib/api.sh:199`, paginates on `nextCursor` |
| The kit reads no org or workspace field from a machine | no `orgId`/`org` read in `lib/` or `providers/`; `ib_get_machine` returns the raw body |

### Live evidence, 2026-11-14

Two real InstaBox keys, in `~/.config/remote-agent-bootstrap/config.toml` as
`[accounts.work1]` and `[accounts.work2]`:

| Check | Result |
|---|---|
| `GET /v1/orgs` with work1's key | 200, exactly one org (`kind=personal`, `tier=free`) |
| `GET /v1/orgs` with work2's key | 200, exactly one org, a **different** `orgId` |
| `GET /v1/machines` with work1's key | 200, `{"machines":[],"nextCursor":null}` |
| `GET /v1/machines` with work2's key | 200, `{"machines":[],"nextCursor":null}` |
| `GET /v1/machines/<name>` for a deleted machine | 404 `not_found` — a name not in the list is not resolvable |
| `GET /v1/snapshots` with work1's key | 3 snapshots, all `status=ready`, all with the same `sourceMachineId` |
| `GET /v1/machines/<that sourceMachineId>` | 404 — **the machine was deleted; its snapshots survived it** |

### The discovery test

Run twice, independently — once by a peer session, once by the author, each
creating its own probe sandbox and deleting it afterwards.

| Step | Result |
|---|---|
| `POST /v1/machines` with work1's key | **202**, `{"id":"op_…","machineId":"m_…","state":"queued",…}` |
| Machine settles | `queued` → `creating` → `running`, visible to work1 only |
| `GET /v1/machines` with **work1** (owner) | 200, count **1**, `["adr011-verify-01"]` |
| `GET /v1/machines` with **work2** (other account) | 200, count **0**, `[]` |
| Overlap between the two accounts | **none** |
| `DELETE /v1/machines/<id>` | 202, `state=queued`; the machine leaves the list asynchronously |
| After cleanup | both accounts: **zero machines** |

**Verdict: a key does not see another workspace's machines.** The two
workspaces are disjoint at the machine-listing level, so decision 2's
discovery rule holds. `ib_list_machines`'s documentation — *"every sandbox in
the caller's orgs"* — is accurate in the plural only across the caller's own
orgs, not across workspaces.

Two API behaviours the kit already handles, confirmed by the live test:

- `POST /v1/machines` requires an `Idempotency-Key` header
  (`400 bad_request` without one). The kit sends one
  (`providers/instabox.sh:662`).
- `DELETE /v1/machines/<id>` requires `X-Confirm-Delete` to carry the
  machine's id or name — not the literal string `true`. The kit sends the id
  (`providers/instabox.sh:869`).
- Deletion is asynchronous: the `DELETE` returns `202` with a queued op, and
  the machine leaves `GET /v1/machines` a few seconds later. A kit that
  deletes and immediately re-lists sees a stale entry.

### Still unverified

| Check | Expected |
|---|---|
| Two accounts can hold the same machine name | the ambiguity error of decision 2 is reachable — **not tested**; the two accounts here were never given the same name |
| A key's list is complete on a busy workspace | the list paginates; `ib_list_machines` walks every page, but pagination was not exercised against a multi-page list |

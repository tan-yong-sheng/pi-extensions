# ADR-015: The deploy validates its credentials before it spends money

## Status

Accepted — implemented in `deploy.sh` (`preflight`), `lib/preflight.sh` and
`scripts/test-preflight.sh` (2026-11-15).

Extends ADR-013 (deploy provisions the target) and ADR-014 (config.toml is
the only prerequisite).

Amended 2026-11-15 (later the same day): the principle reaches the pairing
step — `scripts/t3-pair.sh` refuses to mint a token on a target whose
Tailscale control connection is wedged, the same don't-spend-on-a-broken-
endpoint rule one hop earlier than the preflight but after it. See
"Amendment: the pairing gate" below.

Amended 2026-11-17: the Tailscale auth-key check is **removed**. The
metadata lookup that replaced the format check could not prove that the
configured secret matched the record it looked up, and it failed closed on
an API or OAuth error. A check that cannot see the thing it checks should
not gate a deploy. See "Amendment: no Tailscale auth-key check" below.

Amended 2026-11-18: the amendment above is corrected again, because the
"the node drops off the tailnet" symptom it describes has **two** causes
with different repairs. See "Amendment: two ways a node leaves the tailnet"
below.

## Amendment: no Tailscale auth-key check

The Tailscale auth key was checked in two generations, and both are gone.

The first was a format check: the key starts with `tskey-auth-`. It could
reject a typo and nothing else, and it cost nothing.

The second was a metadata check. An OAuth client with `auth_keys:read` can
read a key *record* — its id, its expiry, whether it is revoked. The
preflight derived the record id from the secret (`tskey-auth-<keyID>-<secret>`),
queried the record, and failed the deploy when the record was expired,
revoked, or unreadable.

That check was removed because it did not check the credential the deploy
actually uses:

- **The API never returns the auth-key secret.** It returns the record's
  metadata. The check could prove that *a* record was active; it could
  never prove that *the configured secret* was that record's secret. An
  operator who paired a valid record id with a dead secret passed the
  preflight and failed at the target anyway — the same failure the check
  was built to prevent, one machine creation later.
- **It failed closed on unrelated failures.** An expired OAuth token, a
  missing `auth_keys:read` scope, a Tailscale API outage, a wrong tailnet
  — each blocked a deploy whose auth key was perfectly good. The check
  turned an infrastructure hiccup into a dead deploy.
- **It added configuration to answer a question it could not answer.** A
  Tailscale OAuth client, a key id, and a tailnet became the price of
  admission for a check with a known blind spot.

Registration on the target is the only real test, and it already happens
there: `scripts/tailscale.sh` runs `tailscale up --auth-key=...` and fails
the step when the key is rejected. That is where the truth lives.

So the preflight no longer looks at the Tailscale auth key at all. It
still warns when no auth key is configured, because a target without one
does not join the tailnet — that is a configuration fact, not a
credential fact.

The honest cost, stated plainly: a dead Tailscale key still costs a
machine creation, and the failure arrives at the TAILSCALE component with
the backend's own `invalid key` message. The ADR accepts this gap rather
than pretending a check that cannot see the secret is more than it is.

## Amendment: the pairing gate

The same day, a second spend-on-a-broken-endpoint failure showed up one
step later in the deploy: a sandbox's tailscaled sat wedged — `tailscale
status` exit 0, `BackendState=Running`, but `Self.Online=false`,
`Health[]` carrying `map response long-poll timed out`, every Serve HTTPS
request timing out. Pairing on that node would have minted a token for an
endpoint the operator cannot reach, linked a dead environment into the
app, and left the deploy reporting a paired host that is not paired in any
usable sense.

So the target half of pairing checks the control connection before it
mints: `scripts/t3-pair.sh` reads the same `tailscale status --json` the
status probe reads and refuses with `SERVE_STATE: DEGRADED` when
`Self.Online` is false or `Health[]` is non-empty, naming the health
entries and the fix (`sudo systemctl restart tailscaled` on the target).
A failed pair does not fail the deploy — the stack is installed and merely
unpaired, as ADR-004 already says — but the reason is now the truth.

This is the preflight's principle applied to the token: validate before
you spend, and state honestly what a check can and cannot see. The
control machine cannot see whether a Tailscale auth key is good — no
endpoint validates an auth key, and the Admin API never returns the key
secret. Target registration is the final test.

## Context

A deploy that reaches the target with a broken credential wastes the work
it already did and stops the host half-configured. Observed live
(2026-11-15): a deploy to `instabox:work-box-01` created the machine,
reached it, installed Tailscale — and then failed on the login step with
`backend error: invalid key` because the auth key in `config.toml` had
expired. The machine existed, the deploy had spent its money, and nothing
was usable. A second live failure the same day: the hub provider
registered with a **gateway key that staged as an empty file** (fixed
separately, `be8206f`), which the deploy discovered only at the HUB
component — component 4 of 10.

Both failures are the same shape: the credential was wrong *before* the
deploy started, and nothing checked. The kit asks the operator to notice
only when a component fails mid-deploy.

### What can be validated from the control machine, honestly

Research and live probing (2026-11-15) established what each credential
permits:

| Credential | Validation possible? | How |
|---|---|---|
| InstaBox `api_key` | **Yes, fully** | `GET /v1/machines?limit=1` with the key. Any 2xx proves the key works; 401/403 proves it does not. |
| Magpie gateway key + URL | **Yes, fully** | `GET $URL/v1/models` with `Authorization: Bearer $KEY`. 200 proves both the key and the URL answer. |
| Tailscale auth key | **No** | No public endpoint accepts an auth key. `api.tailscale.com/api/v2/*` returns 401 `API token invalid` for auth keys and API access tokens alike (probed live: the real stored key and a fake-but-well-shaped key are indistinguishable). The Admin API exposes a key *record*, never the secret, so a record lookup cannot validate the secret the deploy uses. Registration — the only real validation — happens on the target, from `tailscaled`, against `controlplane.tailscale.com`. |

So a preflight cannot promise "your Tailscale key will work." It can
promise "your other two credentials definitely work," and it says so
rather than implying a third check it does not make.

## Decision

### 1. `deploy.sh` runs a preflight before it provisions anything

The preflight runs after argument parsing and target discovery, **before
the first machine is created or contacted for install work**. A deploy
with a dead credential must fail in one second at the top, not after
creating a sandbox.

### 2. The preflight checks, per deploy (not per uninstall)

- **Every configured account's key**, against the account's provider
  (`GET /v1/machines?limit=1` for InstaBox). One dead account fails the
  preflight; `--all` would have used every account, so every account is
  checked.
- **The gateway key and URL together** (`GET $URL/v1/models`), because a
  wrong URL with a right key is the same failure as a wrong key.
- **The gateway URL is reachable** before any component runs —
  `connection refused` from the hub is discovered in one second, not at
  the HUB step.

The Tailscale auth key is **not** checked. See "Amendment: no Tailscale
auth-key check" above for why a check that cannot see the secret must not
gate a deploy.

The key's *lifetime*, however, is a different matter from its value, and
the distinction is not visible from the target. See "Amendment: the
auth-key lifetime" below.

### 3. The preflight is fail-fast with a repair message

Each failure names the key, where it lives (`config.toml` section), and
where to get a replacement. The deploy exits 1 before provisioning. The
`--uninstall` path runs **no** preflight: an uninstall must work when
credentials are broken — that is when it is needed most.

### 4. `status.sh` never runs the preflight

Status reports. A dead key must not blind the tool the operator reaches
for when things are broken (same reasoning as ADR-013 decision 2:
status never creates; here, status never gates on credentials either).
Where a probe needs the API, status already reports the failure in place.

### 5. The preflight is a library, and its checks are testable offline

`lib/preflight.sh` exposes `rb_preflight_deploy`; the HTTP checks are
thin wrappers over `ib_request` (InstaBox) and plain `curl` (Magpie).
The tests fake the network: a mock `curl` binary on PATH fed by fixture
files. No test touches a real API.

### 6. Bypass is explicit and loud

`--skip-preflight` exists for the rare case where an account is
temporarily unreachable (network partition, provider outage) but the
operator knows the key is good. It prints a warning naming what was
skipped. There is no config-file opt-out: a deploy either checks or an
operator says so on the command line, every time.

## Amendment: the auth-key lifetime

> **Corrected 2026-11-17.** This amendment originally blamed the auth
> key's own expiry. The registration history shows that was wrong: the
> nodes carry the default 180-day node-key expiry, and each heal was
> followed by a *different* node id that lapsed again within the hour.
> The cause is the tailnet's node-key expiry / device-approval policy,
> not the auth key. Read the correction below before acting on it.

Removing the auth-key *check* (above) does not remove the auth-key
*problem*. A key can be accepted at registration and still stop working
later, and the kit has no way to see that coming. This amendment records
the diagnosis so it is not re-derived from scratch each time it appears.

**The Mode A symptom.** A target that deployed cleanly drops off the
tailnet hours later. The daemon reports:

```
PollNetMap: initial fetch failed 404: node not found
```

The node is not in the tailnet's map, so the control plane reports it as
absent. The doctor notices, the deploy re-registers with
`tailscale up --reset`, and the install completes clean — then the other
target does the same, so the boxes take turns.

**What it is not.** Each of these was measured and ruled out:

- *Network path failure.* IPv4 and IPv6 to `controlplane.tailscale.com`
  both answer in about a second. The IPv6 timeout in the log is a
  symptom of a node the server is already refusing.
- *Sandbox recycle or run-window expiry.* The node's `Created` timestamp
  is unchanged across a drop, and the machine's uptime is continuous.
- *Auth-key consumption.* The configured auth key's lifetime does not
  explain the node drop; auth-key expiry and node-key expiry are separate.
  A re-registration may mint a new node id, which is why Mode B must be
  repaired before the reset step.

**What it is.** The node's authorization lapses. The daemon's own
registration responses say so directly:

```
RegisterReq: got response; nodeKeyExpired=true,  machineAuthorized=true
RegisterReq: got response; nodeKeyExpired=false, machineAuthorized=false; authURL=true
```

`nodeKeyExpired=true` means the node key's window closed;
`machineAuthorized=false` with `authURL=true` means the control plane
demanded an interactive login. Those are Mode A signals. Mode B has no
404: the node stays in the control plane while the daemon's long-poll
fails.

**Correction (2026-11-17, after a second incident).** The first reading
of this amendment blamed the *auth key's* lifetime. The recorded
registration history says otherwise, and the correction matters because
the two lead to different admin-console actions.

The node-key expiry that Tailscale applies to a node is **180 days**
(the tailnet default), measured directly on both boxes:

```
Self.Created    = 2026-11-17T10:02:03Z
Self.KeyExpiry  = 2027-05-16T10:02:03Z     (+180.0 days exactly)
```

A node whose key expires in 180 days cannot be the thing that lapses
twice inside a single morning. And the healed nodes carry that same
180-day expiry, yet have been stable for hours across several sandbox
suspend/wake cycles.

What the registration history actually shows, on `work-box-01`:

```
08:53:10  node=VKQQy   authorized=true
09:03:59  node=VKQQy   nodeKeyExpired=true
09:04:39  node=5ja3R   authorized=true
10:01:04  node=5ja3R   nodeKeyExpired=true
10:01:07  node=5ja3R   machineAuthorized=false; authURL=true
10:02:03  node=5ja3R   authorized=true     <- stable for the rest of the day
```

Each healing produced a **different node id** (`VKQQy` -> `5ja3R`), and
each healed node lapsed again **49 and 56 minutes later**. That is not
a key expiring; that is the control plane repeatedly deciding that the
credential it just accepted is not good enough, and the daemon retrying
until the *latest* registration sticks.

**What it most likely is.** The tailnet's key-expiry policy, not the
auth key's own expiry. Tailscale's own documentation distinguishes the
two:

> If an auth key expires, any device authorized by it remains authorized
> until its node key expires. [...] By default, node keys automatically
> expire every 180 days. You can change the default node key expiry from
> the Key Expiry section of the Device management page.

The auth key is only the *door*; the node key is the device's ongoing
identity, and *that* is what the tailnet can shorten independently. A
node that is re-registered every time it drops restarts its 180-day
countdown from the registration, which is exactly the pattern observed:
each heal grants a fresh window, and the node is dropped again before
that window means anything.

**The consequence.** The configured auth key's own expiry is not the
lever here. The lever is the **tailnet's node-key expiry policy** (and
the device approval setting that goes with it), which the local client
cannot read and the kit cannot see.

**The fix is in the admin console, not the kit.** In the Device
management page:

1. Check the tailnet's **Key Expiry** setting. If it is set to days or
   hours rather than 180 days, that is the cause.
2. Check **Device approval**. If approval is required, every
   re-registration lands in a pending state until a human approves it,
   which is what `machineAuthorized=false; authURL=true` looks like from
   the daemon.
3. For these two fleet boxes, consider **disabling key expiry for the
   device** (available on all plans, and the documented answer for
   headless infrastructure), or moving them to an ACL tag, which has key
   expiry disabled by default.

**What the kit deliberately does not do.** It does not check the key's
expiry, for the reason above: `tailscale status --json` reports
`AuthKeyExpiry: null` for the local node, and no endpoint validates an
auth key. A check that cannot see the credential must not gate a deploy.
What the kit does do is repair the drop — see the amendment below for the
recovery order.

## Amendment: two ways a node leaves the tailnet

> **Corrected 2026-11-18.** The amendment above describes one fault. There
> are **two**, they look the same from outside the box, and their repairs
> are opposites: one preserves the node's identity and the other changes
> it. Applying the wrong one is destructive, so the kit now tells them
> apart.

The amendment above was written from a `404: node not found` incident.
A later incident looked identical from the outside — the box was off the
tailnet, the provider timed out, the deploy repaired it — but the cause
was completely different.

### Mode A — the node is gone from the control plane

As described above. The daemon logs `404: node not found`, and the control
plane no longer has the node. The kit does not use a `LoggedOut` field:
`tailscale status --json` does not expose one. `BackendState` and
`Self.ID` only say whether the daemon still has an identity to try to
preserve; the control-plane view and the daemon journal are the
discriminators.

### Mode B — the daemon is wedged; the node never left

The daemon logs:

```
control: map response long-poll timed out!
monitor: time jump detected (slept 7h17m55s), probably wake from sleep
Received error: PollNetMap: context canceled
health(warnable=mapresponse-timeout): error: Tailscale hasn't received a network map ...
```

**The node is still in the control plane.** A peer on the same tailnet
listed it as offline with `expired: null` and a recent `lastSeen`, which
is only possible if the control plane still holds the node. The daemon is
not polling correctly, so it never learns it is connected.

This was reproduced deterministically on `work-box-01`: a 780-second
suspend and resume left the node `Online=false` with the same node id
(`n5QEMuRV3j11CNTRL`), the same `Created` timestamp, **zero** 404
events, and one `PollNetMap` error. A 37-second freeze produced the
time-jump and the poll reset but did not leave the node offline — the
wedge needs a long enough freeze to matter.

**The repair is `sudo systemctl restart tailscaled`.** It needs no auth
key, and the daemon re-runs its login with the node key it already holds:

```
control: doLogin(regen=false, hasUrl=false)
control: RegisterReq: onode= node=[5ja3R] fup=false nks=false
control: RegisterReq: got response; nodeKeyExpired=false, machineAuthorized=true; authURL=false
```

The same node id came back online in under a second. The `onode=` field
and the unchanged id are the proof that the identity was reused rather
than re-minted.

### Why the distinction matters

`tailscale up --reset` is the repair for Mode A, and it is **wrong** for
Mode B: `--reset` drops the node's identity and mints a new node id. A
fleet healed by resetting every node has every node's id changed, and the
peers' view of each other goes stale with it. The earlier heals in this
fleet did exactly that, which is why the node id was different on every
incident.

So the recovery order is now:

1. `.Self.Online == true` → do nothing. A healthy node is never touched.
2. Offline but the daemon still has an identity (`BackendState` is not
   `NeedsLogin`/`Stopped`/`NoState` and `Self.ID` is present) → restart
   `tailscaled`, wait for the same node to come back. This is Mode B, and
   it needs no auth key.
3. Still offline after the restart, or the daemon has no identity to
   preserve → register the node again with `tailscale up --reset`. This is
   Mode A, and it is the only step that changes the node's identity.

`scripts/tailscale.sh` implements the ladder and
`scripts/test-tailscale.sh` covers all four branches — healthy, wedged,
wedged-with-a-failed-restart, and genuinely deleted.

**The tailnet policy advice does not apply to Mode B.** Mode B needs no
admin-console change at all: the control plane still has the node and the
daemon recovers it by itself. Only Mode A points at Key Expiry and
Device approval.

### Telling the two apart on a live host

```bash
# What identity does the local daemon think it has? BackendState=Running
# with a Self.ID means there is an identity to preserve; NeedsLogin or an
# empty ID means there is not. Neither proves the control plane still has
# the node — that is the next check.
tailscale status --json | python3 -c 'import json,sys; d=json.load(sys.stdin); s=d.get("Self") or {}; print("BackendState:", d.get("BackendState")); print("Online:", s.get("Online")); print("ID:", s.get("ID"))'

# The control plane's own view, from a peer on the same tailnet.
tailscale status --json | grep -o '"expired":[^,}]*'
```

A peer that reports `expired: null` with a recent `lastSeen` is telling
you the node is still there.

**A note on measuring this.** Two measurement mistakes produced false
signals while this was being diagnosed, and both are easy to repeat:

- Counting `404` in the daemon journal matches the digits inside timing
  values such as `usec=40440858622`. One such grep reported "18 404s
  in the last 3 hours" on a box that had none; the correct count of
  `node not found` was **0**.
- The `node not found` window **starts exactly at a sandbox wake**
  (`time jump detected`, `slept 14m20s`). The InstaBox sandbox
  auto-suspends after 1800 seconds and resumes on demand, so the drops
  are wake-triggered, not clock-triggered. The 180-day node-key expiry
  is what the node *carries*; the wake is what *exposes* it, because a
  resumed daemon re-registers and is judged against the tailnet's
  current policy.



- A dead InstaBox key, wrong gateway URL, or revoked gateway key stops
  the deploy in seconds, before any machine is created or started.
- A dead Tailscale auth key still costs a machine creation — the
  preflight cannot see it. The failure arrives at the TAILSCALE component
  with the backend's `invalid key` message. The ADR accepts this gap
  rather than pretending a check that cannot see the secret is more than
  it is.
- `--uninstall` and `status.sh` behaviour is unchanged: both work with
  broken credentials, by design.
- The preflight adds two HTTP calls per InstaBox account and one to the
  gateway, ~1–2s on a normal fleet. It makes no Tailscale API call.

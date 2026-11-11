# ADR-013: Validate Exported Agent Models Against the Live Magpie Catalog

## Status

Accepted — implemented and verified live on `target-vm` (2026-11-10).

## Context

ADR-012 replaced the dry-run's `magpie ls` count with a config-file
verification. It reported **6 of 7** agents as correctly routed, with only
`crush` flagged.

That was wrong. Chasing the `crush` warning exposed two independent defects
that a config-presence check cannot see, because in both cases magpie writes
the setting **successfully** and the failure only appears at call time.

### Defect 1 — host-local providers were exported as hub models

The host's Crush agent uses a provider defined only in its own rc file:

```
# ~/.config/crush/crushrc
provider add cliproxyapi --type openai-compat \
  --base-url "http://localhost:8317/v1" ...
```

`cliproxyapi` is not a Magpie provider and is not served by the hub. But
`agents-export.sh` prefixed `hub/` onto every provider-qualified model:

```
magpie crush small hub/cliproxyapi/agnes/agnes-2.5-flash
```

The gateway rejects it:

```
magpie knows no model "cliproxyapi/agnes/agnes-2.5-flash";
did you mean agnes/agnes-2.5-flash, agnes/agnes-video-2.5-flash
```

The correct remote value is `hub/agnes/agnes-2.5-flash`, which resolves.

### Defect 2 — the exported profile was stale

`~/.config/magpie/profiles.json` was dated 2026-11-07. The live catalog had
renamed the coding router; the profile still referenced the old id:

| Profile (stale) | Live catalog |
|---|---|
| `group/group-coding-router` | `group/router-coding` |

Confirmed against the gateway:

```
group/group-coding-router  -> magpie knows no model "..."; did you mean group/router-coding
group/router-coding        -> OK
```

Five of the seven hub-routed agents (`claude`, `codex`, `pi`, `opencode`,
`dsh`) pointed at the stale id. The remote's magpie cached the old model list
18 hours earlier and could not refresh it, so the stale ids still resolved
locally on the target — which is exactly why nothing failed visibly.

### Why the failure was silent

`agents-setup.sh` ran every command as `magpie <agent> <model> 2>/dev/null || true`.
A model the gateway rejects is written into the agent config without error.
The `|| true` then discarded whatever magpie had to say about it, and the
replay exited 0.

## Decision

### 1. Validate at export time — `agents-export.sh`

The exporter now reads the **live** Magpie catalog (`magpie models`) and
refuses to write a setup script that references a provider-qualified model the
catalog does not contain. "Provider-qualified" means the value carries a
`provider/...` form (`group/router-coding`, `cliproxyapi/agnes/x`). A bare
model name such as `claude-opus-4-6` has no provider and is resolved locally by
the agent, so it is passed through unvalidated rather than rejected. An unknown
qualified model is a hard error with a ranked suggestion:

```
==> live catalog: 64 models
ERROR: 6 setting(s) reference models that a remote cannot resolve:
  claude.model = 'group/group-coding-router'
           model 'group/group-coding-router' is not in the live Magpie catalog
           did you mean: group/router-coding, group/router-image-generation, ...
  crush.small = 'cliproxyapi/agnes/agnes-2.5-flash'
           model 'cliproxyapi/agnes/agnes-2.5-flash' is not in the live Magpie catalog
           did you mean: agnes/agnes-2.5-flash, agnes/agnes-video-2.5-flash, ...
```

Suggestions are ranked by token overlap, which catches both failure shapes:
a token reordering (`group-coding-router` → `group/router-coding`) and a
provider swap (`cliproxyapi/agnes/x` → `agnes/x`).

### 2. Fail the replay instead of swallowing it

`agents-setup.sh` no longer uses `|| true`. Each command records failure and
the script exits non-zero at the end:

```bash
magpie claude hub/group/router-coding || { echo "ERROR: failed to apply: ..." >&2; fail=1; }
...
if [ "$fail" -ne 0 ]; then
  echo "ERROR: one or more agent settings could not be applied." >&2
  exit 1
fi
```

### 3. Check resolvability at verify time — `verify-agent-routing.py`

Config presence is not enough. The verifier now also loads the hub's model
catalog and reports a model the gateway cannot serve as `[unresolvable]`:

```
[info]   catalog: 64 models (resolvability checked)
[unresolvable] claude: hub/group/group-coding-router - the hub does not serve this model; the setting is written but calls will fail
[unresolvable] codex: hub/group/group-coding-router - ...
[unresolvable] dsh: hub/group/group-coding-router - ...
[ok]      hermes  hub/cline/cline-free/nemotron-3.5-super-vl  (CLI not installed; config verified)
[unresolvable] opencode: magpie/hub/group/group-coding-router - ...
[unresolvable] pi: hub/group/group-coding-router - ...
[missing] crush.small: expected hub/cliproxyapi/agnes/agnes-2.5-flash - no config file at ~/.config/crush/crush.json

agent routing: 1 ok, 1 ok-without-CLI, 1 not-applied, 5 unresolvable
```

The provider prefix is stripped before the lookup, so `hub/group/x`,
`magpie/hub/group/x` and `group/x` all resolve against the same catalog entry.

### 4. Ship the catalog — `hub-catalog.sh`

`hub-catalog.sh` writes the gateway's `/v1/models` list to `hub-catalog.txt`
and the file is uploaded alongside the other scripts. It is regenerated
whenever the gateway's model set changes:

```bash
./hub-catalog.sh          # -> hub-catalog.txt
```

`hub-catalog.txt` is generated output, not source: it is refreshed from the
live gateway rather than edited by hand.

## Consequences

- The dry-run on `target-vm` now reports **1 of 7** agents as actually
  usable, instead of the previously reported 6. The number went *down*
  because the earlier figure was counting written-but-broken configs.
- A stale profile can no longer be exported. The operator must refresh it
  from live agent state (`magpie save <profile>`) before deploying.
- A failed `magpie` command in the replay now aborts it. This is a behaviour
  change: a deploy that previously exited 0 on a silently ignored error now
  fails, which is the point.

### The `coding` profile was stale; `coding-v2` is the replacement

The live host agent configurations already pointed at the corrected model
ids (`group/router-coding`, `agnes/agnes-2.5-flash`) — only the *snapshot*
in `profiles.json` was stale. A fresh profile was saved from live agent
state as `coding-v2`, leaving `coding` untouched for rollback:

```
$ magpie profiles
  coding    claude group/router-coding · ... · pi magpie/group/router-coding
✓ coding-v2 claude group/router-coding · ... · pi magpie/group/router-coding
```

Exporting from it validates every model against the live catalog:

```
$ PROFILE=coding-v2 ./agents-export.sh
==> live catalog: 63 models
wrote agents-setup.sh: 13 settings (all models validated), 5 sub-profile assignments
```

Note the catalog count moved from 64 to 63 — the live gateway's model set
drifts, which is exactly why validation happens at export time rather than
against a checked-in list.

## Open gap

### The host's Tailscale netmap does not contain the remote node

This is the root cause of the unreachable gateway. The two machines do not
have a symmetric view of each other.

| | Host (`lenovo-ideapad`) | Remote (`<env>-target-vm`) |
|---|---|---|
| `tailscale status` peer count | **6** | **7** |
| Knows the other machine | **No** | Yes |
| Netmap contains the other's IP | No (`100.64.0.10` absent) | Yes (`100.64.0.20` present) |
| `tailscale ping` the other | `no matching peer` | `timed out` |
| Route to the other's tailnet IP | falls back to LAN: `via 192.168.0.1 dev wlo1` | correct: `dev tailscale0 table 52` |
| `netcheck` | **`UDP: false`, `Nearest DERP: unknown`** | `UDP: true`, `Nearest DERP: Ashburn` |

The host's netmap contains **6** peers and the remote is not one of them:

```
host netmap peer count: 6
    t3-code-<user>
    huaweilaptop-bohk-wax9x
    oppo-a38
    tailscale-traefik-oracle
    tailscale-traefik-proxy
    instance-20260412-0400

grep -c "100.64.0.10" host-netmap.json  ->  0
grep -o "dan[a-z-]*" host-netmap.json      ->  (nothing)
```

Both nodes are logged in as the same tailnet owner
(`<user>@gmail.com`, `UserID 1328789867018658`, tailnet
`<tailnet>.ts.net`), and the remote's key is not expired
(`KeyExpiry 2027-05-08`). The remote's `tailscale status` lists the host as
`online=True active=True`. So the remote's view of the tailnet is healthy and
complete — it is the **host's** netmap that is missing the remote node.

Because the host has no route for the remote's tailnet IP, the kernel falls
back to the LAN gateway:

```
ip route get 100.64.0.10
100.64.0.10 via 192.168.0.1 dev wlo1 src 192.168.0.11
```

That is why every TCP port to the gateway times out from the remote: the
remote's packets are addressed to the right tailnet IP, but the host never
receives them on `tailscale0`, because the host does not know the node exists.

The host's control plane is otherwise alive — `BackendState: Running`,
`netcheck` runs every ~5 minutes, DERP `derp-22 (waw)` connects — but
`netcheck` reports **`UDP: false`** and **no reachable DERP**. The host is
also running Cloudflare WARP (`CloudflareWARP` interface, `172.16.0.2`),
whose exclude list covers `100.64.0.0/10` (both tailnet ranges). WARP is a
plausible contributor to the host's UDP/DERP failure, but it is **not**
sufficient to explain the missing netmap entry: WARP does not remove a peer
from the control-plane netmap.

**Two distinct faults, and the netmap one is primary:**

1. **Primary — the host's netmap lacks the remote node.** Until the host
   learns about the node, no tailnet traffic can flow in either direction,
   regardless of the network path. Most likely the remote node was
   re-authenticated or its node key was rotated while the host's cached
   netmap was not refreshed, or the remote registered under a different
   identity. Fixing this needs the host's `tailscaled` to pull a fresh
   netmap (restart it, or re-authenticate the remote).
2. **Secondary — the host's own UDP/DERP path is degraded** (`UDP: false`,
   no DERP). WARP is the prime suspect. Even with the netmap fixed, a host
   that cannot reach any DERP cannot relay for the remote.

### Consequence: the remote cannot resolve a renamed model either

The remote's cached hub model list still contains the old id and not the new
one:

```
has group/router-coding:        False
has group/group-coding-router:  True
```

So replaying a corrected `agents-setup.sh` on the remote fails:

```
magpie: hub's model list has no group/router-coding:
  magpie provider refresh hub fetches the list again
  (or add the model to it in its editor)
```

The corrected model is *correct* — it is the one the gateway serves — but the
remote cannot see it until its provider list refreshes, which requires
reachability the broken tailnet currently denies. **Fixing the profile does
not fix the remote until the tailnet is fixed.**

### Consequence: the host and remote run different magpie versions

| Host | Remote |
|---|---|
| `magpie 0.1.3371` | `magpie 0.1.3430` |

The remote is *newer*, and the newer build rejects a field the older one
accepts:

```
# host 0.1.3371
$ magpie hermes profile:qa-tester gemini-3.1-flash-lite
✓ Hermes Agent qa-tester gemini-3.1-flash-lite (unchanged)

# remote 0.1.3430
$ magpie hermes profile:qa-tester gemini-3.1-flash-lite
magpie: Hermes Agent has no field "profile:qa-tester" (fields: model, effort)
```

The exported profile carries six `magpie hermes profile:<name> ...` lines
that the host accepts and the remote rejects. These are agent sub-profiles,
not model slots, so the exporter's model-catalog check does not apply to
them.

**Handled.** `agents-export.sh` now separates sub-profile assignments
(`<agent>.profile:<name>`) from model slots. They are catalog-validated when
provider-qualified; bare model names (as in the `gemini-3.1-flash-lite`
examples above) are passed through for the agent's own local resolution. The
generated setup script applies them best-effort: a `has no field` response is
a version difference, reported as `SKIP` and counted, while any other failure
is an `ERROR` and aborts the replay. Verified live on `target-vm`: the five sub-profile assignments
reported `SKIP`, and the five genuine model failures still reported `ERROR`
with `replay_exit=1`.

## Verification

Live on `target-vm` (Debian 13, x86_64), 2026-11-10:

- `./agents-export.sh` against the current stale profile → exit 1, 6 problems
  reported, each with a correct suggestion.
- `./agents-export.sh` with `PROFILES` pointing at a corrected profile →
  `wrote agents-setup.sh: 18 settings (all models validated)`, exit 0.
- `python3 verify-agent-routing.py /tmp/agents-setup.sh /tmp/hub-catalog.txt`
  on the target → `1 ok, 1 ok-without-CLI, 1 not-applied, 5 unresolvable`.
- Resolver unit cases (7 model ids, expected resolvability) all pass.
- Replaying a corrected `agents-setup.sh` on the remote now **fails loudly**
  (`replay_exit=1`) instead of exiting 0 — the behaviour change this ADR
  intends. The failures are the stale remote model cache and the hermes
  sub-profile field, both diagnosed above.
- The same replay with the sub-profile handling applied reports the five
  `hermes profile:*` assignments as `SKIP` and still exits 1 on the five
  genuine model failures — the sub-profile version skew no longer masks or
  blocks them.

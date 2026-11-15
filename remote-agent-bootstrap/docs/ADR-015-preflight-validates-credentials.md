# ADR-015: The deploy validates its credentials before it spends money

## Status

Accepted — implemented in `deploy.sh` (`preflight`), `lib/preflight.sh` and
`scripts/test-preflight.sh` (2026-11-15).

Extends ADR-013 (deploy provisions the target) and ADR-014 (config.toml is
the only prerequisite).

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
| Tailscale auth key | **Format only** | No public endpoint accepts an auth key. `api.tailscale.com/api/v2/*` returns 401 `API token invalid` for auth keys and API access tokens alike (probed live: the real stored key and a fake-but-well-shaped key are indistinguishable). Registration — the only real validation — happens on the target, from `tailscaled`, against `controlplane.tailscale.com`. |

So a preflight cannot promise "your Tailscale key will work." It can
promise "your Tailscale key is not obviously broken, and your other two
credentials definitely work."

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
- **The Tailscale auth key's format** (`tskey-auth-` prefix, non-empty).
  Stated as what it is: a format check. The message says so.
- **The gateway URL is reachable** before any component runs —
  `connection refused` from the hub is discovered in one second, not at
  the HUB step.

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

## Consequences

- A dead InstaBox key, wrong gateway URL, or revoked gateway key stops
  the deploy in seconds, before any machine is created or started.
- A dead Tailscale key still costs a machine creation — the preflight
  cannot see it. The failure arrives at the TAILSCALE component with the
  backend's `invalid key` message. The ADR accepts this gap rather than
  pretending a format check is more than it is.
- `--uninstall` and `status.sh` behaviour is unchanged: both work with
  broken credentials, by design.
- The preflight adds two HTTP calls per account plus one to the gateway,
  ~1–2s on a normal fleet.

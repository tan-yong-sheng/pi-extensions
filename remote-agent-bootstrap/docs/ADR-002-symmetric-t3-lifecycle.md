# ADR-002: Symmetric lifecycle for T3 pairings

## Status

Accepted — implemented as `t3-unpair.sh` (2026-11-13).

## Context

`t3-pair.sh` publishes a remote T3 Code server over Tailscale Serve and
mints a pairing token. The operator links it locally. That link is
two-sided, and only one side had a lifecycle:

- The **remote** runs `t3 serve` as a `t3code` systemd user service, plus a
  Tailscale Serve mapping on the tailnet HTTPS port.
- The **local** machine holds a link record and a credential in the T3 Code
  database.

Nothing removed either side. When a VM was destroyed (e.g. via the Instabox
API), the server vanished but the local record stayed. The operator's T3 Code
kept listing an environment that could never answer, and every agent call to
it failed with a connection error.

The old kit (`feat/remote-agent-bootstrap-kit`) had `uninstall-vm.sh`, but it
uninstalled software rather than unlinking. ADR-001 dropped it because
`magpie uninstall --yes` covers the software part; the link part was never
covered by anything.

## Decision

Add `t3-unpair.sh`, symmetric to `t3-pair.sh`. For each target it:

1. Tears down the remote (if still reachable): stops and disables the
   `t3code` user service and removes the Tailscale Serve mapping.
2. Drops the local link: `t3 environment unlink <environment-id>`.

It defaults to every configured host, matching `deploy.sh`, `status.sh` and
`t3-pair.sh`. An explicit host wins.

### Principles

**Symmetry.** Every pairing action has a corresponding unpairing action, and
both are reachable the same way: a script per action, `--all` by default,
`--host` to scope.

**Idempotence.** Unpairing must be safe to run when the peer is already
gone. A remote that no longer answers SSH is skipped, and the local link is
still removed. Running it twice is a no-op the second time.

**No parallel state.** The local T3 Code database already holds the link
state, and it keeps it after the peer is gone. A second ledger file would be
a second source of truth that can only drift.

**Minimality.** One code path per action, no new dependencies, and graceful
degradation over aborting. A missing or broken local `t3` CLI prints the
command to run by hand instead of failing the run.

**Destruction must not depend on unpairing.** The teardown is best-effort and
must never be a precondition for deleting a machine.

## Alternatives Considered

### Keep the ledger approach from the old kit
- Pros: host alias mapped to environment id without parsing the CLI output
- Cons: a second source of truth; the T3 Code database answers the same
  question and stays correct on its own

### Prune on `lastError`
- Pros: `lastError` is present in the same JSON
- Cons: `lastError` records the outcome of the last call and persists on a
  link that has since recovered. Pruning on it would remove healthy links.
  `status` (`reachable` / `unreachable` / `expired`) is the right signal.

### Ask the remote which environment id it is
- Pros: authoritative
- Cons: the remote is usually gone by then, which is the whole case this
  script exists for

## Consequences

- Destroying a remote VM and forgetting its link become one operation
- The remote teardown is best-effort, so a failure on the remote never
  blocks the local unlink
- `t3-unpair.sh --prune-dead` repairs links whose peer is gone and whose
  alias is no longer known

## Verification

- `bash -n` on `t3-unpair.sh`
- Mocked `t3` CLI: explicit host, fleet mode, `--id`, `--prune-dead`,
  `--dry-run`, and a missing `t3` binary
- Not run: live verification against the real `t3` CLI, which needs a
  sandbox grant for `~/.t3`

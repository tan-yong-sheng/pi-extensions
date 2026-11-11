# ADR-008: T3 environment pairing via Tailscale Serve

## Status
Accepted

## Date
2026-11-09

## Context
T3 Code environments need to be paired so that a developer's local machine can
drive a remote/headless environment. Two facts shape the design:

- `t3 serve` binds `0.0.0.0:3773` on the remote, but the pairing URL it prints
  by default is a **LAN/localhost URL** (e.g. `http://172.16.0.2:3773/...`),
  which is unreachable from the developer's machine across networks.
- `t3 pair --tailscale` publishes the server through **Tailscale Serve** as
  `https://<host>.<tailnet>.ts.net`, which is reachable from any tailnet device
  without opening ports or using LAN addresses.

The pairing operation has two halves that live on **different machines**:

1. **Remote preparation + token mint** — must run on the target VM (it owns the
   `t3 serve` process and the Tailscale node).
2. **Link** — must run on the developer's own machine (`t3 environment link`),
   which is not the control machine and is not reachable by the toolkit.

## Decision
Ship `t3-pair.sh` on the control machine. Given `--host <alias>` it:

1. Verifies `t3 serve` is active on the remote (via `systemctl --user`).
2. Publishes T3 over Tailscale Serve by running `t3 pair --tailscale` on the
   remote. This both enables the HTTPS endpoint and mints the pairing token in
   one step. **The `--tailscale` flag is mandatory** — the script rejects any
   resulting URL that is not `https://*.ts.net`, so a LAN URL can never be
   presented as the pairing target.
3. Parses the remote output for `Token:`, `Pairing URL:`, and `Expires:`.
4. Prints the exact `t3 environment link <url> --pairing-code <CODE> --access
   <mode>` command for the operator to run on their own machine, plus
   `t3 environment list` to confirm.

The script does **not** attempt to run the link step itself: the linking machine
is the user's own laptop, which the toolkit cannot assume it can reach.

## Alternatives Considered

### Default `t3 pair` (LAN URL)
- Pros: No Tailscale Serve setup
- Pros: Simpler
- Cons: Pairing URL contains a LAN/localhost address unreachable across
  networks — exactly the failure the user reported
- Rejected: Must use `--tailscale`

### Auto-link from the control machine over SSH
- Pros: Fully hands-off
- Cons: Requires `t3` installed and authenticated on the control machine, and
  assumes the control machine *is* the linking machine. It is not, in general.
- Rejected: The link step belongs to the operator's machine

### Long-lived tokens minted in batch for all machines
- Pros: One run, many machines
- Cons: Tokens expire; a stale table is worse than a fresh per-machine run;
  increases secret sprawl
- Rejected: Per-target, on-demand minting keeps TTLs short

## Consequences
- Pairing URLs are always Tailscale HTTPS (`https://*.ts.net`), reachable from
  tailnet devices that the tailnet's access control policy permits (Serve does
  not bypass ACLs).
- Tailscale Serve persists across restarts. Removing it is a Tailscale Serve
  operation on the target (`tailscale serve status` to inspect, then the
  matching `tailscale serve ... off` form); this script does not print or
  perform that removal.
- The operator must run one command on their own machine per target. For a fleet
  this is a deliberate, visible step rather than hidden automation.
- First use after enabling Serve can take a moment while Tailscale provisions
  the certificate; the remote prints a note to that effect.

## Verification
- Live run on `target-vm`: produced
  `Environment URL: https://<env>-target-vm.<tailnet>.ts.net` and a
  parseable token/expiry, with the guard confirming the `.ts.net` host.
- `tailscale serve status` confirmed the `/` proxy to `http://127.0.0.1:3773`.
- The link step itself was **not** executed from this session (the host `t3`
  binary is blocked by the `nono` sandbox); the operator runs it.

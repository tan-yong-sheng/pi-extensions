# ADR-003: remote-magpie gateway provider instead of local gateway daemon on VMs

## Status
Accepted

## Date
2026-11-09

## Context
Cloud VMs need LLM access. Two options: run a local `magpie daemon install --web` on each VM (each VM becomes its own gateway), or point agents on each VM directly at the central hub gateway (`http://<hub-tailscale-ip>:3425`) via a `remote-magpie` provider.

## Decision
Configure agents on VMs to route through a single `remote-magpie` provider named `hub` pointing at the central machine's gateway. VMs do not serve their own models: every model id resolves through the hub. A local Magpie web daemon is still installed on the VM by default (`MAGPIE_DAEMON=true` whenever `--magpie` is used) because it owns the local library and agent configuration; disable it with `--no-magpie-daemon`.

## Alternatives Considered

### Local gateway daemon on every VM
- Pros: Each VM is self-contained; local `magpie/...` refs work without network to hub
- Cons: Each VM needs `loginctl enable-linger`, persistent user service, port 3425/3430 open; more moving parts to maintain
- Rejected: Operational overhead on 7+ VMs for marginal benefit

### Direct provider (hub-direct)
- Pros: Simple, no local daemon, all LLM calls go through central hub
- Cons: Agents using `magpie/...` refs (gateway-routed) may not resolve without local gateway; VMs need Tailscale reach to hub IP
- Rejected: Acceptable trade-off; most agent config uses `hub/...` prefix which works direct

## Consequences
- VMs reach LLM models through the central hub over Tailscale; the hub address is supplied at deploy time via `MAGPIE_GATEWAY_URL` and is never committed
- If Tailscale is down, LLM access fails on VMs (expected; VMs are clients of the hub)
- `magpie/...` prefixed agent models require the local gateway daemon, which is installed by default; opt out with `--no-magpie-daemon`
- Single provider URL and API key managed centrally

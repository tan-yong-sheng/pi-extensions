# ADR-001: Abandon Ansible in favor of bash ship kit

## Status
Accepted

## Date
2026-11-09

## Context
The project needs to deploy Magpie Library, provider, and agent configuration to 7 cloud Linux VMs plus `laptop-vm`. Ansible was initially considered but would require installing Python and Ansible on every target VM. The VMs are headless Linux without Homebrew. Direct SSH/SCP looping was preferred to avoid extra dependency surface.

## Decision
Use pure bash scripts orchestrated by `deploy.sh`/`main.sh` with `bootstrap-vm.sh` running on each remote VM. No Ansible, and no Python needed for the core bootstrap; the fleet dry-run and `verify-agent-routing.py` do call `python3` on the control machine and the target.

## Alternatives Considered

### Ansible
- Pros: Idempotent modules, rich ecosystem, widely understood
- Cons: Requires Python + Ansible on every VM; adds operational surface to headless boxes; conflicts with the "no extra deps on VMs" constraint
- Rejected: Installation overhead outweighs benefits for a single-purpose deployment

### Full configuration management (Chef, Puppet, Salt)
- Pros: Mature, enterprise-grade
- Cons: Even heavier dependency footprint than Ansible
- Rejected: Far too heavy for this scope

## Consequences
- Deployment/bootstrap needs only `curl`, `ssh`, and standard POSIX tools
  on the targets. The fleet dry-run and the agent-routing verification
  additionally need `python3` on the **control machine** (to fingerprint the
  source library and parse `agents-setup.sh`) and on each target they inspect.
- Deployment logic lives in bash scripts instead of YAML playbooks
- Less idempotency guarantees than Ansible modules; mitigated by per-app preflight checks (skip if already installed)
- Simpler to debug on headless boxes (run scripts directly via SSH)

Status: ready-for-agent
Category: bug

# Require a gateway URL reachable from deployment targets

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Prevent remote agents from being configured to use a loopback gateway on themselves.

**Current behavior:** If no gateway URL is configured, deployment defaults to 127.0.0.1 and writes that URL into each target's provider configuration. Preflight checks from the control machine, so it can pass while the remote target points at its own machine.

**Desired behavior:** Every target receives an explicitly configured gateway URL reachable from that target, or deployment stops before changing the target with a clear diagnostic.

**Key interfaces:** Gateway configuration resolution, preflight validation, and remote provider setup.

**Acceptance criteria:**
- [ ] Missing gateway configuration cannot silently select loopback for remote targets.
- [ ] A configured URL is validated from the perspective of the deployment target, or its reachability requirement is clearly enforced.
- [ ] Failure occurs before provider configuration is replaced.
- [ ] Tests cover missing URL and an explicit reachable URL.

**Out of scope:** Provisioning or changing the gateway service itself.

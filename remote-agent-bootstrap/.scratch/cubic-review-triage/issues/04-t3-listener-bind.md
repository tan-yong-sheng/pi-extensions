Status: ready-for-agent
Category: bug

# Restrict the T3 server listener to the intended network interface

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Avoid exposing the T3 server listener on every network interface by default.

**Current behavior:** The generated service binds the server to 0.0.0.0 on port 3773. A host with a public interface can therefore expose that listener beyond the tailnet. Whether the server independently requires pairing authorization has not been verified.

**Desired behavior:** Bind only to the interface needed for the intended tailnet/LAN access, or add an explicit, verified network restriction that prevents public exposure.

**Key interfaces:** T3 service command and the documented pairing network requirements.

**Acceptance criteria:**
- [ ] The default service does not listen on an unrestricted public interface.
- [ ] Tailnet pairing continues to work on a configured host.
- [ ] A regression check verifies the generated service's bind behavior.
- [ ] Documentation describes the actual reachable network boundary.

**Out of scope:** Changing T3 pairing-code authorization or the Tailscale Serve configuration.

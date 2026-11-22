Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Preserve ports when formatting bare SSH targets for display.

**Current behavior:** Target display strips text through the first colon even for a bare host:port target, so the displayed target can be only the port.

**Desired behavior:** Strip only recognized transport prefixes and preserve the hostname and port in status output.

**Key interfaces:** Transport target display formatting.

**Acceptance criteria:**
- [ ] A bare host:port target displays the host and port.
- [ ] Recognized transport-prefixed names retain existing display behavior.
- [ ] Tests cover IPv4 hostname, SSH alias with port, and IPv6 literal forms supported by the CLI.

**Out of scope:** Changing target parsing or transport resolution.

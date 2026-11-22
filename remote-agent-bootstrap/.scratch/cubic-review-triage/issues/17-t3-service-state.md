Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Fail deployment when the T3 service cannot be installed or kept running.

**Current behavior:** Service startup and lingering operations can suppress errors, and the unit assumes one binary path even when another T3 executable was found. Deployment can report success while pairing is unavailable.

**Desired behavior:** The service uses the resolved executable path, required lingering failures are visible, and deployment reports service setup failure.

**Key interfaces:** T3 install detection, service unit generation, and service lifecycle.

**Acceptance criteria:**
- [ ] The generated unit uses the T3 executable selected during install detection.
- [ ] Required lingering or service start failures produce a failed component result.
- [ ] Tests verify active and failed service setup.

**Out of scope:** Changing the server's network bind address, handled by a separate ticket.

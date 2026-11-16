Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Distinguish a reachable host from a successful service probe in status output.

**Current behavior:** A failed probe can render service cells as dashes while the host remains counted online. Magpie health can report only daemon state while provider or routing is broken, and the T3 detail can label a GUI process as an active daemon.

**Desired behavior:** Status labels match the checks actually performed. Probe failures and limited health checks are visible rather than presented as full service health.

**Key interfaces:** Remote probe result model and status table rendering.

**Acceptance criteria:**
- [ ] Probe failure has an explicit state distinct from a healthy service and an offline host.
- [ ] Magpie status either checks provider/routing health or labels daemon-only status accurately.
- [ ] T3 GUI process state is not labeled as daemon state.
- [ ] Tests cover probe failure and GUI-only T3 state.

**Out of scope:** Adding new remote health APIs.

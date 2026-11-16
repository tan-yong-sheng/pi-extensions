Status: ready-for-agent
Category: bug

# Wait for an InstaBox sandbox to become runtime-ready

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Do not treat the running state as proof that a sandbox is ready for commands.

**Current behavior:** The readiness path can fall back to polling only the machine state. A sandbox in state running but with runtime.ready false passes the wait and can fail on the next reachability or command step.

**Desired behavior:** Readiness waits until the runtime reports ready, while still failing promptly for terminal machine states or timeouts.

**Key interfaces:** InstaBox readiness polling and API machine-state parsing.

**Acceptance criteria:**
- [ ] A running-but-not-ready sandbox is not reported ready.
- [ ] Polling returns success only after runtime readiness is true.
- [ ] Timeout and terminal failure states return actionable nonzero results.
- [ ] Tests cover not-ready, ready, timeout, and terminal states.

**Out of scope:** Changing sandbox creation or billing behavior.

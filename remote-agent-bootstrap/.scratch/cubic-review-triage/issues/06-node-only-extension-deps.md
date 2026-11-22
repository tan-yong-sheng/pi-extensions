Status: ready-for-agent
Category: bug

# Fail safely when extension dependencies cannot be installed

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Do not report a successful deploy when a Node-only host cannot install the command guard dependency.

**Current behavior:** The installer falls back to Node when Bun is absent, but the dependency installer uses Bun APIs. The component can warn and return success while the destructive-command guard binary is missing.

**Desired behavior:** Either support the documented Node-only environment or fail the component and deployment clearly when Bun is required. Missing guard binaries must never be reported as a successful installation.

**Key interfaces:** Extension dependency installation and component exit-status handling.

**Acceptance criteria:**
- [ ] On a Node-only host, the dependency is installed successfully or the component exits nonzero with an actionable message.
- [ ] A successful component result implies the required guard executable is runnable.
- [ ] Tests cover Bun available, Node only, and installer failure.

**Out of scope:** Changing which extensions require the guard.

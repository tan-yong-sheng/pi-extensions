Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Make the existing regression tests detect the behaviors they claim to cover.

**Current behavior:** Cubic identified tests where a fixture already satisfies the assertion, a child shell bypasses the setting under test, or a command failure is not asserted. These tests can pass while the claimed behavior is broken.

**Desired behavior:** Each affected regression test exercises the public behavior in question and fails when that behavior is removed or returns failure unexpectedly.

**Key interfaces:** Existing config, provisioning, discovery, SSH config, and marked-file test fixtures.

**Acceptance criteria:**
- [ ] Each test fixture reaches the intended branch and has meaningful assertions on result and side effects.
- [ ] Tests fail if the behavior under test is removed or its failure status is swallowed.
- [ ] The test suite remains deterministic and offline.

**Out of scope:** Broad test framework changes or coverage targets.

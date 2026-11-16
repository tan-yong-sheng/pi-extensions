Status: ready-for-agent
Category: bug

# Keep uninstall from creating an absent InstaBox target

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** An uninstall request must not provision a missing sandbox.

**Current behavior:** Target readiness/provisioning runs before the uninstall branch. An absent InstaBox target can therefore be created and billed immediately before teardown runs, leaving the new sandbox allocated.

**Desired behavior:** Uninstall uses lookup-only target resolution. If the target is absent, it reports that state and performs any safe local cleanup without issuing a create request.

**Key interfaces:** Deploy action selection and target resolution/provisioning.

**Acceptance criteria:**
- [ ] Uninstall never sends a machine-create request.
- [ ] An absent target does not create a billed sandbox.
- [ ] Existing target uninstall behavior continues to work.
- [ ] A regression test fails if the API create endpoint is invoked during uninstall.

**Out of scope:** Changing normal deploy provisioning behavior.

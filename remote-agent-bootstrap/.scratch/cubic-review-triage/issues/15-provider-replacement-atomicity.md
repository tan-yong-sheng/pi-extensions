Status: ready-for-agent
Category: bug

# Preserve the working gateway provider when replacement setup fails

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Validate a replacement gateway provider before removing the working provider.

**Current behavior:** Provider setup removes the existing hub provider before adding and testing its replacement. A failed add or test can leave the target without a working provider.

**Desired behavior:** Prepare and validate the replacement before switching the active provider. Failed setup leaves the previous working configuration intact and returns failure.

**Key interfaces:** Remote provider setup and Magpie provider add/test/remove operations.

**Acceptance criteria:**
- [ ] Failure to add or test a replacement leaves the previous provider unchanged.
- [ ] Successful replacement activates the new configuration and removes temporary state.
- [ ] The deploy reports replacement failure accurately.
- [ ] Tests cover add failure, test failure, and successful replacement.

**Out of scope:** Changing gateway URL selection or agent routing behavior.

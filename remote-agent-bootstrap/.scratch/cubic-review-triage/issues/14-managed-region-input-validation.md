Status: ready-for-agent
Category: bug

# Reject a missing input before composing a managed config region

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** A missing or unreadable content file must not compose as an empty managed region.

**Current behavior:** The region composer can continue after cat fails and return the status of a later text-processing command. If called with a missing input, it can produce valid config containing an empty managed section; current in-repository callers appear to create the input first, so this is a latent helper defect.

**Desired behavior:** Validate the content input before producing output. Missing or unreadable input returns nonzero and callers leave the original config unchanged.

**Key interfaces:** Managed-region composition and replacement helpers.

**Acceptance criteria:**
- [ ] Missing or unreadable content input returns nonzero.
- [ ] Replacement leaves the original bytes unchanged on input validation failure.
- [ ] Existing valid content continues to compose and parse correctly.
- [ ] Tests cover missing, unreadable, empty, and valid inputs.

**Out of scope:** Changing the managed-region format.

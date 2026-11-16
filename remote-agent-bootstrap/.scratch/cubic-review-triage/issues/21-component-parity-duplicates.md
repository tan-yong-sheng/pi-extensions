Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Reject duplicate component keys in the component registry.

**Current behavior:** The component parity check accepts duplicate keys, while deploy resolves entries by key and can use the first matching definition for both rows.

**Desired behavior:** Duplicate registry keys fail validation with a diagnostic naming the duplicate.

**Key interfaces:** Component registry parsing and parity validation.

**Acceptance criteria:**
- [ ] A registry with duplicate keys fails validation.
- [ ] The diagnostic names the duplicated key.
- [ ] Existing valid registry rows continue to pass.

**Out of scope:** Changing the component registry format.

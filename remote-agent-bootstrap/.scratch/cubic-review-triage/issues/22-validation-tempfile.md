Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Use a private temporary file for validation diagnostics.

**Current behavior:** Validation writes shell syntax errors to a predictable path under /tmp. Another local user could pre-create that path as a symlink and cause validation to truncate a file writable by the current user.

**Desired behavior:** Validation creates a unique private temporary file and removes it on all exits.

**Key interfaces:** Validation script temporary-file lifecycle.

**Acceptance criteria:**
- [ ] Validation does not write to a predictable shared path.
- [ ] Temporary output is removed on success and failure.
- [ ] A pre-created symlink at the old path is not followed.

**Out of scope:** Changes to which files the validator checks.

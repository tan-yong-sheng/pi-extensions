Status: ready-for-agent
Category: bug

# Resolve T3 links by stable environment identity before remote teardown

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Do not assume a local SSH alias identifies the remote T3 environment.

**Current behavior:** Unpair tears down the remote service before locating the local link, and matches candidates using aliases or hostname components. An SSH alias can differ from the remote tailnet name, leaving a local link after the remote environment has been disabled.

**Desired behavior:** Resolve the exact local environment identity before remote teardown and use that identity for unlinking. Ambiguous matches fail before destructive changes.

**Key interfaces:** Pairing metadata and unpair target resolution.

**Acceptance criteria:**
- [ ] A target whose SSH alias differs from its tailnet name still resolves and unlinks the correct environment.
- [ ] An ambiguous match is refused before remote teardown.
- [ ] A failed local unlink is reported as failure and is not printed as complete.
- [ ] Tests cover alias mismatch and ambiguous matches.

**Out of scope:** Removing T3 desktop app catalog entries, which use the app's Forget action.

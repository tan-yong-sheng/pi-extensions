Status: ready-for-agent
Category: bug

# Replace live T3 pairing output in documentation with placeholders

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Remove copied live T3 pairing material and tailnet-specific host details from examples.

**Current behavior:** The guide and README contain a real pairing code, expiry, and a tailnet host in both transcript output and a copyable command. The documented expiry has passed, but the code's revocation behavior was not verified.

**Desired behavior:** Examples use unmistakable placeholders for pairing codes and hostnames, and explain that users should copy fresh output from their own pairing session.

**Key interfaces:** Documentation examples for T3 pairing.

**Acceptance criteria:**
- [ ] No real pairing code or operator tailnet hostname remains in the docs.
- [ ] The example command uses placeholders that cannot be mistaken for valid credentials.
- [ ] A repository validation check catches a pairing-code-shaped value in documentation.

**Out of scope:** Removing entries from the T3 desktop app's encrypted connection catalog.

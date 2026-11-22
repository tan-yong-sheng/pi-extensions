Status: ready-for-agent
Category: bug

# Pass custom ports to scp with scp's port option

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Use the scp-specific port option for host:port targets.

**Current behavior:** SSH target parsing builds one shared option list with lowercase -p and passes it to both ssh and scp. For scp, lowercase -p means preserve attributes, so custom-port transfers do not use the requested port.

**Desired behavior:** SSH and scp receive the correct option spelling for the same parsed target.

**Key interfaces:** SSH target parsing and command construction for ssh/scp transfers.

**Acceptance criteria:**
- [ ] A host with a custom port produces ssh -p PORT and scp -P PORT arguments.
- [ ] File staging and transfer tests verify the actual argument vectors.
- [ ] Targets without custom ports retain current behavior.

**Out of scope:** Changing accepted SSH target syntax.

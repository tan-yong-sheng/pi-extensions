Status: ready-for-agent
Category: bug

# Stop transport operations when target resolution fails

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Do not continue transport operations after account or target resolution fails.

**Current behavior:** Transport wrappers call the resolver without propagating its nonzero result. Failed resolution can leave stale exported transport state or a pre-existing API key available, after which reachability or readiness calls may act on the wrong account.

**Desired behavior:** A failed resolution stops the requested operation before any API or SSH action and clears transient resolution state.

**Key interfaces:** The shared transport resolver and all transport operation wrappers.

**Acceptance criteria:**
- [ ] Every wrapper returns nonzero when target resolution fails.
- [ ] Failed resolution leaves no newly exported key or transport target state.
- [ ] A stale key from another account cannot trigger an API request after resolution fails.
- [ ] Tests cover missing, ambiguous, and unsupported account resolution.

**Out of scope:** Changing target naming or account ownership rules.

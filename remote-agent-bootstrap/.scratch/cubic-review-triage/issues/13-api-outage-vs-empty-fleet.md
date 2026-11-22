Status: ready-for-agent
Category: bug

# Distinguish account API failures from an empty fleet

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Do not convert failed account listing into a successful empty target list.

**Current behavior:** API lookup errors are suppressed during target discovery. An outage can look like an empty fleet, allowing fallback discovery or prompting the operator to create a machine even though the account could not be queried.

**Desired behavior:** Successful empty responses remain distinct from failed account requests. When discovery depends on a failed account, it returns a nonzero result with the account and failure reason rather than continuing as if it were empty.

**Key interfaces:** Account API listing, target discovery, and preflight diagnostics.

**Acceptance criteria:**
- [ ] A successful empty API response is reported as an empty fleet.
- [ ] An API error is reported as an error and does not silently fall back to a partial fleet.
- [ ] Multi-account discovery reports failed accounts even if another account succeeds.
- [ ] Offline tests cover empty, unauthorized, and unreachable responses.

**Out of scope:** Changing the provider's pagination contract.

Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Validate the parsed pairing URL hostname before accepting a tailnet link.

**Current behavior:** The URL check can accept a URL with a path containing a tailnet-looking suffix even when the hostname is external.

**Desired behavior:** Parse the URL and validate its hostname against the allowed tailnet domain before printing or opening the pairing link.

**Key interfaces:** Pairing URL validation and app-link generation.

**Acceptance criteria:**
- [ ] A URL whose hostname is outside the allowed tailnet domain is rejected even if its path contains a tailnet-looking string.
- [ ] Valid HTTPS tailnet hostnames continue to work.
- [ ] Invalid scheme, empty hostname, and malformed URL cases fail safely.
- [ ] Tests cover valid and adversarial URL examples.

**Out of scope:** Changing the T3 pairing response format.

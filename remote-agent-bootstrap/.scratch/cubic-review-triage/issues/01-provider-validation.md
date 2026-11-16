Status: ready-for-agent
Category: bug

# Reject non-InstaBox credentials before InstaBox requests

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Reject accounts configured for another provider before sending their key to InstaBox.

**Current behavior:** Account listing and pinned transport resolution can read a generic account key without validating the account's provider. A reproduced listing request sent a configured non-InstaBox key to the InstaBox API. A declared machine under a different provider can also be emitted as an InstaBox target.

**Desired behavior:** Every path that routes an account through InstaBox validates its provider first. Unsupported providers fail with a diagnostic naming the provider. Their keys are never sent to InstaBox, and their declarations are never emitted as InstaBox targets.

**Key interfaces:** Account provider resolution, account key lookup, transport target resolution, and declared-target discovery.

**Acceptance criteria:**
- [ ] Listing an account configured for another provider makes no InstaBox request and returns a provider-specific error.
- [ ] Resolving an InstaBox target with a pinned non-InstaBox account fails and exports no API key.
- [ ] A machine declared under an unsupported provider is not returned as an InstaBox target.
- [ ] Regression tests assert no outbound request receives the unsupported provider's key.

**Out of scope:** Adding support for another provider or changing the account configuration format.

Status: ready-for-agent
Category: bug

# Preserve pre-existing agent data during teardown

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Teardown must remove only agent data created or explicitly owned by this deployment.

**Current behavior:** Teardown recursively removes the extensions and dotfiles payload trees and removes T3 state/binaries without markers proving the deploy created them. This can delete extensions, mirrored data, or T3 user state that existed before deployment.

**Desired behavior:** Install records ownership at the artifact boundary. Teardown removes only artifacts covered by those records and preserves all pre-existing user data.

**Key interfaces:** Install-side ownership records and teardown cleanup for agent extensions, mirrored dotfiles, and T3 state/runtime.

**Acceptance criteria:**
- [ ] Pre-existing extension and dotfile sentinels survive uninstall.
- [ ] Pre-existing T3 user state and runtime survive uninstall.
- [ ] Deployment-created artifacts are removed when their ownership record exists.
- [ ] Cleanup remains idempotent and reports failed removals.

**Out of scope:** Removing agent-owned data or the sandbox itself.

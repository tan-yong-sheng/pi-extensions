Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Preserve target config that disappeared from the source during archive sync.

**Current behavior:** Deployment extracts an archive into the existing agent tree but does not remove paths that were removed from the source. The sync can therefore leave obsolete extensions or configuration active after redeployment.

**Desired behavior:** The sync matches the documented source state for kit-managed paths while preserving operator-owned files outside the managed boundary.

**Key interfaces:** Agent tree synchronization and ownership boundaries for synced files.

**Acceptance criteria:**
- [ ] Removing a tracked source file removes its stale target copy on the next sync.
- [ ] Unmanaged target files remain untouched.
- [ ] Tests cover addition, update, deletion, and operator-owned files.

**Out of scope:** Replacing the manifest-based dotfile mirror.

Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Preserve OpenSSH Include ordering, base paths, and cycle protection during target discovery.

**Current behavior:** Included files may be expanded after the containing file rather than at the Include directive. Relative patterns can be resolved from the caller's current directory, and recursion depth is not preserved across recursive calls.

**Desired behavior:** Discovery follows OpenSSH's include position and user-config path base, and terminates safely on cyclic includes.

**Key interfaces:** SSH config target discovery and recursive Include expansion.

**Acceptance criteria:**
- [ ] Hosts from an Include appear in directive order relative to hosts in the parent file.
- [ ] Relative Include patterns work when the command is run outside the SSH config directory.
- [ ] Cyclic includes terminate with a bounded result or clear diagnostic.
- [ ] Tests cover ordering, relative paths, nested includes, and cycles.

**Out of scope:** Editing SSH config blocks; that behavior has a separate ticket.

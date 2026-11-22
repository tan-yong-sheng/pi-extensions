Status: ready-for-agent
Category: bug

# Preserve InstaBox API and remote command failures through transport

Source: Cubic review of PR #128; revalidated at branch head 593fe6c.

## Agent Brief

**Category:** bug
**Summary:** Preserve API execution failures instead of returning a successful remote exit code.

**Current behavior:** The API execution helper can return nonzero while the shared exit-code variable remains zero. Higher-level run and extraction functions read that variable and can report success even though the request failed and the command did not run.

**Desired behavior:** API request failure and remote command failure remain distinguishable and both propagate as nonzero through the transport and component layer.

**Key interfaces:** API exec result handling, InstaBox command execution, and archive extraction.

**Acceptance criteria:**
- [ ] An API error response makes the remote operation return nonzero.
- [ ] A successful API response preserves the remote command's actual exit code.
- [ ] Deploy reports component failure when execution did not occur.
- [ ] Tests cover API failure and remote nonzero exit.

**Out of scope:** Changing the external API response format.

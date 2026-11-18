Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Preserve operator SSH config aliases and refuse to edit unmarked blocks.

**Current behavior:** The SSH config editor mishandles indented directives and shared Host stanzas, and can treat an unmarked exact alias as kit-owned. Boundary calculation can also mishandle a final line without a newline.

**Desired behavior:** Managed edits change only the intended alias in a clearly kit-owned block. Operator blocks and sibling aliases remain byte-for-byte intact; ambiguous ownership is refused.

**Key interfaces:** SSH config parsing, managed block replacement/removal, and block boundary calculation.

**Acceptance criteria:**
- [ ] Indented Host directives are parsed.
- [ ] Replacing or removing one alias preserves other aliases in a shared stanza.
- [ ] Unmarked operator blocks are never overwritten or removed.
- [ ] A final unterminated line is handled without leaking directives into global scope.
- [ ] Tests compare full surrounding content before and after edits.

**Out of scope:** SSH target discovery and Include expansion.

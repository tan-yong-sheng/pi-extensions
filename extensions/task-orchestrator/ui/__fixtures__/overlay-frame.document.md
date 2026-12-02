# Document frame baseline

`overlay-frame.document.snap` is the frozen baseline of the list frames the
scroll-document renderer produces: one flat document (`overlay-document.ts`)
scrolled by a single cursor, with section headers carrying the visible range
(1A), one row per message under a `Messages` header (2A) and no cursor stops
on section headers (3A). Every section - Subagents, Shell commands, Peers and
Messages - is a header followed by rows, with one blank row above it.

It replaces two earlier fixtures:

- `overlay-frame.pre-refactor.snap` — the pre-extraction renderer, copied from
  commit d3044a8. Retired: the document renderer is a deliberate redesign, not
  a refactor, so byte-equality with that renderer is no longer the contract.
- `overlay-frame.merged.snap` — the pager-based renderer's baseline. Retired
  with the pager.

The SHA-256 of this fixture is:

```text
b3ce0beba6b4707bdda45510e4283a4976b7b66ac6fb40d4a1f7f426921d6e6f
```

The pin test reads this fixed fixture directly. It is not regenerated from the
current renderer, so a current-renderer regression cannot silently update the
baseline.

## What the document renderer changed in the pinned frames

Every list frame changed:

- The pager is gone. A section header carries the visible range instead
  (`Subagents (30) [1-12 of 30]`), so a long section says how much of it is on
  screen without a separate pager line.
- Section headers are not cursor stops (3A), so the pointer sits on the first
  data row of a section rather than on its header.
- Messages is a section like the others: a header (`Messages (3) · 2 pending`)
  followed by one row per message (2A). Enter on a row opens the pane for that
  message's body.
- One blank row separates every pair of sections, so each section reads as a
  block: header, rows, blank, next header.

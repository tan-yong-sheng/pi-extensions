# Merged frame baseline

`overlay-frame.merged.snap` is the frozen baseline of the list frames the
MERGED renderer produces: the renderer refactor plus the layout fixes this
branch carries.

The pre-refactor fixture (`overlay-frame.pre-refactor.snap`) stays untouched as
the historical record of the pre-extraction renderer. It cannot pin the list
frames on its own any more: the fixes changed one of them on purpose, and the
test says exactly how (see "the pager frame names what it hides instead of a
scroll window" in `overlay-frame.pin.test.ts`).

The SHA-256 of this fixture is:

```text
e2f2db2ec01460c9bc37bc48fa00c3e472ee4a40be6e016a721503c390109740
```

The pin test reads this fixed fixture directly. It is not regenerated from the
current renderer, so a current-renderer regression cannot silently update the
baseline.

## What the fixes changed in the pinned frames

Five of the six list frames are byte-identical to the pre-extraction renderer:
one task, the mixed states, the narrow terminal, the wide terminal and the
empty session.

The sixth — many tasks with a pager — changed in two ways:

- The pager names what is hidden (`22 of 30 shown · 8 hidden`) instead of
  describing a scroll window (`1-21 of 30 · 9 below`). A scroll window says
  nothing about the work that is hidden; the fixes draw the live and failed
  tasks first, so the rows on screen are no longer a contiguous slice and the
  old text would be a lie.
- One more task row is drawn (`#121`), because a funded row is never wasted:
  the rows the allocator reserved for a group are all used.

The frames the golden snapshots pin changed as well — the short-terminal
frames now degrade the frame itself (the bottom border goes first, then the
title) instead of being clipped by the host, and a one-row Details pane shows
the task's state rather than a bare label. Their diffs are in
`../__snapshots__/overlay-frame.pin.test.ts.snap`.

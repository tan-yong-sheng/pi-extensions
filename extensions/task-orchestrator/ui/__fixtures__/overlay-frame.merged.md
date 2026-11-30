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
7a63f67b478be73947dc920def6d3865dd50d0283e74f941d914de6fc1eda94a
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

## The subagent group title rename

The subagent group title was renamed from `Agents` to `Subagents` (the rows
are pi subagent runs; `Shell commands` is the sibling group). `Subagents` is
three columns wider than `Agents`, so every group-title line carries three
fewer pad cells before the border. The pre-refactor fixture keeps the old
label as the historical record, so the pin test normalises the label — and
the three pad cells the longer title leaves before the border — before
comparing a frame against it. The merged fixture carries the new label.

## The shell group title rename

The shell group title was renamed from `Background tasks` to `Shell commands`
(the tasks are `bg_task` shell commands; `Agents` is the sibling group). The
pre-refactor fixture keeps the old label as the historical record, so the pin
test normalises the label — and the two pad cells the shorter title leaves
before the border — before comparing a frame against it. The merged fixture
carries the new label.

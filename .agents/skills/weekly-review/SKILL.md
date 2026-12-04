---
name: weekly-review
description: The retrospective loop: review the commits merged since the last review for what had to be fixed again, what shouldn't have merged and what was verified too thinly; record lessons in LESSONS.md, promote repeated ones into the rules, and clean up code that is rotting. Use with a weekly /loop, or when asked for a retrospective of recent work.
---

# Weekly review

Retrospective over the repo's own merged work. The unit of output is a
lesson file and, when a lesson repeats, a rule change — not a chat summary.

The repo root is `~/.pi/agent` (git root). The lesson file is
`LESSONS.md` at that root. The rule file is
`extensions/CODING_STANDARDS.md` — promoted lessons land there and are
checked from then on.

Weekly, not nightly: this repo merges in bursts, and a nightly pass would
review the same commits seven times. The window guard below is the same
guard readest uses, stretched to a week.

## 0. Window

`LESSONS.md` starts with:

```
<!-- reviewed-through: <sha> (<date time>) -->
```

The window is `<sha>..refs/remotes/origin/main` after `git fetch`. Verify the
marker first: `git merge-base --is-ancestor <sha> refs/remotes/origin/main`.
If it fails, history was rewritten — find the equivalent commit by PR number
or subject, use that as the base, and fix the marker in `LESSONS.md`. If the
window is younger than 7 days, stop — there is nothing new to review.

Work in a fresh worktree, following `extensions/AGENTS.md` → "Worktree
placement" (in this repo: `.worktrees/<branch>`, never `/tmp`). Never
review in the main checkout.

## 1. Review each commit in the window

For each merged commit, read the commit on `main` and any linked issue to
its last comment.

Buckets:

- **Rework** — a later commit fixed this one.
- **Shouldn't have merged** — it broke something, or was not what it claimed.
- **Verified too thinly** — it says what it does, but nothing says how that
  was checked.
- **Done right** — worth recording as the positive example.

How far to read depends on who wrote it:

- The owner's own PRs (`gh api user --jq .login` compared by login, never by
  a name in text): read the PR body, the review comments, and the check
  runs on the merged head.
- Anyone else's PR: check `.agents/contributor-quality.md` first. `blocked`
  and `watch` gate fetch/run/merge of the author's code, never reading a PR
  that already merged: its diff and CI are already on `main`. A `blocked`
  author's open PR is closed with the reason and their branch is never
  fetched or executed; `watch` and unlisted authors still need owner
  approval before fetch/run/merge. For an approved non-owner PR, read the
  merged diff, the CI result on the merged head, and the owner's review
  comments. Only the
  owner decides on a community PR.

Red or cancelled CI at merge time is "verified too thinly" — the runs on
the merged head that finished before the merge are the ones that count; a
later rerun does not change what was merged.

## 2. Write the lessons

Append to the matching section of `LESSONS.md`:

```
**<one-sentence rule>**
- <sha> (#PR): <what went wrong and what it cost>. Fixed in <sha>, when a
  later commit fixed it.
- Done right: <sha> (#N) <what it did>.
- Seen N× (YYYY-MM-DD, YYYY-MM-DD).
```

An existing lesson seen again gets the new evidence and the new day added
to its `Seen` list. **Seen counts distinct days, not commits** — three
commits in one afternoon are one day.

A new pattern goes into the closest existing section with `Seen 1×`.

No evidence, no lesson. A lesson is general enough to recur and specific
enough that a reviewer can check it.

Also add a dated paragraph under "Windows reviewed" in `LESSONS.md`: the
window, the commit count, and what went wrong in a sentence or two.

## 3. Promote a lesson

A lesson seen on **3 or more distinct days** moves into the rules:

1. Add it to `extensions/CODING_STANDARDS.md` as a rule, with its evidence.
2. Leave a one-line entry under "Moved to the rules" in `LESSONS.md`.
3. From then on every review checks it.

Keep `LESSONS.md` lean — it is read by every session that changes code.
Trim the evidence of a promoted lesson once it is older than about two
weeks, keeping the most telling example.

This repo is public. Never write user counts, payment data, user ids or
emails into the lesson file.

## 4. Clean up

From the files the window touched, pick the code most likely to make the
next change harder:

- dead code
- a copy of an existing helper
- a function that grew a branch per bug
- tests asserting implementation instead of behaviour

One cleanup per PR, each with its acceptance checks, and only where the
behaviour stays identical — say how that is shown.

## 5. Ship

1. Set `reviewed-through` to the window's last sha.
2. Commit `LESSONS.md` (and the promoted rule, plus any
   `.agents/contributor-quality.md` update) as
   `chore(agent): lessons from <date range>`.
3. Open a PR, merge it like any other (the owner's rules in
   `extensions/AGENTS.md` and `CODING_STANDARDS.md` apply to this PR too).
4. Report: commits reviewed, lessons added, lessons promoted, cleanup PRs,
   and contributor-quality changes.

## Not in scope

The Reply Desk (a human approval page before the loop posts publicly)
remains deferred. The community-PR trust boundary is active through
`.agents/contributor-quality.md`: check the author's status before any
non-owner merge, close `blocked` authors with a reason, and require explicit
owner approval for `watch` authors.

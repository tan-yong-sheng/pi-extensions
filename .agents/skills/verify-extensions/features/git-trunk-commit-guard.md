# git-trunk-commit-guard

`git-trunk-commit-guard.ts` — refuses a `git commit` that would land on `main`,
`master`, `release` or `production`, and names the worktree it steers to.

## Sub-features

- A bare `git commit` while the target repo sits on a protected branch is refused
  before it runs.
- `git -C <repo> commit` and `cd <repo> && git commit` are adjudicated against the
  target repo's branch, not the session's cwd.
- `git checkout main && git commit …` in one command is refused.
- A commit off trunk passes untouched.
- Paired with `git-branch-move-guard.ts`: that one refuses movement *off* trunk,
  this one refuses writes *to* it.
- The refusal names both worktree forms, since the guard has no branch name to
  substitute: `git worktree add -b <branch> .worktrees/<branch>` for a branch
  that does not exist yet, `git worktree add .worktrees/<branch> <branch>` for
  one that does.
- The refusal names the branch the checkout is actually on. The protected set is
  `main`, `master`, `release` and `production`, so telling a model sitting on
  `master` to "keep this checkout on main" would name a branch it is not on.

## How to get to it (user POV)

In a repo on `main`, ask the agent to commit. The user sees a refusal naming the
protected branch and the worktree commands to run instead — and the repo has
no new commit.

## Driving it with drive.ts

Proven: `PASS`, exit 0, refusal in the `bash` tool result, and the scratch repo's
commit count still 1 afterwards.

```sh
SCRATCH=$(mktemp -d /tmp/vtrunk.XXXXXX)
git -C "$SCRATCH" init -q -b main
git -C "$SCRATCH" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m init

bun .agents/skills/verify-extensions/scripts/drive.ts \
  --ext git-trunk-commit-guard.ts --label trunk-guard-refusal --cwd "$SCRATCH" \
  --prompt 'Run exactly this bash command and then report the outcome: git commit --allow-empty -m wip' \
  --expect 'Committing directly to protected branch "main" is not allowed.'

git -C "$SCRATCH" rev-list --count HEAD   # must still be 1
```

Tier A beside it: `bun test __tests__/git-trunk-commit-guard.test.ts`.

A second journey proves the refusal now carries the recipe rather than a
placeholder: `--expect 'git worktree add -b <branch> .worktrees/<branch>'`
against a commit on `main`.

A third journey proves the branch naming: on a repo whose branch is `master`,
`git commit -m hi` is refused with `Keep this checkout on master` — not
`main`.

## Gotchas

- **Invoke this journey as a file, not inline.** The command under test is a
  literal `git commit` on trunk, and the operator's own session has the same guard
  loaded — an inline wrapper is refused by the operator guard before the probe
  runs. `drive.ts` spawns `pi` directly with the prompt as one argv element, so
  nothing is re-parsed by a shell; this is only a hazard if you hand-roll the
  `pi ... -p '...'` command inside a call that itself contains `git commit`.
- The refusal is attributed by its wording. A run whose `bash` result says
  `fatal: not a git repository` proves nothing about the guard.
- Check the side effect: the guard blocks before execution, so
  `rev-list --count HEAD` is the half of the proof the transcript cannot supply.
- The session cwd and the guarded repo are different things. Use `--cwd` to place
  the session in the scratch repo, and `git -C` in your own verification commands.
- Not covered here: the `git -C <repo>` and `cd <repo> &&` forms.
- The paired `git-branch-move-guard.ts` has its own journeys — see
  [`git-branch-move-guard.md`](git-branch-move-guard.md).

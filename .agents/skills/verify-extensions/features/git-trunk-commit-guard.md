# git-trunk-commit-guard

`git-trunk-commit-guard.ts` — refuses a `git commit` that would land on `main`,
`master`, `release` or `production`, and names the worktree it steers to.

## Sub-features

- A bare `git commit` while the target repo sits on a protected branch is refused
  before it runs.
- `git -C <repo> commit` and `cd <repo> && git commit` are adjudicated against the
  target repo's branch, not the session's cwd.
- `git checkout main && git commit …` in one command is refused.
- A checkout whose output is redirected is still a checkout. The file a
  command redirects to is not a git argument; read as one it made the checkout
  look like a path restore, and the commit onto trunk went unseen. The
  redirection operator and its target are dropped before the command is read.
- The command is read the way the shell reads it. A `#` at the start of a word
  begins a comment, a backslash escapes the character after it, a backslash
  before a newline joins two lines into one command, and a here-document body
  is text rather than commands. Each of those changes what the shell runs,
  and each was a way to see a commit that never happened — or to miss one
  that did.
- A commit off trunk passes untouched.
- Paired with `git-branch-move-guard.ts`: that one refuses movement *off* trunk,
  this one refuses writes *to* it.
- The refusal names both worktree forms, since the guard has no branch name to
  substitute: `mkdir -p '.worktrees' && git worktree add -b '<branch name>'
  .worktrees/'<encoded branch name>'` for a branch that does not exist yet,
  `mkdir -p '.worktrees' && git worktree add
  .worktrees/'<encoded branch name>' '<branch name>'` for one that does. The
  path segment is the branch name encoded — every character outside
  `[a-z0-9_.+-]` percent-encoded, with Windows reserved device names escaped
  and overlong encodings replaced by a SHA-256 name — so a name with a slash
  in it still names one directory. The placeholders are shaped so that copying
  the command fails before it creates anything git would keep: a space is not
  allowed in a ref name, so git rejects `<branch name>` before it creates a
  branch, a worktree, or a directory under the name. The recipe does run
  `mkdir -p '.worktrees'` first, so copying it can leave that parent directory
  behind — it creates no branch, worktree, or per-branch directory.
- The refusal names the branch the checkout is actually on. The protected set is
  `main`, `master`, `release` and `production`, so telling a model sitting on
  `master` to "keep this checkout on main" would name a branch it is not on.
- When the command targets a repository the guard cannot identify (a dynamic
  `GIT_DIR`, an unresolved `cd`), the refusal says so rather than pointing at
  "the repository root": the recipe's paths are relative, and the guard does
  not know which root they belong to. The two worktree forms are still named,
  but the message says the repository has to be resolved first.

## How to get to it (user POV)

In a repo on `main`, ask the agent to commit. The user sees a refusal naming the
protected branch and the worktree commands to run instead — and the repo has
no new commit.

## Driving it with drive.ts

Proven: 5 journeys, each `PASS`, with the refusal in the `bash` tool result,
exit 0, and the scratch repo's commit count still 1 afterwards.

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
placeholder: `--expect "git worktree add -b '<branch name>' .worktrees/'<encoded branch name>'"`
against a commit on `main`. The grepped substring is stable against the
`mkdir -p` prefix the recipe emits, so it still matches.

A third journey proves the branch naming: on a repo whose branch is `master`,
`git commit -m hi` is refused with `Keep this checkout on master` — not
`main`.

A fourth journey proves the checkout behind a redirect is still seen:
`git checkout > out.txt main && git commit -m hi` is refused with `Command
switches to protected branch "main" and then commits.` — the
checkout-then-commit rule, since the command checks out trunk first — and the
commit count stays 1.

A fifth journey proves a commit behind a comment is not a commit:
`echo hi # git commit -m hi` is allowed, because the shell never runs the
commit — the comment hides it.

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
- **Pin the child's model.** The child's default model can be rate-limited
  (`429 ... Free usage limit reached`), and pi then retries with a backoff
  until the journey times out. That run reports a timeout with zero tool
  calls — an infrastructure failure, not a guard failure. `--model
  magpie/nvidia/minimaxai/minimax-m3.1-flash` pins a model with quota, and
  `tool calls (0)` in the digest tells the two apart.

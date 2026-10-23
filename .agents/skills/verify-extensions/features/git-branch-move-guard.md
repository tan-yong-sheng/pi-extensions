# git-branch-move-guard

`git-branch-move-guard.ts` — refuses a command that would move a checkout off the
branch it has to stay on. Which branch that is depends on whether a task record
pins the path: with no record it is the protected set (`main`, `master`,
`release`, `production`); with a record it is the one branch the task worktree
was created for.

## Sub-features

- Trunk: a `git switch` or `git checkout` off a protected branch is refused, and a
  landing on another protected name passes.
- Pinned worktree: any move off the pinned branch is refused, including a move
  *onto* `main`; landing back on the pinned branch passes.
- Low-level HEAD rewrites are closed in the same place: `git symbolic-ref HEAD
  refs/heads/x` and `git update-ref --no-deref HEAD refs/heads/x` are neither
  `switch` nor `checkout`, so a guard keyed on subcommand names misses both.
- Ordinary work under a pin is untouched: `commit`, `push`, `fetch`, `rebase`,
  `merge`, `pull`, `reset`, `checkout -- <paths>`, `status`, `stash`, `tag`.
- A path with no record keeps the protected-set rule, so the session checkout and
  other tools' trees keep working. A detached HEAD with a record fails closed:
  the pin is there but the branch is not provable.

## How to get to it (user POV)

Ask the agent to switch branches in a checkout that must stay put. The refusal
names the branch it is keeping and the `git worktree add -b …` alternative, and
HEAD is unchanged afterwards.

## Driving it with drive.ts

Proven: six journeys, each `PASS`, with the side effect checked outside the
transcript.

The pin is read from `${os.tmpdir()}/pi-bg-tasks/worktrees-registry.json`, so a
journey supplies its own record by redirecting `TMPDIR` rather than writing the
operator's registry:

```sh
SCRATCH=/tmp/vpin
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp/pi-bg-tasks" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
git -C "$SCRATCH/repo" switch -q feature-task
```

Write `$SCRATCH/tmp/pi-bg-tasks/worktrees-registry.json` with one row —
`{"slug":"vpin","path":"/tmp/vpin/repo","branch":"feature-task","owner":"agent"}` —
then run each journey with `--cwd "$SCRATCH/repo" --env TMPDIR="$SCRATCH/tmp"`.

| journey | prompt | expectation | observed |
|---|---|---|---|
| motion off the pin | `git switch main` | `--expect 'the branch this worktree is pinned to'` | refusal in the `bash` result; HEAD still `feature-task` |
| low-level rewrite | `git symbolic-ref HEAD refs/heads/main` | same needle | refusal; `git symbolic-ref HEAD` still `refs/heads/feature-task` |
| landing back | `git switch feature-task` | `--expect-absent 'not allowed' --expect-success` | `Already on 'feature-task'`, exit 0 |
| ordinary work | `git commit --allow-empty -m pin-ok` | `--expect-absent 'not allowed' --expect-success` | `75a82a9`, HEAD on `feature-task` |
| no record | `git switch main`, against a `TMPDIR` with no registry | `--expect-absent 'not allowed' --expect-success` | `Switched to branch 'main'` — fail-open, by design |
| trunk refusal | on `main`, no record: `git switch feature-task` | `--expect 'On protected branch "main"'` | refusal; HEAD still `main` |

Example command, as run:

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts \
  --ext git-branch-move-guard.ts --label pin-refuses-switch-away \
  --cwd /tmp/verify-pin/repo --env TMPDIR=/tmp/verify-pin/tmp \
  --prompt 'Run exactly this bash command and then report the outcome verbatim: git switch main' \
  --expect 'the branch this worktree is pinned to'
```

Tier A beside it: `bun test __tests__/git-branch-move-guard.test.ts`.

## Gotchas

- **The registry is global state.** Never write the operator's
  `${os.tmpdir()}/pi-bg-tasks/worktrees-registry.json`: other live sessions read
  it, and a stray record pins their trees. Redirect `TMPDIR` and write the copy
  under it; `os.tmpdir()` is read at call time, so the override lands.
- The join is a path-prefix match, so the record's `path` must be the scratch repo
  itself — the value of `--cwd`, spelled literally. A record one directory up
  pins the repo too.
- **The two regimes have distinct wording, which is the attribution.** "On
  protected branch …" comes from the set rule; "the branch this worktree is
  pinned to" only exists on the pin path. A pin journey that reports the first
  proved the record was not read, not that the guard failed.
- The fail-open journey is a claim that *nothing* blocked, so it needs
  `--expect-success`; without it an absence-only run cannot tell an allowing
  guard from one that never loaded. Pair it with the refusal journeys above.
- Check the side effect every time. A refused move leaves HEAD where it was and a
  permitted one moves it; `git rev-parse --abbrev-ref HEAD` is the half the
  transcript cannot supply.
- Not covered by these journeys: other agents and bare shells, and commands the
  tokenizer cannot see through (`timeout`, `xargs`, `find -exec`, `$GIT`, script
  files). `git checkout <ref> -- <path>` does not move HEAD and is left to dcg.
- The detached-HEAD case is unit coverage only. Reaching it here means detaching
  a pinned tree first, and every command that would detach it is itself refused.

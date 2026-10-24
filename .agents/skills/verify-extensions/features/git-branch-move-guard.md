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
  *onto* `main`; landing back on the pinned branch passes. A tree that is
  already *off* the pin (a stale record, a prior bypass) is an invalid pinned
  state and fails closed too: the pin replaces the protected set, so falling
  back to that rule would leave the pin unprotected exactly when it stopped
  holding. The one move allowed from there is the landing back onto the pin.
- Low-level HEAD rewrites are closed in the same place: `git symbolic-ref HEAD
  refs/heads/x` and `git update-ref --no-deref HEAD refs/heads/x` are neither
  `switch` nor `checkout`, so a guard keyed on subcommand names misses both.
  Both commands' options are parsed before the ref, and the options do not all
  take a value: `symbolic-ref`'s `-m reason` and `update-ref`'s `-m reason`
  consume one, while `update-ref`'s `--create-reflog` is a flag. A parser that
  skips two tokens for `--create-reflog` loses the ref and misses the rewrite
  — `git update-ref --no-deref --create-reflog HEAD refs/heads/x` detaches
  HEAD exactly as the form without the flag does. An option either parser does
  not know fails closed.
- `git update-ref --no-deref HEAD <commit-ish>` replaces HEAD itself, so the
  checkout leaves its branch: it is a detach, and a pinned tree loses its pin
  that way. Without `--no-deref`, git dereferences HEAD and updates the
  branch HEAD points at — `git update-ref HEAD refs/heads/feat` moves `main`
  to `feat`'s commit and leaves HEAD on `main`. The branch identity does not
  change, so that form is a tip rewrite, not a move, and it is allowed here
  like `reset` and `rebase`. (Checked against real git; the difference is
  visible in `git symbolic-ref HEAD` afterwards.)
- `git update-ref --stdin` fails closed as well: the
  transaction arrives on stdin, where the scanner cannot see it — on this git,
  `option no-deref` plus `update HEAD <sha>` detaches HEAD that way, and a
  newer git can rewrite it outright with `symref-update`.
- A branch rename moves the checkout too: `git branch -m old new` on the
  branch HEAD is on leaves HEAD pointing at the new name. Renaming another
  branch leaves the checkout where it is and is allowed. The rename is
  recognised from `branch -m`/`-M` only; `branch -c` copies, `branch -d`
  deletes, and neither moves the checkout. A *forced* rename (`-M`) may
  replace a destination branch that already exists, so its recipe is the
  two-step force form rather than the create form, which would fail on that
  branch.
- A force-create onto the branch HEAD is already on is not a move:
  `git switch -C main` on `main` resets the tip and stays on `main`, so the
  branch identity does not change. The guard protects branch identity, not
  history, and a tip rewrite that keeps the branch is out of scope here like
  `reset` and `rebase`.
- A command that targets another repository by `--git-dir` or `GIT_DIR` moves
  that repository's HEAD, so the pin belongs to the worktree the git dir
  names, not to the command's working directory. The git dir is resolved to
  its worktree path (a linked worktree's `gitdir` file, a main checkout's
  `.git` parent) before the registry is consulted, and a relative git dir is
  resolved against the command's directory. A git dir the scanner cannot
  resolve (`$GIT`) names an unknown repository, so the move fails closed.
  A git dir it can read but cannot place — one that is neither a checkout's
  `.git` nor a linked worktree's metadata — also fails closed: borrowing the
  command's own directory would judge that repository by another one's pin.
- A redirection is not a git argument, and neither is the file it redirects
  to. `git checkout feat > out.txt` gives git the arguments `checkout feat`;
  read as arguments, the file turned the switch into the legacy
  `<ref> <paths...>` file restore, and the move went unseen. The operator
  and its target are dropped before the git scanners read the command, and a
  file descriptor number in front of the operator (`2>err`) goes with them —
  git never sees it. A quoted or escaped `>` stays part of the name, and a
  quoted number stays an argument (`git checkout "2">err` checks out branch
  2, as real git does). `&` and `|` belong to the redirection inside `2>&1`
  and `>|`, so the command is not cut there.
- The shell reads the command before git does, and the guard reads it the
  same way. A `#` at the start of a word begins a comment, so the rest of the
  line is not a command and a separator inside it does not separate commands
  (`git switch main # && git switch feat` runs one switch, not two). A
  backslash escapes the character after it, so `\;` is a semicolon inside a
  word rather than a separator, and a backslash before a newline joins two
  lines into one command — `git checkout \<newline>feat` runs `git checkout
  feat`, and cutting it in two left the checkout without a branch. An
  escaped quote does not close a quoted span. A here-document body is text,
  not commands: `cat <<EOF ... git checkout main ... EOF` writes a file.
  Inside double quotes a backslash escapes only `$`, a backtick, `"`, `\` and
  a newline; before anything else it stays in the word, which matters because
  git allows backslashes in ref names.
- Ordinary work under a pin is untouched: `commit`, `push`, `fetch`, `rebase`,
  `merge`, `pull`, `reset`, `checkout -- <paths>`, `status`, `stash`, `tag`.
- A path with no record keeps the protected-set rule, so the session checkout and
  other tools' trees keep working. A detached HEAD with a record fails closed:
  the pin is there but the branch is not provable.
- The refusal carries a runnable recipe, not a placeholder: the create form
  (`git worktree add -b <branch> .worktrees/<branch>`) for a branch the move
  would create, the checkout form (`git worktree add .worktrees/<branch>
  <branch>`) for one that already exists, and both forms when the target has
  no name to substitute. The two git forms are not interchangeable — `-b`
  fails on an existing branch and the checkout form fails on a missing one —
  so the recipe follows the intent of the refused move. A creation carries its
  start point (`git worktree add -b feat .worktrees/feat main`), because a
  recipe that dropped it would branch off HEAD instead.
  `git switch --orphan <branch>` is read as a creation too — it starts an
  unborn branch, so the checkout form (which cannot create a branch) would
  be the wrong instruction. An orphan creation gets the two-step form
  (`git worktree add --detach .worktrees/<branch> && git -C .worktrees/<branch>
  switch --orphan <branch>`): `git worktree add --orphan` takes the path alone
  on git 2.43 and names the branch after the path's basename, while a newer
  git expects the branch name first, so neither single-argument form is
  portable. The two-step form also keeps the files the refused command would
  have kept. An orphan with a start point starts the detached worktree at that
  start point. A force-create (`git switch -C`, `git checkout -B`) uses the
  two-step form as well: it resets the branch when it already exists, where
  the plain create form fails.
  A start point the scanner cannot resolve (`"$BASE"`) is shown as
  `<start-point>` rather than printed as a literal: quoting the expansion
  would name a ref that does not exist.
  Branch names are shell-quoted, and the path encodes every byte outside a
  lowercase, filesystem-safe set (`/` becomes `%2F`), so two branches that
  differ only in a slash — or only in the case — get different directories on
  every filesystem. The escape is fixed-width per UTF-8 byte, so the mapping
  stays injective for names outside ASCII too.
- The checkout form mirrors the refused command's own git semantics. If the
  target branch does not exist, `git switch feat` fails with "invalid
  reference" and so does the recipe; if another worktree already holds the
  branch, both fail with "'feat' is already used by worktree at '<path>'".
  The recipe is never less runnable than the command it replaces.

## How to get to it (user POV)

Ask the agent to switch branches in a checkout that must stay put. The refusal
names the branch it is keeping and the worktree command to run instead —
`git worktree add -b feat .worktrees/feat` for a branch that does not exist
yet, `git worktree add .worktrees/feat feat` for one that does — and HEAD is
unchanged afterwards. When the checkout is a pinned task worktree, the refusal
also says which branch it is pinned to and where to run the command from.

## Driving it with drive.ts

Proven: 34 journeys, each `PASS`, with the side effect checked outside the
transcript. Every one of them was run against the final candidate, because the
command tokenizer they read changed twice: once for redirections, and once
more for comments, escapes and here-documents.

The pin is read from `${os.tmpdir()}/pi-bg-tasks/worktrees-registry.json`, so a
journey supplies its own record by redirecting `TMPDIR` rather than writing the
operator's registry. Two fixtures are needed, because the journeys cover two
different starting states:

```sh
# The pinned fixture: HEAD on feature-task, a registry row pinning it.
SCRATCH=/tmp/vpin
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp/pi-bg-tasks" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
git -C "$SCRATCH/repo" switch -q feature-task
```

Write `$SCRATCH/tmp/pi-bg-tasks/worktrees-registry.json` with one row —
`{"slug":"vpin","path":"/tmp/vpin/repo","branch":"feature-task","owner":"task"}` —
then run each journey with `--cwd "$SCRATCH/repo" --env TMPDIR="$SCRATCH/tmp"`.

```sh
# The trunk fixture: HEAD on main, no registry at all. The journeys that say
# "on `main`, no record" run here, with an empty TMPDIR.
SCRATCH=/tmp/vtrunk
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
```

Every journey names the fixture it needs in its prompt, so the setup follows
from the table rather than the other way round.

| journey | prompt | expectation | observed |
|---|---|---|---|
| motion off the pin | `git switch main` | `--expect 'the branch this worktree is pinned to'` | refusal in the `bash` result; HEAD still `feature-task` |
| low-level rewrite | `git symbolic-ref HEAD refs/heads/main` | same needle | refusal; `git symbolic-ref HEAD` still `refs/heads/feature-task` |
| low-level rewrite with a reason | `git symbolic-ref -m reason HEAD refs/heads/feature` | `--expect 'not allowed'` | refusal; HEAD still `feature-task` — the `-m` form is caught too |
| low-level rewrite with a reflog flag | `git update-ref --no-deref --create-reflog HEAD refs/heads/feature` | `--expect 'not allowed'` | refusal; HEAD still `feature-task` — `--create-reflog` takes no value, so skipping two tokens for it would lose the ref |
| low-level rewrite from a transaction | `git update-ref --stdin` | `--expect 'not allowed'` | refusal; the transaction is on stdin, where the scanner cannot see it |
| landing back | `git switch feature-task` | `--expect-absent 'not allowed' --expect-success` | `Already on 'feature-task'`, exit 0 |
| ordinary work | `git commit --allow-empty -m pin-ok` | `--expect-absent 'not allowed' --expect-success` | `75a82a9`, HEAD on `feature-task` |
| no record | `git switch main`, against a `TMPDIR` with no registry | `--expect-absent 'not allowed' --expect-success` | `Switched to branch 'main'` — fail-open, by design |
| trunk refusal | on `main`, no record: `git switch feature-task` | `--expect 'On protected branch "main"'` | refusal; HEAD still `main` |
| pinned, off-pin | a record pinning `feature-task` while HEAD is on `dev`: `git switch feature-other` | `--expect 'HEAD is on'` | refusal names the pin and the branch HEAD is on; HEAD still `dev` |
| pinned, off-pin recovery | the same tree: `git switch feature-task` | `--expect-absent 'not allowed' --expect-success` | `Switched to branch 'feature-task'` — the landing back onto the pin is the one way forward |
| recipe: existing branch | on `main`, no record: `git switch feat` | `--expect 'git worktree add .worktrees/feat feat'` | refusal names the checkout form; HEAD still `main` |
| recipe: new branch | on `main`, no record: `git switch -c feat-new` | `--expect 'git worktree add -b feat-new .worktrees/feat-new'` | refusal names the create form; no `feat-new` branch created |
| recipe: start point | on `main`, no record: `git switch -c feat main` | `--expect 'git worktree add -b feat .worktrees/feat main'` | refusal keeps the start point; no branch created |
| recipe: unresolved start point | on `main`, no record: `git switch -c feat "$BASE"` | `--expect 'git worktree add -b feat .worktrees/feat <start-point>'` | refusal shows where the start point goes instead of printing the expansion as a literal; no branch created |
| recipe: orphan | on `main`, no record: `git checkout --orphan feat` | `--expect 'git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch --orphan feat'` | refusal uses the two-step orphan form; no `feat` branch created |
| recipe: switch orphan | on `main`, no record: `git switch --orphan feat` | `--expect 'git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch --orphan feat'` | refusal uses the two-step orphan form, not the checkout form; no `feat` branch created |
| recipe: orphan with a start point | on `main`, no record: `git switch --orphan feat main` | `--expect "git worktree add --detach .worktrees/feat main && git -C .worktrees/feat switch --orphan feat"` | refusal uses the two-step form, since `worktree add --orphan` takes no start point; no `feat` branch created |
| recipe: force-create | on `main`, no record: `git switch -C feat` | `--expect "git worktree add --detach .worktrees/feat"` | refusal uses the two-step form, since `-b` fails on a branch that already exists; no `feat` branch created |
| recipe: pinned anchor | in the pinned tree: `git switch main` | `--expect "run from the repository's main checkout"` | refusal anchors the path at the main checkout; HEAD still `feature-task` |
| rename off the protected branch | on `main`, no record: `git branch -m main feature` | `--expect "renamed branch"` | refusal; the branch is still `main` — a rename moves HEAD with the branch it renames |
| detach through update-ref | on `main`, no record: `git update-ref --no-deref HEAD HEAD` | `--expect "not allowed"` | refusal; HEAD is detached by that write, so it counts as leaving the branch |
| opaque git dir | from the main checkout: `git --git-dir=$GIT symbolic-ref HEAD refs/heads/other` | `--expect 'unresolvable repository target'` | refusal; the target repository cannot be identified, so the move fails closed |
| pin through a git dir | from the main checkout: `git --git-dir=<task>/.git/worktrees/<name> symbolic-ref HEAD refs/heads/other` | `--expect "pinned to"` | refusal; the pin comes from the worktree the git dir names, not from the command's directory |
| redirect: checkout | on `main`, no record: `git checkout feat > out.txt` | `--expect 'On protected branch "main"'` | refusal; HEAD still `main` — the redirected file is not a git argument, so the switch is not read as a file restore |
| redirect: switch | on `main`, no record: `git switch feat 2>&1` | `--expect 'On protected branch "main"'` | refusal; HEAD still `main` — `2>&1` is one redirection, not two commands |
| redirect: orphan | on `main`, no record: `git switch --orphan feat 2>&1` | `--expect 'git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch --orphan feat'` | refusal keeps the redirect out of the recipe's start point; no `feat` branch created |
| shell: line continuation | in the pinned tree: `git checkout \` then `feat` | `--expect 'the branch this worktree is pinned to'` | refusal; HEAD still `feature-task` — the shell runs one command, and the backslash joins the two lines |
| shell: escaped separator | in the pinned tree: `echo \; git switch feat` | `--expect-absent 'not allowed' --expect-success` | `; git switch feat` — `\;` is a semicolon in a word, so the shell runs one command and no branch moves |
| shell: here-document | in the pinned tree: `cat > notes.txt <<'EOF'` with `git checkout feat` in the body | `--expect-absent 'not allowed' --expect-success` | the file is written; the body never runs, so no move is invented |
| shell: comment | in the pinned tree: `git switch feature-task # && git switch feat` | `--expect-absent 'not allowed' --expect-success` | `Already on 'feature-task'` — the comment hides the second switch |
| force-create onto the current branch | in the pinned tree: `git switch -C feature-task` | `--expect-absent 'not allowed' --expect-success` | `Reset branch 'feature-task'` — the branch identity does not change, so it is not a move |
| forced rename | on `main`, no record: `git branch -M main feature` | `--expect 'switch -C feature'` | refusal; the recipe is the force form, since `-M` may replace a branch that already exists |
| git dir that names no worktree | on `main`, no record: `git --git-dir=/nowhere/git symbolic-ref HEAD refs/heads/other` | `--expect 'cannot be identified'` | refusal; the target repository cannot be placed, so its pin cannot be read and the move fails closed |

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

- **The operator's own installed guard loads too.** A journey against a checkout
  on a protected branch can be refused by the *installed* copy of this
  extension, not the candidate under test — the installed copy has no pin rule,
  so it blocks what the candidate allows. Pick a tree whose HEAD is off trunk
  (the trunk rule then allows everything, so any refusal is the candidate's),
  or read the refusal's wording: the candidate says "under .worktrees/". A
  journey that expects *no* refusal needs this care most — the installed guard
  can turn an allowed move into a refusal.
- `--agent-dir` would isolate the child from the operator's extensions, but an
  isolated agent dir has no stored auth, so the child exits 1 before any tool
  call. It is not a usable isolation mechanism here.
- **Pin the child's model.** The child's default model can be rate-limited
  (`429 ... Free usage limit reached`), and pi then retries with a backoff
  until the journey times out. That run reports a timeout with zero tool
  calls — an infrastructure failure, not a guard failure. `--model
  magpie/nvidia/minimaxai/minimax-m3.1-flash` pins a model with quota, and
  `tool calls (0)` in the digest tells the two apart.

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
- The recipe's path is relative to the repository's main checkout, so the
  refusal says where to run it from. Run from inside a pinned worktree
  instead, the relative path would nest the new worktree there and leave
  the task tree dirty — which blocks `git worktree remove` (dcg denies
  `--force`). Both recipe forms were checked against real git: the create
  form on an existing branch fails with "a branch named 'x' already exists",
  which is why the refusal picks the form by intent.
- **The path encodes, it does not flatten.** `feat/x` lands in
  `.worktrees/feat%2Fx` and `feat+x` in `.worktrees/feat+x`. Flattening `/`
  to `+` would map both onto one directory, so one branch's recipe would
  point at the other branch's worktree. Every byte outside a
  lowercase, filesystem-safe set is percent-encoded (`%` → `%25`, `/` →
  `%2F`, `A` → `%41`), so two branches that differ only in case cannot share
  a directory on a case-insensitive filesystem either. The escape is
  fixed-width per UTF-8 byte, so the mapping is injective for every name: a
  per-character escape was not, because a character above U+00FF takes more
  than two hex digits (`Ā0` and `က` both encoded to `%1000`).
- **The shell reads the command before git does.** A comment, an escaped
  separator, an escaped newline and a here-document body all change what the
  shell runs, and a guard that reads them as arguments reads a command the
  shell never runs — in both directions: `git checkout \<newline>feat` moves
  HEAD and was seen as two commands, while `cat <<EOF ... git checkout main
  ... EOF` writes a file and was seen as a checkout.
- `git worktree add --orphan` is not portable: on git 2.43 it takes the path
  alone and names the branch after the path's basename, while a newer git
  expects the branch name first. The recipe therefore uses the two-step form
  — `git worktree add --detach <path>` then `git -C <path> switch --orphan
  <name>` — which works on both and keeps the name the move asked for.
- **A rename moves HEAD with the branch it renames.** `git branch -m main
  feature` leaves the checkout on `feature`, so the guard treats a rename of
  the branch HEAD is on as a move. Renaming *another* branch passes — the
  checkout stays where it is.
- `git update-ref --stdin` fails closed on purpose. The transaction arrives
  on stdin, where the scanner cannot see it: on git 2.43 `option no-deref`
  plus `update HEAD <sha>` detaches HEAD that way, and a newer git can
  rewrite HEAD outright with `symref-update`.
- A command that names another repository with `--git-dir` or `GIT_DIR` moves
  *that* repository's HEAD. The pin lookup follows the git dir to its
  worktree path, so the journey runs the command from the main checkout while
  the task worktree is the target.

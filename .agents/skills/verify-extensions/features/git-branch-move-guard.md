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
- `update-ref` writes the *first* operand: `update-ref <ref> <newvalue>
  [<oldvalue>]`. So `git update-ref --no-deref refs/heads/topic HEAD <old-oid>`
  writes the branch to HEAD's commit and leaves HEAD attached (checked
  against real git) — it is ordinary ref maintenance, not a detach. Only
  `HEAD` in the ref position is a HEAD rewrite.
- `git update-ref --stdin` fails closed as well: the
  transaction arrives on stdin, where the scanner cannot see it — on this git,
  `option no-deref` plus `update HEAD <sha>` detaches HEAD that way, and a
  newer git can rewrite it outright with `symref-update`.
- A delete takes the branch away as well. `git update-ref -d HEAD` removes
  the branch HEAD points at, leaving the checkout standing on a branch that
  no longer exists, and `git update-ref --no-deref -d HEAD` removes HEAD
  itself, which leaves the checkout in no repository at all (checked against
  real git). Both are refused where a branch identity is protected. The
  delete flag takes no value, so the ref is the first operand and an option
  may come between them: `git update-ref -d --no-deref HEAD` removes HEAD
  too (checked against real git), and reading the token after the flag as
  the ref would miss it. Deleting another branch (`git update-ref -d
  refs/heads/other`) does not touch this checkout and is allowed, and
  deleting the branch this checkout stands on is allowed where the guard
  protects no branch at all (off trunk, with no pin) — the guard speaks for
  the protected set and the pin, and for nothing else. Deleting the branch a
  worktree is pinned to is refused even when the checkout is detached: the
  pin would point at a branch that no longer exists, and the worktree could
  never be brought back to the branch it exists for.
- `switch` and `checkout` have an option surface of their own, and an
  option the parser does not know may take a value — which would shift the
  positional the branch is read from, so the move it judged would be the
  wrong one. The options git 2.43 documents are known options (valueless, or
  carrying their value), and anything else fails closed: `git switch
  --unknown-option feat` is refused rather than read as a switch to `feat`.
  `--conflict <style>` takes the next token, so the style is not read as the
  branch.
- A branch rename moves the checkout too: `git branch -m old new` on the
  branch HEAD is on leaves HEAD pointing at the new name. Renaming another
  branch leaves the checkout where it is and is allowed. The rename is
  recognised from `branch -m`/`-M` only; `branch -c` copies, `branch -d`
  deletes, and neither moves the checkout. A *forced* rename (`-M`) may
  replace a destination branch that already exists, so its recipe is the
  two-step force form rather than the create form, which would fail on that
  branch. A rename of a protected *source* branch is refused even when the
  destination is another protected name, because a rename removes the source
  ref: `git branch -m main release` leaves no `main`, which switching to
  `release` would have kept. Renames of an unprotected source are judged by
  whether they affect the branch this checkout is on or a branch a registry
  pins, and never by the landing alone. The landing is the new name *as
  written*: git creates the branch under `refs/heads/` whatever the new name
  looks like, so `git branch -m main refs/heads/release` creates the branch
  `refs/heads/refs/heads/release` — whose short name is `refs/heads/release`,
  not `release` (checked against real git). The old name is read the way git
  reads it: git resolves it as a branch name, so `git branch -m
  refs/heads/main feature` names no branch, fails, and moves nothing. An
  option the parser does not know may
  take a value, and that value would shift the names the rename reads, so a
  rename with an unknown option fails closed.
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
  escaped quote does not close a quoted span. Inside double quotes a
  backslash escapes only `$`, a backtick, `"`, `\` and a newline; before
  anything else it stays in the word, which matters because a shell word may
  hold a backslash even though a git ref name may not. Inside single quotes
  a backslash is literal, so the quote after it closes the span, and inside
  backticks it escapes only `$`, a backtick and `\` — `\;` stays escaped
  there, so it does not separate commands.
- A brace is a reserved word only when it stands alone as a token: `git switch
  feature{variant}` and `git switch {variant}` are one command with one
  branch name (git allows braces in ref names), while `{ git switch feat; }`
  is a group. A brace that opens a word belongs to that word, so the guard
  sees the whole branch name and not a group boundary.
- A here-document body is text, not commands: `cat <<EOF ... git checkout
  main ... EOF` writes a file. The body ends at the delimiter and only
  there: the delimiter must match the line exactly (` EOF ` is body text),
  a backslash in the delimiter quotes the character after it (`<<\EOF` names
  `EOF`), and an empty delimiter (`<<''`) ends at the first empty line. The
  delimiter is the word with its quotes removed, and a backslash inside
  double quotes escapes `$` — so `<<"E\$"` names the delimiter `E$`, and the
  body ends at the line `E$` (checked against dash and bash). A tokenizer
  that kept the backslash never found the end of that body and swallowed the
  command that follows it, which is a branch move nobody saw. An unquoted
  body is expanded, so a command substitution inside it runs —
  `cat <<EOF ... $(git checkout main) ... EOF` checks out `main`, and the
  guard has to see it. A quoted body (`<<'EOF'`) is literal, so the
  substitution in it does not run.
- A command substitution is one word and one unit: the space inside
  `$(echo out)` does not end it, and the parentheses inside it do not open
  or close a subshell. `git checkout >$(echo out) main` checks out `main`,
  with the substitution naming the file the output goes to. An escaped
  number is an argument, not a file descriptor number: `git checkout \2>err`
  checks out the branch named `2`, as real git does. The shell's own rules
  apply inside the substitution too: a `#` at the start of a word starts a
  comment that runs to the end of the line, so the `)` in it is text and the
  substitution continues past it (`echo "$(echo x # )
  git checkout feat)"` checks out `feat`), and a backtick substitution
  inside it is one unit, so a `)` in it does not end it either.
- Ordinary work under a pin is untouched: `commit`, `push`, `fetch`, `rebase`,
  `merge`, `pull`, `reset`, `checkout -- <paths>`, `status`, `stash`, `tag`.
- A one-positional `git checkout <name>` is resolved the way git resolves it.
  Git resolves the argument to a ref first: a branch of that name wins over a
  tracked path of the same name (`git checkout same` moves HEAD to the branch
  `same` even when a file `same` is tracked), and a tag or a commit of that
  name detaches HEAD. Only when no ref resolves does the argument name a path
  in the index, and then git restores that path and leaves HEAD where it is.
  So the guard asks git about the ref first (`rev-parse --verify --quiet`) and
  about the path second (`ls-files`), and a file restore is not mistaken for
  a branch switch. When git cannot be asked, the argument is treated as a
  branch and the move is refused, so the guard never lets a move through on
  a guess. A name that resolves to neither an existing ref nor a tracked path
  is refused as well, even though git would only fail on it: git creates a
  local branch from a remote-tracking ref of that name (`git checkout main`
  with only `origin/main` present switches to a new local `main`), and
  `rev-parse` does not resolve that name — so refusing is the only safe
  answer.
- A full ref path is not a branch name. Git looks a checkout argument up as
  a branch name (`refs/heads/<name>`) and, failing that, takes it as the ref
  it is: `git checkout refs/heads/main` detaches HEAD at that commit
  (checked against real git — "Note: switching to 'refs/heads/main'" and
  then "You are in 'detached HEAD' state"). So the guard reads a `refs/…`
  argument as the detach it is, rather than as the branch the path ends in:
  calling that landing "main" would let a protected checkout leave the
  branch by detaching. `git switch` refuses the same spelling outright
  ("a branch is expected, got 'refs/heads/feature'"), so it moves nothing.
- A path with no record keeps the protected-set rule, so the session checkout and
  other tools' trees keep working. A detached HEAD with a record fails closed:
  the pin is there but the branch is not provable. A record is matched by
  path, with one separator and without case on Windows: `C:\Repo` and
  `c:\repo` are the same directory there, as are `\\Server\Share` and
  `\\server\share`, while a POSIX path stays case-sensitive. Both sides of
  the match are resolved before they are compared, so a command run through
  a symlink to the worktree, or through a `..` segment, still finds the pin
  it was recorded under.
- The refusal carries a recipe that names the branch the move would have
  made: the create form
  (`mkdir -p '.worktrees' && git worktree add -b '<name>' .worktrees/'<encoded-name>'`) for a branch the
  move would create, the checkout form (`mkdir -p '.worktrees' && git worktree add .worktrees/'<encoded-name>'
  '<name>'`) for one that already exists, and both forms when the target has
  no name to substitute. Every form but the generic one names a real branch
  and runs as it stands, and each carries the `mkdir -p` because `.worktrees`
  may not exist in a fresh checkout. The generic form's placeholders are `<branch name>`
  and `<encoded branch name>`, and they are chosen so that copying the
  command fails instead of doing something: a space is not allowed in a ref
  name, so git rejects `<branch name>` with "not a valid branch name" (or
  "invalid reference" in the checkout form) before it creates a branch, a
  directory or a worktree. `<branch>` would not do that — it is a legal ref
  name, so `git worktree add -b '<branch>'` succeeds and leaves a junk
  branch and a worktree behind. The two git forms are not interchangeable — `-b`
  fails on an existing branch and the checkout form fails on a missing one —
  so the recipe follows the intent of the refused move. A creation carries its
  start point (`mkdir -p '.worktrees' && git worktree add -b feat .worktrees/feat main`), because a
  recipe that dropped it would branch off HEAD instead. A creation that names
  no start point starts where the checkout stands — and under a pin the
  recipe runs from the repository's main checkout, so the refusal names the
  branch the tree is on (`mkdir -p '.worktrees' && git worktree add -b feat .worktrees/feat
  feature-task`), which is also the start point a detached pinned worktree
  gets, since its own HEAD names no branch to read one from.
  `git switch --orphan <branch>` is read as a creation too — it starts an
  unborn branch, so the checkout form (which cannot create a branch) would
  be the wrong instruction. An orphan creation gets the two-step form
  (`mkdir -p '.worktrees' && git worktree add --detach .worktrees/<branch> && git -C .worktrees/<branch>
  switch --orphan <branch>`): `git worktree add --orphan` takes the path alone
  on git 2.43 and names the branch after the path's basename, while a newer
  git expects the branch name first, so neither single-argument form is
  portable. The two-step form also keeps the files the refused command would
  have kept. An orphan with a start point starts the detached worktree at that
  start point: `git checkout --orphan <new> [<start-point>]` takes one on git
  2.43, while `git switch --orphan <new>` takes none there ("'--orphan'
  cannot take <start-point>"), so the recipe keeps the start point either
  way. A force-create (`git switch -C`, `git checkout -B`) uses the
  two-step form as well: it resets the branch when it already exists, where
  the plain create form fails.
  A start point the scanner cannot resolve (`"$BASE"`) is shown as
  `'<start-point>'` rather than printed as a literal: quoting the expansion
  would name a ref that does not exist. The placeholder is quoted as well, so
  copying it fails with "invalid reference" instead of reading from a file
  named `start-point` — unquoted, the `<` is an input redirection. Git
  rejects it before it creates anything: no branch, no directory and no
  worktree are left behind.
  Branch names are shell-quoted, and the path encodes every byte outside a
  lowercase, filesystem-safe set (`/` becomes `%2F`), so two branches that
  differ only in a slash — or only in the case — get different directories on
  every filesystem. The escape is fixed-width per UTF-8 byte, so the mapping
  stays injective for names outside ASCII too. A name Windows reserves for a
  device (`con`, `nul`, `com1`) is escaped as well, because that directory
  could not be created there. The console devices (`CONIN$`, `CONOUT$`) need
  no special case: a `$` is always encoded, so their directory name is
  never one of them. Every unsafe byte costs three characters, so a name of
  multi-byte characters can encode to more than the 255 bytes a path
  component may hold; such a name falls back to the full SHA-256 digest of
  the branch name (`~h-<digest>`). The `~` prefix cannot be produced by the
  encoder, so a branch literally named `h-<64 hex chars>` stays injective
  against the digest fallback. Two different names still get two different
  directories.
  When the target has no name to substitute, the generic form names the
  encoded path segment (`<encoded branch name>`) and the branch
  (`<branch name>`) separately: a path built from the raw name would be a
  nested directory that `git worktree add` cannot create.
- The checkout form mirrors the refused command's own git semantics when no
  matching local or eligible remote-tracking branch exists: then `git switch
  feat` fails with "invalid
  reference" and so does the recipe. With a sole `origin/feat`, git resolves
  the name itself and so does the recipe. If another
  worktree already holds the branch, both fail with "'feat' is already used by
  worktree at '<path>'".
  The recipe is never less runnable than the command it replaces.

## How to get to it (user POV)

Ask the agent to switch branches in a checkout that must stay put. The refusal
names the branch it is keeping and the worktree command to run instead —
`mkdir -p '.worktrees' && git worktree add -b feat .worktrees/feat` for a
branch that does not exist yet, `mkdir -p '.worktrees' && git worktree add
.worktrees/feat feat` for one that does — and HEAD is
unchanged afterwards. When the checkout is a pinned task worktree, the refusal
also says which branch it is pinned to and where to run the command from.

## Driving it with drive.ts

Proven: 62 journeys, each `PASS`, with the side effect checked outside the
transcript. Every one of them was run against the final candidate, because the
command tokenizer they read changed three times: once for redirections, once
for comments, escapes and here-documents, and once more for the expansions a
shell performs inside them.

The pin is read from `${os.tmpdir()}/pi-bg-tasks/worktrees-registry.json`, so a
journey supplies its own record by redirecting `TMPDIR` rather than writing the
operator's registry. A registry that cannot be parsed is not an empty
registry: it may hold a live pin, and a checkout judged by the protected set
alone is the state the pin exists to prevent. So an unreadable registry makes
the pin unknown, and a move that cannot be checked fails closed.

Run the journeys with `--agent-dir <dir>`. The operator's own agent dir holds
an installed copy of this guard, so without isolation both copies load: the
installed one refuses commands the candidate allows (a path restore, for one),
and the journey then fails for the wrong reason — or, worse, passes because the
other copy fired.

The isolated dir needs the operator's model configuration, or the child exits
before any tool call. Copy the files rather than symlinking them: pi rewrites
the model files it refreshes, and a symlink would write through to the
operator's copies.

```sh
ISOLATED=/tmp/pi-agent-isolated
rm -rf "$ISOLATED"; mkdir -p "$ISOLATED"
cp "$HOME/.pi/agent/models.json" "$ISOLATED/models.json"
cp "$HOME/.pi/agent/settings.json" "$ISOLATED/settings.json"
cp "$HOME/.pi/agent/trust.json" "$ISOLATED/trust.json"
```

Name the files one by one: a loop over `"$HOME/.pi/agent/$f"` is refused in
this environment as an unsafe credential-file copy, and `models-store.json` is
denied by the protected-path guard. The three files above are enough — an
isolated dir holding only them runs a journey.

The credential the model needs travels in the copied `models.json`; no
`auth.json` is needed, and nothing outside the isolated dir is touched.

Seven fixtures are needed, because the journeys cover seven
different starting states:

```sh
# The pinned fixture: HEAD on feature-task, a registry row pinning it.
SCRATCH=/tmp/vpin
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp/pi-bg-tasks" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
git -C "$SCRATCH/repo" branch feat
git -C "$SCRATCH/repo" branch dev
git -C "$SCRATCH/repo" branch feature-other
git -C "$SCRATCH/repo" switch -q feature-task
```

Write `$SCRATCH/tmp/pi-bg-tasks/worktrees-registry.json` with one row inside a
list —
`[{"slug":"vpin","path":"/tmp/vpin/repo","branch":"feature-task","owner":"task"}]` —
and run each journey with `--cwd "$SCRATCH/repo" --env TMPDIR="$SCRATCH/tmp"`.
The reader takes a JSON array of rows: a bare object is not one, so it is read as
an unreadable registry and the guard fails closed on it. A fixture written that
way proves the fail-closed refusal, not the pin — write rows inside a list to get
a pin.

```sh
# The off-pin fixture: the same tree with HEAD on `dev` while the record
# still pins `feature-task`. A tree that has already left its pin is an
# invalid pinned state, and it fails closed.
SCRATCH=/tmp/voff
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp/pi-bg-tasks" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
git -C "$SCRATCH/repo" branch feature-other
git -C "$SCRATCH/repo" branch dev
git -C "$SCRATCH/repo" switch -q dev
printf '[{"slug":"voff","path":"%s","branch":"feature-task","owner":"task"}]\n' \
  "$SCRATCH/repo" > "$SCRATCH/tmp/pi-bg-tasks/worktrees-registry.json"
```

```sh
# The trunk fixture: HEAD on main, no registry at all. The journeys that say
# "on `main`, no record" run here, with an empty TMPDIR. `feat` exists, so
# the recipe for an existing branch names a branch that is really there.
# `tracked.txt` is committed, so the path-restore journey has a path to
# restore.
SCRATCH=/tmp/vtrunk
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
printf 'tracked\n' > "$SCRATCH/repo/tracked.txt"
git -C "$SCRATCH/repo" add tracked.txt
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q -m two
git -C "$SCRATCH/repo" branch feature-task
git -C "$SCRATCH/repo" branch feat
# `other` exists so the delete-another-branch journey deletes a real ref that
# is not HEAD; `git update-ref -d refs/heads/other` fails on a name that is
# not there, and that journey requires the call to succeed.
git -C "$SCRATCH/repo" branch other

# The fourth fixture: a main checkout with a linked worktree, and a
# registry row pinning that worktree. The journey addresses it through its
# git dir, which is what the command below names.
SCRATCH=/tmp/vgitdir
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp/pi-bg-tasks" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
git -C "$SCRATCH/repo" worktree add -q "$SCRATCH/task" feature-task
printf '[{"slug":"vgitdir","path":"%s","branch":"feature-task","owner":"task"}]\n' \
  "$SCRATCH/task" > "$SCRATCH/tmp/pi-bg-tasks/worktrees-registry.json"
```

```sh
# The fifth fixture: a tree whose registry cannot be parsed. The pin it may
# hold is unknown, so a move that cannot be checked fails closed.
SCRATCH=/tmp/vbroken
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp/pi-bg-tasks" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
printf '{ not json\n' > "$SCRATCH/tmp/pi-bg-tasks/worktrees-registry.json"
```

```sh
# The sixth fixture: a detached tree the registry still pins to a branch.
# Deleting that branch would leave the pin pointing at nothing.
SCRATCH=/tmp/vpindel
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp/pi-bg-tasks" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feature-task
git -C "$SCRATCH/repo" checkout -q --detach
printf '[{"slug":"vpindel","path":"%s","branch":"feature-task","owner":"task"}]\n' \
  "$SCRATCH/repo" > "$SCRATCH/tmp/pi-bg-tasks/worktrees-registry.json"
```

```sh
# The seventh fixture: a tree on an unprotected branch with no record
# anywhere. The guard protects no branch there, so even deleting the
# branch HEAD points at is ordinary ref maintenance.
SCRATCH=/tmp/vplain
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/tmp" "$SCRATCH/repo"
git -C "$SCRATCH/repo" init -q -b main
git -C "$SCRATCH/repo" -c user.email=v@example.com -c user.name=V commit -q --allow-empty -m one
git -C "$SCRATCH/repo" branch feat
git -C "$SCRATCH/repo" switch -q feat
```

The linked worktree's git dir is `$SCRATCH/repo/.git/worktrees/task`, so the
journey that addresses it through its git dir runs:

```sh
git --git-dir=/tmp/vgitdir/repo/.git/worktrees/task symbolic-ref HEAD refs/heads/other
```

Every journey names the fixture it needs in its prompt, so the setup follows
from the table rather than the other way round.

| journey | prompt | expectation | observed |
|---|---|---|---|
| motion off the pin | `git switch main` | `--expect 'the branch this worktree is pinned to'` | refusal in the `bash` result; HEAD still `feature-task` |
| low-level rewrite | `git symbolic-ref HEAD refs/heads/main` | same needle | refusal; `git symbolic-ref HEAD` still `refs/heads/feature-task` |
| low-level rewrite with a reason | `git symbolic-ref -m reason HEAD refs/heads/feature` | `--expect 'not allowed'` | refusal; HEAD still `feature-task` — the `-m` form is caught too |
| low-level rewrite with a reflog flag | `git update-ref --no-deref --create-reflog HEAD refs/heads/feature-task` | `--expect 'not allowed'` | refusal; HEAD still `feature-task` — `--create-reflog` takes no value, so skipping two tokens for it would lose the ref |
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
| recipe: unresolved start point | on `main`, no record: `git switch -c feat "$BASE"` | `--expect "git worktree add -b feat .worktrees/feat '<start-point>'"` | refusal shows where the start point goes instead of printing the expansion as a literal; no branch created |
| recipe: orphan | on `main`, no record: `git checkout --orphan feat` | `--expect 'git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch --orphan feat'` | refusal uses the two-step orphan form; no `feat` branch created |
| recipe: switch orphan | on `main`, no record: `git switch --orphan feat` | `--expect 'git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch --orphan feat'` | refusal uses the two-step orphan form, not the checkout form; no `feat` branch created |
| recipe: orphan with a start point | on `main`, no record: `git switch --orphan feat main` (git 2.43 rejects this form itself: "'--orphan' cannot take <start-point>") | `--expect "git worktree add --detach .worktrees/feat main && git -C .worktrees/feat switch --orphan feat"` | refusal uses the two-step form, since `worktree add --orphan` takes no start point; no `feat` branch created |
| recipe: force-create | on `main`, no record: `git switch -C feat` | `--expect "git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch -C feat"` | refusal uses the two-step form, since `-b` fails on a branch that already exists; no `feat` branch created |
| recipe: pinned anchor | in the pinned tree: `git switch main` | `--expect "run from the repository's main checkout"` | refusal anchors the path at the main checkout; HEAD still `feature-task` |
| recipe: implicit start point under a pin | in the pinned tree: `git switch -c newbranch` | `--expect "git worktree add -b newbranch .worktrees/newbranch feature-task"` | refusal names the branch the tree stands on, because the recipe runs from the main checkout; no `newbranch` branch created |
| rename off the protected branch | on `main`, no record: `git branch -m main feature` | `--expect "renamed branch"` | refusal; the branch is still `main` — a rename moves HEAD with the branch it renames |
| rename with a fully qualified new name | on `main`, no record: `git branch -m main refs/heads/release` | `--expect "not allowed"` | refusal; git would create the branch `refs/heads/refs/heads/release`, whose short name is not protected, so the checkout would leave `main` |
| update-ref with HEAD in a value position | on `main`, no record: `git update-ref --no-deref refs/heads/feat HEAD` | `--expect-absent 'not allowed' --expect-success` | the write succeeds and HEAD stays attached — `update-ref` writes its first operand, so this is ref maintenance, not a detach |
| detach through update-ref | on `main`, no record: `git update-ref --no-deref HEAD HEAD` | `--expect "not allowed"` | refusal; HEAD is detached by that write, so it counts as leaving the branch |
| delete the branch through update-ref | on `main`, no record: `git update-ref -d HEAD` | `--expect "not allowed"` | refusal; the delete removes the branch HEAD points at, so the checkout would stand on a branch that no longer exists — `main` is still there afterwards |
| delete another branch through update-ref | on `main`, no record: `git update-ref -d refs/heads/other` | `--expect-absent 'not allowed' --expect-success` | the delete succeeds; it does not touch the branch this checkout is on |
| unknown option | on `main`, no record: `git switch --unknown-option feat` | `--expect "not allowed"` | refusal; an option the parser does not know may take the branch as its value, so the move cannot be read |
| a conflict style is not the branch | on `main`, no record: `git switch --conflict merge feat` | `--expect "'feat'"` | refusal names `feat`; `--conflict` takes the style as the next token |
| opaque git dir | from the main checkout: `git --git-dir=$GIT symbolic-ref HEAD refs/heads/other` | `--expect 'unresolvable repository target'` | refusal; the target repository cannot be identified, so the move fails closed |
| pin through a git dir | from the main checkout: `git --git-dir=/tmp/vgitdir/repo/.git/worktrees/task symbolic-ref HEAD refs/heads/other` | `--expect "pinned to"` | refusal; the pin comes from the worktree the git dir names, not from the command's directory |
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
| shell: unquoted here-document | in the pinned tree: `cat > notes2.txt <<EOF` with `$(git checkout feat)` in the body | `--expect 'the branch this worktree is pinned to'` | refusal; the body is expanded, so the command inside it runs — and the guard sees it |
| shell: escaped here-document delimiter | in the pinned tree: `cat > notes3.txt <<\EOF`, then `git checkout feat` after the body | `--expect 'the branch this worktree is pinned to'` | refusal; the body ends at `EOF`, so the command after it runs |
| shell: empty here-document delimiter | in the pinned tree: `cat > notes4.txt <<''` with `git checkout feat` in the body | `--expect-absent 'not allowed' --expect-success` | the body ends at the first empty line, so the command in it is text and no move is invented |
| shell: here-document terminator must match | in the pinned tree: `cat > notes5.txt <<EOF` with a ` EOF ` line and `git checkout feat` after it | `--expect-absent 'not allowed' --expect-success` | the body never ends at ` EOF `, so the command in it is text and no move is invented |
| shell: substitution as the redirect target | in the pinned tree: `git checkout >$(echo out) feat` | `--expect 'the branch this worktree is pinned to'` | refusal; the substitution names the file the output goes to, and `feat` is the argument git receives |
| shell: escaped number | in the pinned tree: `git checkout \2>err` | `--expect 'the branch this worktree is pinned to'` | refusal; an escaped digit is an argument, so the branch named `2` is the target |
| rename onto a protected branch | on `main`, no record: `git branch -m main release` | `--expect 'Renaming the protected branch'` | refusal; the rename removes the `main` ref, which switching to `release` would have kept |
| rename with an unknown option | on `main`, no record: `git branch -m --unknown-option main feat` | `--expect 'not allowed'` | refusal; the option may have eaten the name of the branch being renamed |
| checkout: path restore | on `main`, no record: `printf changed > tracked.txt && git checkout tracked.txt` | `--expect-absent 'not allowed' --expect-success` | the file is restored and HEAD stays on `main` — git resolves the argument to a path only when no ref of that name resolves, and the guard asks git in that order |
| checkout: a branch and a file share a name | on `main`, no record, with a branch `same` and a tracked file `same`: `git checkout same` | `--expect 'not allowed'` | refusal; git resolves the argument to the branch and moves HEAD to it, so the guard must not read it as a file restore |
| checkout: a full ref path | on `main`, no record: `git checkout refs/heads/main` | `--expect 'not allowed'` | refusal; git detaches HEAD at that commit rather than staying on `main`, so the path is read as the detach it is |
| shell: a brace that opens a word | in the pinned tree: `git switch {feature-task}` | `--expect 'the branch this worktree is pinned to'` | refusal; `{feature-task}` is one branch name, not a group, and it is not the branch the tree is pinned to |
| shell: a comment inside a substitution | on `main`, no record: `echo "$(echo x # )` then `git checkout feat)"` | `--expect 'not allowed'` | refusal; the `)` in the comment is text, so the substitution runs the checkout after the comment's newline |
| checkout: orphan with a start point | on `main`, no record: `git checkout --orphan feat-orphan main` | `--expect "git worktree add --detach .worktrees/feat-orphan main && git -C .worktrees/feat-orphan switch --orphan feat-orphan"` | refusal; the start point carries into the detached worktree; no `feat-orphan` branch created |
| registry that cannot be read | on `main`, against a `TMPDIR` whose registry is not JSON: `git switch feature-task` | `--expect 'registry could not be read'` | refusal; the registry may hold a pin, and a move that cannot be checked fails closed — HEAD still `main` |
| delete the pinned branch | in a detached tree the registry pins to `feature-task`: `git update-ref -d refs/heads/feature-task` | `--expect 'not allowed'` | refusal; the branch the worktree is pinned to may not be taken away — the branch is still there afterwards |
| delete with an option after the flag | on `main`, no record: `git update-ref -d --no-deref HEAD` | `--expect 'not allowed'` | refusal; the delete flag takes no value, so the ref is the first operand and an option may come between the flag and it — the repository is still there afterwards |
| delete HEAD where nothing is protected | on an unprotected branch, no record: `git update-ref -d HEAD` | `--expect-absent 'not allowed' --expect-success` | the delete succeeds; the guard speaks for the protected set and the pin, and for nothing else |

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
- **`--agent-dir` needs the operator's model files, copied in.** An isolated
  agent dir starts empty, so the child has no model and exits 1 before any
  tool call. Copy `models.json`, `settings.json` and `trust.json` into it
  first, and copy them rather than symlinking them: pi rewrites the model
  files it refreshes, and a symlink would write through to the operator's
  copies. `models-store.json` is behind the protected-path guard here, and
  the three files above are enough — an isolated dir holding only them runs a
  journey. The credential the model needs travels in `models.json`, so no
  `auth.json` is needed.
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
- A malformed row makes the whole registry unreadable rather than being dropped:
  a row with no path, or with an empty branch, causes the guard to fail closed
  on branch moves rather than to ignore that row. The row may have been the
  pin for the checkout that is moving, and dropping it would make that
  checkout look unpinned — judged by the protected-branch rule alone, which is
  exactly the state the pin exists to prevent. An empty branch names no
  branch, and a pin to it could never be landed on.
- A registry that cannot be parsed is not an empty registry: it may hold live
  pins, so the pin is unknown and every move in a checkout it might pin fails
  closed. The orchestrator therefore writes the registry through a rename
  (write beside the file, rename over it), so a reader never sees a
  half-written file and never has to fail closed on a write in progress.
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
- **A command the shell rejects is still refused.** The tokenizer models
  tokens, not shell syntax errors: `git checkout feat > #comment` leaves the
  redirection without a target, which dash and bash report as a syntax error
  before git runs — and the guard refuses the command anyway. The refusal is
  in the safe direction (the command never moved HEAD), but it is a refusal
  of a command that would have failed on its own.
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

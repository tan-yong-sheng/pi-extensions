<!-- reviewed-through: 4c37238 (2026-11-29 00:50 +0800) -->

# Lessons

What recent merged work got wrong here, and the rule that would have caught it.

Each lesson is one rule, then the evidence, then the days it was seen. A lesson
seen on **3 or more distinct days** moves into a rule file
(`extensions/CODING_STANDARDS.md`) and is checked from then on. The days
matter, not the commits: one bad afternoon is not a pattern.

This file is loaded by the weekly review skill and by anything that wants the
history. Keep it lean. Promote first, trim second.

## Windows reviewed

- 2026-11-20 → 2026-11-29: 60 commits, 12 merges. One guard (pr-merge-guard)
  merged in four rounds on a single day; peer addressing was spread across
  three features and each merge forced the previous one to be re-derived.

## Rules that came out of it

**A merge guard is reviewed for its bypass surface before it merges, not
after.**
- 2dde3e3 (#201): the guard shipped at 1,926 lines with no bypass table.
  bff25e0, fa4eba4 and 60554fd (same day) then closed bypass routes, OCR
  bypass findings, and the `--disable-auto=f` path, plus the
  `bg_task`/`user_bash` gaps. Cost: four merge rounds for one feature.
- Seen 1× (2026-11-28).

**A change reaches every sibling of what it touches, and the sibling list is
written down before the change lands.**
- 0691eef (#218) built one shared target resolver, then e89fd7b and 400199c
  (11-28, 11-29) had to make the peer, subagent and pueue-prefixed callers
  agree with it.
- e281dae: the worktrees the new worktree rule needed `node_modules` copied
  in, which the rule did not say.
- Seen 2× (2026-11-28, 2026-11-29).

**A merge records what was run, at the head that was reviewed.**
- All 12 merges in the window carry a one-line body and nothing else, so a
  later reader cannot tell whether the change was tested, and at which commit.
- fa4eba4 and 2dde3e3 are the exception: their bodies say what changed.
- Seen 1× (2026-11-28).

**A second reader with no stake finds what the author cannot.**
- fa4eba4: the open-code-review pass found the OCR bypass route and the
  `f/F` boolean that the author had not looked at.
- Done right: 2dde3e3 named the surfaces it intercepts before merging them.
- Seen 1× (2026-11-28).

**Verification evidence is distilled before it lands in git, not after.**
- `verify-102/evidence/` carried ~24 MB of tracked raw `*-session.out` /
  `*.jsonl` PTY-and-event streams. The loop pass replaced them with
  `evidence/distilled/*.json` projections plus the existing
  `*-extracted.json` summaries (~300 KB total) and gitignored the raw
  streams, which `session.py` + `extract.py` regenerate.
- Rule for the next `verify-*` dir: raw captures are never tracked; only
  distilled digests and extracted summaries are.
- Seen 1× (2026-11-29).

**A digest that drops the cited fact is not a digest.**
- The first `evidence/distilled/*.json` projections kept only event types and
  assistant prose. The greptile review on PR #231 caught that
  `noauth-events.json` no longer carried `stopReason` / `errorMessage`, so the
  documented 404 failure was unprovable from the file the doc cited; the
  `queue_update` steering payloads, the `tool_execution_*` results and the
  session header were gone too.
- Fix: `verify-102/distill.py` keeps every field a citation relies on —
  error fields, tool results, queue payloads, session header, the complete
  event-type set (`message_start` / `message_update` counted, not listed) —
  and rebuilds the digests byte-for-byte from the raw streams.
- Rule: after projecting evidence, re-run every citation against the
  projection and find the quoted string in it. A projection that cannot
  reproduce its own quotes is a regression, not a compression.
- Seen 1× (2026-11-29).

**Never report a fix that is not on the branch.**
- On PR #231 I answered the review thread "Fixed in c5aa2f9, every distilled
  file now keeps stopReason/errorMessage…" before that commit existed — the
  digests on the branch were still missing the fields. The claim was false and
  the reviewer was right to distrust it.
- Rule: a review reply may name a commit only after `git log` shows it on the
  branch; otherwise say the fix is in progress and what it will contain.
- Seen 1× (2026-11-29).

**Concurrent sessions move files mid-task — re-check before assuming
untracked work is stable.**
- During this pass `LESSONS.md` and `.agents/` disappeared from the root
  working tree; a peer session had moved them into
  `.worktrees/feat%2Fweekly-review-lessons/`. Nothing was lost, but a
  `git add -A` or a "missing file" panic would have been wrong.
- Same class: 48 stashes (several marked superseded) and 59 worktrees
  (several dirty with real uncommitted work) — cleanup must not
  `stash drop` or `worktree remove` blindly.
- Seen 1× (2026-11-29).

**`git worktree remove` keeps the branch — the only thing it can lose is
uncommitted work.**
- Pass 2 of the hygiene loop reclaimed ~4 GB by removing 29 stale
  worktrees. The safe-removal check that worked: `git status --porcelain`
  for tracked-dirty AND real untracked (excluding `node_modules/`, `dist/`,
  `.pi/`), plus `git status --porcelain --ignored` for ignored-but-present
  local files — the repo's root `/*` ignore rule hides new top-level files
  from the plain status, so a worktree holding ignored notes would look
  clean and get deleted — then `gh pr list --state all --head <branch>` for
  open-PR branches, last-commit date, and `/proc/*/cwd` for live sessions
  inside the tree.
- Merged-PR branches are always safe (content is in main and the ref
  survives); detached-HEAD worktrees are the risky class — their commits
  may not be reachable from any branch, so they stay until checked.
- Each worktree costs 30–500 MB, almost all of it `node_modules` copies;
  that is where the disk pressure comes from, not tracked files.
- Seen 1× (2026-11-29).

**Merged branches pile up silently — `git branch --merged origin/main`
plus `git branch -d` is the safe sweep.**
- Pass 3 found 233 local branches; 60 were fully merged into
  `origin/main` and checked out nowhere. `git branch -d` (lowercase)
  refuses anything unmerged, so the sweep cannot lose a commit — the
  worst case is a branch whose tip is an ancestor of main, i.e. already
  preserved. 59 deleted, `backup/` prefixes kept by hand.
- The complement is the dangerous half: 168 branches are NOT merged and
  mostly carry unique commits (review snapshots `check-*`, `audit/*`,
  `archive/*`, rescue branches). They need per-branch triage, not a
  bulk delete — `git branch -D` on those is the irreversible path.
- Cross-check before deleting: `git worktree list --porcelain` for
  branches a worktree has checked out (git refuses those anyway, but
  the list explains the survivors), and keep `backup/*` and
  `rescue/*` names regardless of merge state — the name is the intent.
- Seen 1× (2026-11-29).

**A guard helper with zero callers is a seam, not dead code — check the
branches before deleting it.**
- `onBashCommand` in `extensions/lib/bash-tool-call.ts` looked like a
  dead export on main, but `git grep` on `origin/chore/cc-04-maintainability`
  shows it wired into `pr-size-guard.ts` and `push-divergence-guard.ts`.
  Its `check` callback returns `Promise<void>`, so it observes rather
  than blocks — the blocking guards (`git-trunk-commit-guard`,
  `git-branch-move-guard`, `git-repo-gates`) cannot adopt it as-is; they
  would need a blocking-capable dual-surface seam first.
- The real gap it documents: those three guards hook only `tool_call`,
  so a user-typed `! git push` bypasses the divergence and PR-size
  gates. `pr-merge-guard` already covers `user_bash` for exactly this
  reason. Filed as a finding, not fixed — changing what user-typed
  commands get blocked is a behavior change that deserves its own PR.
- Seen 1× (2026-11-29).

**`git branch -d` refuses a branch whose commits are already in main by
a different SHA — use `git cherry` to tell that case apart.**
- Pass 4 hit 15 branches that `git cherry origin/main` reported as fully
  patch-equivalent (`+` count 0) but that `git branch -d` still
  refused: "not yet merged to refs/remotes/origin/<branch>, even though
  it is merged to HEAD". The cause is SHA identity — the branch tip is
  not an ancestor of `origin/main` because main carries the same change
  under a different commit SHA (squash merge, rebased PR, or an
  amended commit).
- The safe test is `git cherry origin/main <branch> | grep -c '^+'`:
  0 means every ordinary commit in the branch is already present in
  main, so the branch carries no unique work even though its SHA is not
  an ancestor. `git merge-base --is-ancestor` is the wrong test for
  this case — it says NOT-ANCESTOR and would wrongly keep the branch.
- `git cherry` skips merge commits, so a 0 count is NOT sufficient
  evidence that a branch is safe to force-delete: a branch can hold a
  unique conflict resolution inside a merge commit while every ordinary
  commit is already in main. Check `git rev-list --merges
  origin/main..<branch>` separately and inspect any merge it reports
  before recommending `git branch -D`. Approval from a human does not
  replace that check — the approval covers the branch you described,
  so describe it accurately.
- Read the refusal text for what it actually says: "not yet merged to
  refs/remotes/origin/<branch>" names the branch's configured upstream,
  which is not necessarily `origin/main`. Check
  `git rev-parse --abbrev-ref <branch>@{upstream}` before concluding the
  branch is unmerged relative to main.
- `git branch -D` is then the only way to remove those, and it is a
  forced ref update, so it needs explicit approval. Do not reach for it
  by default: confirm `cherry` shows 0, that no merge commit hides
  unique work, and that no worktree has the branch checked out, then
  let the human approve the force.
- The complement is the branches that genuinely hold work: 8 of the
  remaining ones had 1–8 unique patches (`+` count above 0) and were
  kept regardless of how old they looked.
- Seen 1× (2026-11-29).

**A carried-forward note is a hypothesis until it is re-measured.**
- The loop's pass-11 note claimed the SDK lockfile made CI typecheck a
  different SDK than the local checkout. Pass 16 re-measured it in a scratch
  directory: CI runs `bun install` and never reads `package-lock.json`, so
  local and CI already run the same SDK 1.7.0. The note was wrong in its
  conclusion and still pointed at a real problem in the opposite direction —
  the dependency is a floating `"*"`, so CI drifts with every SDK publish.
- Re-measure a carried note in `/tmp` before acting on it. It is cheap, and
  a wrong note that is trusted for several passes still produces wrong work.
- Seen 1x (2026-11-29).

## Moved to the rules

- (none yet — the first promotion happens after three distinct days)

## Not doing yet

The Reply Desk (a human approval page before the loop posts publicly) and the
community-PR trust boundary are deferred. Revisit when the first PR from
someone other than the owner arrives; until then the owner is the only
reviewer and there is nothing to approve.

The second trigger fired on 2026-11-29: PR #256 from @app/kody-ai was the
first non-owner PR (a config-init PR from the Kodus review bot, closed
unmerged). That is one closed PR, not a reviewable contribution, so the
trust boundary stays deferred — but the deferred text no longer holds
"until then the owner is the only reviewer". Whoever picks this up next
should decide what a bot-authored config PR deserves: read-only triage
with no merge authority, versus the same path a human gets.

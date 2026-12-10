<!-- reviewed-through: 1a69412 (2026-12-04 06:57 +0800) -->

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
- 2026-11-23 -> 2026-11-30 (one-off, 7 days): 108 merged PRs, 226 commits,
  71 touching extensions/ code. 18 of the 71 took a same-area fix within two
  hours and 36 within three days; 34 had no review. Two merges went in with
  the bot's findings open (#202: review 11:20:16Z, merge 11:20:44Z; #258,
  fixed 51 minutes later in #261) and one with no review at all (#196, four
  defects fixed three days later in #285). Review status did not predict
  rework: 59% reviewed vs 41% unreviewed.
- 2026-11-30 -> 2026-12-04: 33 commits, 22 merged PRs (#292-#317; #294-296 are
  issues, #306 was closed unmerged). The reviewed-through marker still pointed at rewritten-away
  95e6806; packaging (#311-#316) needed same-day follow-ups; several
  policy-sensitive PRs merged without formal review. This pass fixed a
  cross-repo/enterprise repo bug in pr-body-check and tightened peer-pending
  file permissions and consolidated the three private `gh` env overrides into
  `lib/gh-runner.ts`.
- 2026-12-04 → 2026-12-06: 128 commits, 21 merges (#318-#346). 101 files under
  `extensions/` were touched. This pass closed issue #336, whose fix had
  already landed in #343, and added the two rules below from the #347 review
  cycle. The reviewed-through marker still points at `1a69412`, which is
  still an ancestor of `main`; the window is 2 days old, so this is an
  out-of-cycle pass and not the weekly one.
- 2026-12-06 (same day, later pass): the #347/#348 and #349/#350 merges added
  4 merges and 20 commits. The #349 stack lookup took three review rounds,
  and every bot finding was a real fail-open path in the parser, so the rule
  below came out of it. The reviewed-through marker is still `1a69412`, so
  this is still the same window, not a new one.

## Rules that came out of it

**A review marker must resolve on the branch it claims to cover.**
- `LESSONS.md` pointed at `95e6806`, which is not an ancestor of the rewritten
  `main`; `95e6806..main` spans unrelated history. The reachable equivalent is
  `74aea2b` (#291).
- Rule: after `git fetch`, verify the marker with `git merge-base --is-ancestor`.
  If history was rewritten, map by PR number or subject, update the marker, and
  record the rewrite here.
- Seen 1× (2026-12-04).

**An installer is verified by a fresh install, not only by unit tests.**
- #311 made the collection installable; #315 added `install.sh` package-dir
  lookup tests and #316 fixed the doctor path on the same day. The merge order
  let installer bugs reach `main` before coverage existed.
- Rule: package/install changes include a clean-checkout install simulation and
  path/credential fixtures in the same PR.
- Seen 1× (2026-12-04).

**Policy and security-sensitive merges need a second reader even when tests are green.**
- #297, #301 and #303 merged with zero formal reviews. Audit found
  `pr-body-check` ignored the repo/host in `gh pr create` output (fixed here)
  and peer-pending files were not owner-only (hardened to `0600`).
- Rule: changes to hooks, gates, peer messaging, or persisted queues require a
  review comment or an explicit owner risk note before merge.
- Seen 2× (2026-11-30, 2026-12-01).

**Public-repo cleanup is one audit, not a series of follow-up PRs.**
- #310-#316 removed bootstrap/dotfiles/local artifacts and published docs, but
  needed six PRs and still left this pass to find a stale marker and a
  permission gap.
- Rule: before declaring the repo public, run one checklist for machine paths,
  generated files, secrets, ignored artifacts, docs drift, and install behavior.
- Seen 1× (2026-12-04).

**A binary override has exactly one name.**
- `pr-body-check`, `pr-ci-notice`, and `issue-template-gate` each resolved `gh`
  with a private env var (`PI_PR_BODY_GH`, `PI_CI_NOTICE_GH`,
  `PI_ISSUE_GATE_GH`) that `lib/binary-deps.ts` did not know about, so the
  documented `PI_PR_GUARD_GH` override silently did not apply to them.
- Rule: every external binary goes through its `lib/binary-deps.ts` contract
  entry and one shared runner; do not invent per-extension env vars.
- Seen 1× (2026-12-04).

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

**A merged parser is not the union of the two it replaces.**
- On PR #322 the branch-move guard carried two near-identical ~155-line
  segment walks (top level and payload). Merging them into one parameterized
  function cut 3.6 KB, but the copy that survived lacked the value-flag skip
  the other had, so `bash -O extglob -c 'git switch feat'` silently stopped
  reporting the move. The 172-case guard test file caught it on the first
  run; without those cases the guard failed open.
- Rule: before deleting one of a duplicated pair, diff the two bodies line by
  line and list what each does that the other does not; the merged body must
  say why every difference is dropped, and the tests that cover the copy
  being deleted must run, not only the ones covering the copy kept.
- Seen 1x (2026-12-04).

**A shell-semantics claim is settled by running the shell, not by reading the code.**
- The review threads on PR #322 disagreed with the guards about `execfail`
  (a bash `shopt`, not a `set -o` option, so `set -o execfail` is invalid),
  GNU env `-C` (only the last one in one invocation applies; nested
  invocations compose) and heredoc bodies under prefix wrappers. Each was
  settled with a small probe against real bash and env, and two of the three
  contradicted what the code assumed.
- Rule: before changing a guard to match a review claim, run the smallest
  real-shell probe that tells the two behaviours apart, and quote that probe
  in the reply.
- Seen 1x (2026-12-04).

**A fix that is verified by the same numbers it changes is not verified.**
- f15cf5a (#347) fixed the provider-token-counting bug and shipped tests for
  it. Two of those tests could not fail against the pre-fix code: the
  reconcile test called `reconcileTotal(5)` when the count already was 5, so
  it compared 5 against 5; and the burst test asserted only `tps > 100` on a
  50-token burst, where the unbounded span read 500 tok/s and the bounded span
  read 50 tok/s, both of which pass. A third burst test asserted
  `tps >= sum / (WINDOW_MS / 1000)` on an engine with no events, so it
  compared 0 against 0. Fixed in f1edab9 and 75913ab, which reconcile to a
  different number, assert the exact 50 tok/s, and keep the empty-engine
  reading as an explicit `tps === 0`.
- Rule: an assertion about a fixed value must be able to fail against the
  pre-fix code. Reconcile to a different number than the one already held,
  assert the exact expected rate rather than a bound that both readings
  satisfy, and when a test's subject has no state either assert the empty
  reading directly or drop the test instead of leaving it as a passing
  no-op.
- Seen 1x (2026-12-06).

**A metric fix needs the consumer's fallback path, not only the primary path.**
- f15cf5a (#347) corrected the `pi-perf` sliding-window rate, but the widget
  reads `isWindow` before `tps` and appends its `avg` label only when
  `isWindow` is false. `isWindow` returned true whenever the run was
  streaming and had been going for a second, so after the last event aged
  out of the 1s window `tps` fell back to the run average while `isWindow`
  still said the reading was live: the widget showed the average with no
  `avg` label. The reviewers found this in two separate rounds. Fixed in
  f1edab9, which trims the event window before answering `isWindow`.
- Rule: when a metric has a fallback path, list every consumer of the
  primary value and check each one against the fallback. Fixing the primary
  path alone can leave the fallback metric mislabeled in exactly the case the
  fallback exists for.
- Seen 1x (2026-12-06).

**A guard that reads an external answer must treat every malformed shape as
an error, and its test must fail without the guard.**
- The #349 stack lookup answers `fetchStackInfo`. Over three review rounds
  (cubic, Kody, CodeRabbit) each bot found a shape of malformed stacks answer
  that was read as a clean answer rather than an error: a member with no
  number, a detail answer for a different stack, an unknown member state, a
  requested PR that was not open, a second entry for the requested PR, a
  malformed record after the matching one, two stacks both naming the
  requested PR. Every one was a way for the guard to merge a pull request it
  had never validated.
- Rule: a lookup that feeds a guard answers with an error for every shape it
  cannot read, and that error must stop the caller. A valid answer can still
  refuse a merge for a policy reason, such as a pull request above the
  bottom of its stack. Its test must fail when the guard is removed: disable
  the check and confirm the matching test fails, because a test that passes
  both ways proves nothing. A test whose fixture is malformed in the same
  way as the code under test cannot tell the two apart, and does not count.
- Seen 1× (2026-12-06).

**A helper divergence may hide a guard bypass, so investigate it before
calling it a cleanup target.**
- Consolidating shell command-name helpers in #370 exposed this. `base`
  (last path segment, drops a trailing `.exe`) and `baseName` (last path
  segment, keeps `.exe`) looked like the same question answered twice, so
  the first version of the PR deliberately kept them apart. They were not
  the same: the branch-move guard read its command name with `baseName`, so
  `git.exe switch feat` matched no branch move and slipped past a guard that
  `git switch feat` does not. Probed on `main` before #370's fix with
  `findBranchMoves`: the plain spelling returned the move, the `.exe`
  spelling returned `[]`. On Windows, where commands are commonly spelled
  `git.exe`, the guard silently did not apply. #370 then made `baseName`
  delegate to `base`, so the divergence turned out to be a bug to fix
  rather than a distinction to keep.
- Rule: when two helpers answer what looks like the same question, write
  the pair of inputs that makes them differ and check what each caller does
  with the difference, before deciding they are intentional. "Different on
  purpose" needs evidence that the difference is load-bearing at a call
  site, not just that the implementations differ. A helper that decides
  whether a guard applies must have one answer across every call site; the
  guard's own test must assert the spellings agree.
- Seen 1× (2026-12-10).

## Moved to the rules

- A merge records what was run, at the head that was reviewed -> section 9 row 1
  (seen 2026-11-28).
- A change reaches every sibling of what it touches, and the sibling list is
  written down before the change lands -> section 9 row 2 (seen 2026-11-27,
  11-28, 11-29, 11-30).
- A merge guard is reviewed for its bypass surface before it merges, not after
  -> section 9 row 3 (seen 2026-11-28).

## Not doing yet

The Reply Desk (a human approval page before the loop posts publicly) remains
deferred. The community-PR trust boundary is now tracked in
`.agents/contributor-quality.md`: the first non-owner PR (#256 from
@app/kody-ai) was a config-only bot PR closed unmerged, so it is watch-listed,
not blocked. A blocked entry requires repeated low-quality submissions,
malicious content, or verified deception.

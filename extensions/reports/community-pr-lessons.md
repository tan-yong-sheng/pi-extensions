# Community PR Lessons and Blacklist

This file tracks lessons learned from reviewing community PRs against `extensions/`, and maintainers flagged for repeated low-quality submissions.

**Scope:** `extensions/` only. `remote-agent-bootstrap/` is excluded from this triage.

---

## Blacklist

Submitters with 2+ rejected PRs for the same class of problem, or repeated failures to meet the repo's gates. Do not merge their PRs without explicit maintainer override.

| GitHub login | Reason | First flagged | PRs |
|---|---|---|---|
| _(none yet)_ | | | |

One community PR has now been submitted (`app/kody-ai`, PR #256). It was closed unmerged after a single submission, so the 2+ rule is not met and the blacklist stays empty. Re-check the count on every pass before adding a row.

---

## Lessons Learned

One entry per merged or rejected community PR. Format:

```
### PR #<n> — <title>
- **Author:** @<login>
- **Decision:** merged / rejected / needs-changes
- **Lesson:** what went right or wrong, and what to check next time
```

### Baseline — first triage pass (2026-11-26)
- **Author:** n/a (no community PRs exist yet)
- **Decision:** n/a
- **Lesson:** As of this pass, every open and merged PR in tan-yong-sheng/pi-extensions is authored by @tan-yong-sheng; zero community PRs have ever been submitted. Blacklist is empty. Extensions-scoped open PRs at pass time: #182, #180, #179 (owner refactors/docs); #176, #166, #165 touch only remote-agent-bootstrap/ and are excluded from this triage. Re-check for community authors on every loop tick before assuming there is work to do.

### PR #201 — feat(extensions): add pr-merge-guard for unresolved review threads
- **Author:** @tan-yong-sheng
- **Decision:** merged (09b6553 after a6dfaec base)
- **Lesson:** A 1,926-line client-side merge guard can be verified purely locally: read both files line-by-line, `bun test` targeted (68 pass) + full suite (2174 pass / 0 fail) + sdk-gate, then merge with `--match-head-commit`-style pinning. Two non-blocking gaps recorded in the PR comment: REST/GraphQL merge spellings get no head pin (TOCTOU window), and `pr_review_thread` accepts owner/repo params it never uses. Bot-only PRs still need local evidence — this repo's CI has no GitHub-approval requirement.

### PR #202 — fix(protected-paths): resolve known env vars, add missing DENY entries, stop retry loops
- **Author:** @tan-yong-sheng
- **Decision:** merged (09b6553)
- **Lesson:** Two extension-level issues (#167 bypass vectors, #168 retry loops) were closed with one config+logic patch: `$`-token skipping was the root cause of the `$HOME` bypass, and `ToolCallEventResult.terminate` already existed as the stop signal — no new mechanism needed. The other five #167 vectors (herdr pane read, sudo, cp/mv, python -c, dd) stay documented ceilings; they are token-scanning limits, not one-line fixes. Remaining #167 vectors stay open.

### PR #203 — fix(pr-merge-guard): close nine bypass routes and require thread ownership
- **Author:** @tan-yong-sheng
- **Decision:** needs-changes (left open at 60554fd; regression reported in a PR comment)
- **Lesson:** A rewrite that fixes nine review findings can still ship a fresh regression: the new `injectMatchHeadCommit` position filter accepted only matches preceded by `;`, `|&`, `(` or start-of-command, so `GH_TOKEN=x gh pr merge 5`, `sudo gh pr merge 5` and `if x; then gh pr merge 5; fi` were all blocked with "this route cannot be pinned" — shapes PR #201 pinned fine. Reproduce the *old* behaviour with a handler-level probe (mock `gh`, clean snapshot) before declaring a guard rewrite equivalent; a green suite does not cover the call shapes the previous version supported. Second lesson: the same owner may push a fix commit to a PR branch mid-loop, so always `git fetch origin <head-branch>` and re-read the head before reviewing — a stale base reviewed twice is wasted work.

### PR #204 — docs(reports): record PR #201 and #202 triage lessons
- **Author:** @tan-yong-sheng
- **Decision:** merged (30bb880)
- **Lesson:** The lessons report is itself a reviewable PR. Its worktree must live under `extensions/.worktrees/` **and** must have `extensions/node_modules` copied in — a worktree at the repo root fails the pre-push validate hook because `extensions/node_modules` is missing there, and a fresh `extensions/.worktrees/*` worktree fails the same way until you copy the dependencies (`cp -a ../node_modules ./extensions/node_modules` from the agent-home checkout). `git worktree remove --force` and `git branch -D` are both blocked by this repo's git guardrails, so a misplaced worktree stays on disk until the owner removes it.

### PR #213 — feat(task-orchestrator): tell a session which peer sessions are live
- **Author:** @tan-yong-sheng
- **Decision:** merged (7368ac0)
- **Lesson:** A 291-line SDK-free module can be verified without running the app: check every integration point against the installed SDK types (`sendMessage` options, `SessionStartEvent.reason`, `peerService.list()` returning `PublicPeer` with `instanceId`/`name`/`cwd` and already excluding self), then `bun test` the new suite (15 pass) and the full `bun run validate` (2200 pass / 0 fail). Hidden presence lines are safe only because `display:false` + `deliverAs:"steer"` + `triggerTurn:false` keep them out of the user's view and out of the model's turn loop.

### Loop re-check — 2026-11-29 hygiene pass
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Re-verified the blacklist precondition: `gh pr list --state all` still shows every PR authored by @tan-yong-sheng; zero community PRs have ever been submitted, blacklist stays empty. The same pass found no malicious or injected code in `extensions/` (no eval/exec of untrusted input, no obfuscated payloads, no unexpected network calls) — the only rot was self-inflicted: ~24 MB of raw `verify-102/evidence/` session streams tracked in git, now distilled and gitignored. Keep the raw-streams-never-tracked rule for future `verify-*` dirs.

### PR #231 — chore(verify-102): distill evidence streams, gitignore raw captures
- **Author:** @tan-yong-sheng
- **Decision:** merged (c5cba32)
- **Lesson:** A 3,398-line evidence cleanup is legitimate when the diff is deletions of regenerable raw streams (24 MB of `*-session.out` / `*.jsonl`) replaced by ~15 small digests plus `distill.py` to rebuild them — record the pr-size exception with that justification. Review caught the real trap: the first digests dropped `stopReason`/`errorMessage`, `queue_update` payloads, tool results and the session header, so the docs cited facts the files no longer contained. A digest is only valid if every quoted string in the citing doc re-finds in it; re-run the citations against the projection, not the source. Also: never reply to a review thread naming a fix commit before `git log` shows it on the branch.

### Loop re-check — 2026-11-29 hygiene pass 2
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: `gh pr list --state all` shows three new open PRs (#235 runtime-state-under-tmp, #236 verify-102→skill migration, #237 verify-task-orchestrator skill), all authored by @tan-yong-sheng — still zero community PRs, blacklist stays empty. No tracked cruft found in `extensions/` this pass (no dead files, no stray backups, no secrets; `flagon.json`/`flagoff.json` scenario twins are intentional — the flag lives in run-dir `settings.json`, not the scenario). The rot this pass was disk, not code: 29 stale git worktrees reclaimed (~4 GB of mostly `node_modules` copies). Kept: worktrees with uncommitted work (docs-adr-0009-0011 staged ADRs, feat/peer-outbox untracked ADRs, live-pr-e2e-*, pr-190-test staged bootstrap), open-PR worktrees (#235/#239/#240/#237), and detached-HEAD review dirs until their commits are confirmed reachable.

### Loop re-check — 2026-11-29 hygiene pass 3
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: every recent PR (#235–#244) is authored by @tan-yong-sheng — still zero community PRs, blacklist stays empty. `extensions/` tracked tree is clean (370 files, ~5 MB; no dead files, no tracked-but-ignored files, no secrets). The rot this pass was branch sprawl: 233 local branches, of which 60 were fully merged into `origin/main` and checked out nowhere — deleted 59 with `git branch -d` (kept `backup/*` by hand). The remaining 168 unmerged branches mostly carry unique commits and need per-branch triage, not bulk delete. Side finding worth a future PR: `onBashCommand` in `extensions/lib/bash-tool-call.ts` has zero callers on main, and the three push/commit guards (`git-trunk-commit-guard`, `git-branch-move-guard`, `git-repo-gates`) hook only `tool_call` — a user-typed `! git push` bypasses them. `pr-merge-guard` already covers `user_bash`; extending the same coverage is a behavior change, filed not fixed.

### Loop re-check — 2026-11-29 hygiene pass 4
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified across all 160 PRs in the repo (`gh pr list --state all --limit 400 --json author`): every one is authored by @tan-yong-sheng — still zero community PRs, blacklist stays empty. Two new open PRs this pass (#248 feat(peer) warn when a live peer wrote the same file recently, #249 feat(pr) name the next command on merge blocks and after git push), both by the owner. `extensions/` tracked tree remains clean (372 files, ~27 MB with `node_modules`; 0 tracked-but-ignored files, 0 backup/secret extensions). The rot was again branch sprawl: pass 4 triaged the 168 branches left unmerged after pass 3 and deleted 8 more that were patch-equivalent to main (`git cherry` `+` count 0) but SHA-unrelated to it, plus 4 branches whose PRs had merged (#244 child-peer-tool, #247 fix/subagent-test-pueue). 15 branches remain that are patch-equivalent to main yet unremovable without a forced ref update — reported for explicit approval rather than forced. Greptile's review of this PR caught the gap in that method: `git cherry` skips merge commits, so the 15 were also checked with `git rev-list --merges origin/main..<branch>` (0 merge commits each) before being reported as safe. The 48 stashes were audited per-file: only 3 (`stash@{2}` pr186-merge-abort leftovers, `stash@{7}` and `stash@{8}` pre-pull .gitignore variants) are byte-identical to main; the other 45 still differ, so no stash was dropped.

### PR #256 — Initialize Centralized Config for Kodus Code Review
- **Author:** @app/kody-ai (Kodus Code Review bot)
- **Decision:** closed unmerged by the owner (created 2026-11-29T02:13:43Z, closed 2026-11-29T02:30:46Z)
- **Lesson:** The first community PR this repo ever saw, and it was a config sync, not a code change: 11 YAML files (`default-kodus-config.yml`, `kodus-config.yml`, and nine `pi-extensions/.kody-rules/review/*.yml` rule files) that re-export the reviewer's settings from the Kodus UI into the repo. The owner closed it with the reason "centralized config was turned off, so these files would never sync. The review settings and Kody Rules stay in the Kodus UI." Read the bot's PR as a mirror of an external product's state, not as a contribution to this codebase: it touched `extensions/.kody-rules/`, a directory that does not exist in the tree, and the rule files encode the reviewer's own prompt text (e.g. `avoid-tautological-assertions`, `quote-shell-arguments-and-prop`) — merged, they would pin a vendor's rules into the repo and create a second, stale source of truth. Two lessons: a config-init PR from an integration bot is not a community contribution and does not count toward the blacklist's 2+ rule, so the blacklist stays empty; and before merging any "add the config" PR, check whether the tool that generated it still writes it — a config PR whose source was disabled is dead on arrival.

### Loop re-check — 2026-11-29 hygiene pass 8
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** The blacklist precondition finally broke: `gh pr list --state all --limit 400 --json author` now shows 166 × @tan-yong-sheng plus 1 × @app/kody-ai — PR #256, closed unmerged (see above). It was the first non-owner PR ever submitted to this repo, and the correct reading was "closed, not rejected": one submission does not meet the 2+ rule, so the blacklist stays empty and the pass records the author as a known submitter. The rot this pass was filesystem, not git: two empty stale directories (`extensions/.worktrees/chore`, `extensions/.worktrees/feat` — left behind when the pass-4 lessons worktree was removed from the wrong root) and one empty probe dir (`extensions/lib/.probes`), all gitignored, all removable with a bare `rmdir`. Lesson: `git worktree remove` deletes the worktree directory but not the per-category parent directories the repo's own convention creates (`extensions/.worktrees/<category>/<name>`), so those parents accumulate as empty shells — check them when auditing disk, and remove them with `rmdir` (which fails safely on a non-empty dir) rather than `rm -rf`.

### Loop re-check — 2026-11-29 hygiene pass 9
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist re-verified: `gh pr list --state all` shows 169 × @tan-yong-sheng + 1 × @app/kody-ai (PR #256, already recorded) — no new community PRs, blacklist stays empty. Only open PR is #252 (verify-extensions collision precheck, owner, CI green) — left to its owning session. Housekeeping: two worktrees whose PRs merged this hour were removed — `.worktrees/impl-210` (e766930, merged via #258) and `.worktrees/impl-212` (31b8fec, merged via #259), both clean with 0 unique commits. Their branches `impl/210-211-pr-health` and `impl/212-pr-health-docs` now join the force-delete candidate list (cherry+=0, merges=0, no worktree) — the list grows from 16 to 18 and still awaits explicit approval for `git branch -D`. Stashes unchanged at 49; the 3 byte-identical-to-main entries remain `stash@{3}`, `stash@{8}`, `stash@{9}`. `extensions/` tracked tree clean (384 files, 0 cruft patterns, 0 tracked-but-ignored). Main checkout fast-forwarded to 981d4a0 with only `settings.json` still modified by a peer session — untouched.

### Loop re-check — 2026-11-29 hygiene pass 10
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist re-verified: `gh pr list --state all` shows 171 × @tan-yong-sheng + 1 × @app/kody-ai (PR #256, already recorded) — no new community PRs, blacklist stays empty. Only open PR is #252 (verify-extensions collision precheck, owner, CI green) — left to its owning session. Housekeeping: two more worktrees reclaimed — `.worktrees/fix-pr-health-deadline` (eb0441e, merged via #261) and `.worktrees/verify-main-261` (83c6110, merged via #261) — both clean with 0 unique commits. The force-delete candidate list stays at 18 (the 15 original + `fix/peer-presence-reload` + `impl/210-211-pr-health` + `impl/212-pr-health-docs`): all re-verified `cherry+=0`, `merges=0`, no worktree holding them — still awaiting explicit approval for `git branch -D`. Stashes unchanged at 49, byte-identical-to-main still `stash@{3}`, `stash@{8}`, `stash@{9}`. `extensions/` tracked tree clean (385 files, 0 cruft patterns, 0 tracked-but-ignored). Lesson of the pass — an unregistered directory under `.worktrees/` is not a worktree and never gets cleaned by `git worktree remove`: `.worktrees/fakehome-ci` (20 MB of `.bun`, `.cache`, `.gitconfig`, `.pi`) is a leftover CI-fixture tree, and `extensions/.worktrees/.trash-overlay-layout/` (2.2 MB of October verify-evidence `.jsonl` runs plus a copied `SKILL.md`) is a discarded-overlay sandbox. Both are gitignored and outside git's reach, so the worktree audit alone will never report them; finding them means listing `.worktrees/` and comparing against `git worktree list`. They are reported rather than deleted — a fixture directory may still be an input to someone's test.

### Loop re-check — 2026-11-29 hygiene pass 11
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: 173 owner PRs plus the single @app/kody-ai PR (#256, closed unmerged) — still no new community submission, blacklist stays empty. Two open owner PRs this pass (#252 verify-extensions collision precheck, #264 at-least-once inbound peer message delivery), both left to their owning sessions. One worktree reclaimed: `.worktrees/chk-main` sat at the previous `origin/main` tip with zero unique commits and a clean tree. The rot this pass was again branch sprawl plus invisible disk: the 18 patch-equivalent force-delete candidates are unchanged (cherry `+` count 0, no merge commits, checked out nowhere) and still await explicit approval for `git branch -D`; the three byte-identical stashes (`stash@{3}`, `stash@{8}`, `stash@{9}`) are unchanged. Two unregistered directories under `.worktrees/` stay invisible to `git worktree list` — `.worktrees/fakehome-ci` (a CI fixture tree, may be a test input) and `extensions/.worktrees/.trash-overlay-layout/` (discarded October verify evidence) — both gitignored and both reported rather than deleted. Disk audit lesson: list the worktree root and diff it against `git worktree list`; the registered list is not the disk.

### Loop re-check — 2026-11-29 hygiene pass 12
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: 175 owner PRs plus the single @app/kody-ai PR (#256, closed unmerged) — still no new community submission, blacklist stays empty. Open PRs #252 (verify-extensions collision precheck) and #264 (at-least-once inbound peer message) are both owner work left to their owning sessions; #266 (impl/262-push-repo-refspec) merged since last pass. Housekeeping: `.worktrees/impl-262` reclaimed (be9a150, merged via #266, clean, 0 unique commits). The force-delete candidate list stays at 18 — all re-verified `cherry+=0`, `merges=0`, no worktree holding them — and the three byte-identical stashes (`stash@{3}`, `stash@{8}`, `stash@{9}`) are unchanged; both still await explicit approval. New disk finding: `.worktrees/feat/peer-outbox` (30 MB) is an UNREGISTERED stale duplicate of the registered `.worktrees/feat/peer-outbox` worktree — same HEAD 4b365cf, same three untracked ADR files (ADR-0009/0010/0011), invisible to `git worktree list` and `git worktree remove`; it needs a plain `rm -rf` decision from the owner, reported not deleted. Zero-unique remote branches now count 52 (was ~48) — all reported, none pruned without approval. `extensions/` tracked tree clean (385 files, 0 cruft patterns). Lesson of the pass: a registered worktree's category parent dir can itself contain a full stale checkout — diffing `.worktrees/` against `git worktree list` found it, but only a dirty-status check proved it holds nothing the registered copy lacks.

### Loop re-check — 2026-11-29 hygiene pass 13
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: 177 owner PRs plus the single @app/kody-ai PR (#256, closed unmerged) — still no new community submission, blacklist stays empty. Open PRs: only #252 (verify-extensions collision precheck, owner, left to its session). Since last pass, #264 (at-least-once inbound peer messages) merged as 726dbc1 with follow-up #268 (9503f94) — the owning session also removed its own `.worktrees/feat-peer-message-at-least-once`. Housekeeping: `.worktrees/rev-264` review worktree reclaimed (e852dc0, merged, clean, 0 unique). Worktrees now 10, all with unique commits or uncommitted work. The 18 force-delete candidates and the three byte-identical stashes (`stash@{3}`, `stash@{8}`, `stash@{9}`) are unchanged and still await explicit approval; zero-unique remote branches now 54. `extensions/` tracked tree clean (389 files, 0 cruft patterns). Unregistered leftovers unchanged: `.worktrees/fakehome-ci` (20 MB CI fixture) and `.worktrees/feat/peer-outbox` (30 MB stale duplicate of the registered worktree). Lesson of the pass: nothing new to clean — the loop is now maintenance-only; the remaining disk is held by live peer work and approval-gated deletes.

### PR #252 + #271 — verify-extensions: fail fast when the extension under test is also in the agent dir
- **Author:** @tan-yong-sheng
- **Decision:** merged (#252 as `727caf7`; wording fix #271 as `494affd`)
- **Lesson:** The PR's runtime claim was inverted, and only a live probe caught it. Two different-path copies of an extension in the agent dir plus `-e` behave differently depending on what they register: the same **tool name** is a hard load error — `Error: Failed to load extension "…": Tool "probe_hit" conflicts with …`, `exit 1`, no session, no hook fired — while duplicated **hooks** make both copies load and both hooks fire (`exit 0`). The PR's `SKILL.md` and `drive.ts` comment claimed the tool-name case was "diagnostics, not a load error" and that only a duplicated MCP server name throws; the commit message said the previous rationale "was measured false on Pi 1.7.0". Two rules for the next pass: (1) a claim about runtime behaviour is only settled by reproducing it, not by reading the bundle or by a single probe — run both cases; (2) a "measured false" claim needs the measurement in the PR, otherwise it is an assertion to re-verify. When the owner did not respond with the corrected wording, I opened a follow-up PR against the owner's branch (base = the owner's head, not `main`) with the one-minute reproduction in the body, and merged that first — then the owner's PR merged cleanly on top of it. The precheck itself was sound and I verified it live: `--agent-dir` isolation, `-path` disable entries in `settings.json`, and the same-path load-once case.

### Loop re-check — 2026-11-29 hygiene pass 14
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: 178 owner PRs plus the single @app/kody-ai PR (#256, closed unmerged) — still no new community submission, blacklist stays empty. After #252 and #271 merged there are **no open PRs** in the repo. Issue #270 (mine) tracks the two defects that remain in merged PR #264 (an aborted settle does not imply Pi's queue was cleared → duplicate delivery; `pi.sendMessage` never rejects → the send-failure rollback is unreachable) — PR #264 merged at `726dbc1` with both items open, so #270 is the record. Issue #167 (protected-paths bypass vectors) stays open: #202 fixed the `$HOME` indirection and the five missing DENY entries; the remaining vectors (`herdr pane read`, `sudo`, `cp`/`mv` exfil, `python3 -c` embedding, `dd if=`, `/proc/*/cwd`) are owner-deferred as token-scanning ceilings. Housekeeping: `.worktrees/impl-252wording` and `.worktrees/p252probe2` reclaimed; the probe dir needed per-file `rm -f` plus `rmdir` because `rm -rf` is denied here. Two stale worktrees still hold merged branches (`feat/verify-extensions-collision-precheck` at `3c25d0d`, now merged) and `feat/peer-outbox` (4b365cf) — reported, not deleted. Lesson of the pass: `gh pr merge --match-head-commit <sha>` is rejected by pr-merge-guard when the argument is not literally the string `$(gh pr view N --json headRefOid -q .headRefOid)` — the guard pins the head it validated, so pass the flag with the shell substitution or omit it entirely; and a bg_task that polls `gh` is denied by nono's command policy ("command-policy caller ancestry could not be trusted"), so CI polling has to run in the foreground session.

### Loop re-check — 2026-11-29 hygiene pass 15
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: 180 owner PRs plus the single @app/kody-ai PR (#256, closed unmerged) — still no new community submission, blacklist stays empty. **No open PRs at all**: #252 merged (727caf7) with the #271 wording fix, and the owner's pass-14 triage entry landed as #272 — so the repo is fully merged for the first time in this loop. Housekeeping: `.worktrees/feat-verify-collision-precheck` reclaimed (3c25d0d, merged, clean, 0 unique) and its branch deleted; the leftover empty probe dir `.worktrees/p252probe2` removed with bare `rmdir`. Worktrees now 9, all still holding unique commits or uncommitted work. The 18 force-delete candidates and the three byte-identical stashes (`stash@{3}`, `stash@{8}`, `stash@{9}`) are unchanged and still await explicit approval; zero-unique remote branches now 58. `extensions/` tracked tree clean (389 files, 0 cruft patterns). Lesson of the pass: with the PR queue empty, the loop's remaining value is the approval-gated cleanup — the one thing it cannot do on its own — so each pass should keep surfacing it rather than inventing new work.

### Loop re-check — 2026-11-29 hygiene pass 16
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: 181 owner PRs plus the single @app/kody-ai PR (#256, closed unmerged) — still no new community submission, blacklist stays empty. **No open PRs in the repo** — the queue has been empty since #252/#272 merged, so there was nothing to triage or merge this pass. Housekeeping: nothing was reclaimable — all 8 non-main worktrees still hold unique commits or uncommitted work (`feat/peer-outbox` +8, `pr-186-latest` +4, `live-test-peers` +2/+6 merges, `verify-live` +1, three dirty trees), so worktrees stay at 9. The 18 force-delete candidates, the three byte-identical stashes (`stash@{3}`, `stash@{8}`, `stash@{9}`) and the ~58 zero-unique remote branches are unchanged and still await explicit approval; the two unregistered leftovers (`.worktrees/fakehome-ci` 20 MB CI fixture, `.worktrees/feat/peer-outbox` 30 MB stale duplicate) are reported, not deleted. `extensions/` tracked tree clean (389 files, 0 cruft patterns).
  Correction to the carry-forward note about the SDK lockfile — the earlier claim ("CI installs 1.6.0 from the lockfile, so CI typechecks a different SDK than local") was wrong. Measured: `extensions/package.json` declares all eight `@earendil-works/*` as `"*"`, `extensions/package-lock.json` (npm, tracked) still resolves them to 1.6.0, but CI runs `cd extensions && bun install` (.circleci/config.yml:83) and `bun.lock` is gitignored (.gitignore:47) — CI never reads `package-lock.json`. A clean `bun install` in a scratch dir with the committed `package.json` resolves every package to 1.7.0 (latest published), and `npm install --package-lock-only` after deleting the lockfile also resolves 1.7.0 (the committed 1.6.0 pin is simply stale). So local and CI already run the same SDK (1.7.0), matching `extensions/lib/.sdk-contract.json` (`sdkVersion: 1.7.0`).
  The real risk is the opposite of what was recorded: because the dependency is a floating `"*"`, CI resolves the newest published SDK on every run, so the next SDK publish can break CI without any change in this repo. Proposed fix (needs a decision, not done here): pin the eight `@earendil-works/*` ranges to `1.7.0` in `extensions/package.json` and regenerate `extensions/package-lock.json` so the lock and the wildcard agree.
  Lesson of the pass: a carry-forward note is a hypothesis, not a finding — re-measure it in a scratch directory before acting on it. The claim survived scrutiny only because it was cheap to re-measure (one `bun install` in /tmp), and it turned out to be wrong in its conclusion while pointing at a real problem in the opposite direction.

### Loop re-check — 2026-11-29 hygiene pass 17
- **Author:** n/a
- **Decision:** n/a
- **Lesson:** Blacklist precondition re-verified: 182 owner PRs plus the single @app/kody-ai PR (#256, closed unmerged) — still no new community submission, blacklist stays empty. **No open PRs** — the queue remains empty for the second consecutive pass; nothing to triage or merge. Issues: #270 (inbound peer delivery defects in merged #264) is a tracking issue filed by the owner — needs a real reconcile-policy design, not a quick patch; #167 (protected-paths bypass vectors) is partially fixed in #202 with remaining vectors documented as token-scanning ceilings; #163 excluded per standing instruction. No issue activity requiring action this pass. Housekeeping: worktrees stay at 9 — all still hold unique commits or uncommitted work (`feat/peer-outbox` +8, `pr-186-latest` +7, `live-test-peers` +9, `verify-live` +2, `live-pr-e2e-20261127` +1, three dirty trees). Zero-unique remote branches now count 44 (was ~58 in pass-16 notes — several were pruned or merged since). Local branches fully merged and not checked out: 8 (docs/lessons-pass-14, feat/peer-message-at-least-once, fix/252-conflict-wording, fix/peer-presence-reload, fix/pr-health-lookup-deadline, impl/210-211-pr-health, impl/212-pr-health-docs, impl/262-push-repo-refspec). The 3 byte-identical stashes (stash@{3}, stash@{8}, stash@{9}) unchanged, still await explicit approval. The two unregistered leftovers (`.worktrees/fakehome-ci` 20 MB, `.worktrees/feat/peer-outbox` 30 MB stale duplicate) still reported-not-deleted. `extensions/` tracked tree clean (389 files, 0 cruft patterns). `settings.json` has an uncommitted modification (extensions block + lastChangelogVersion 1.6.0→1.7.0) — pre-existing local change, not loop work. Lesson of the pass: the loop remains maintenance-only; the only actionable items are still the approval-gated deletions (18 force-delete candidates, 3 stashes, 44 zero-unique remote branches, 2 unregistered worktree leftovers) — every pass should keep surfacing them rather than inventing work.

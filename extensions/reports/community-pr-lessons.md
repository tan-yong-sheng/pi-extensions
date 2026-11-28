# Community PR Lessons and Blacklist

This file tracks lessons learned from reviewing community PRs against `extensions/`, and maintainers flagged for repeated low-quality submissions.

**Scope:** `extensions/` only. `remote-agent-bootstrap/` is excluded from this triage.

---

## Blacklist

Submitters with 2+ rejected PRs for the same class of problem, or repeated failures to meet the repo's gates. Do not merge their PRs without explicit maintainer override.

| GitHub login | Reason | First flagged | PRs |
|---|---|---|---|
| _(none yet)_ | | | |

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

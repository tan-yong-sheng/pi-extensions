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

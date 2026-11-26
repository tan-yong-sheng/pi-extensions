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

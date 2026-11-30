# ADR-0008: An extension never depends on an installed skill

Status: accepted (2026-12-01)
Scope: `extensions/*/`, `extensions/*.ts`, `extensions/lib/`, `extensions/docs/adr/`

## Context

ADR-0007 moved universe workflows out of Pi tools and into agent skills, and
decision 4 of that ADR said an extension "may name a skill, and must not
re-implement it". The merge guard did exactly that: its remedies named
`~/.pi/agent/skills/pr-review-threads/scripts/pr-threads` and
`~/.pi/agent/skills/babysit-pr/scripts/pr-wait`.

That made two user-installed skill directories load-bearing for an extension's
core behaviour. When the `pr-review-threads` skill was removed from this
machine, the merge guard kept working — it still counted unresolved threads
through its own GraphQL query — but every unresolved-thread remedy it printed
named a command that no longer existed, and the guard added a session-start
warning for the missing skill:

    pr-review-threads skill is not installed: .../skills/pr-review-threads/scripts/pr-threads
    is missing, so the remedy for an unresolved-thread merge block cannot run. Install the skill.

A hook that prints a dead command is a defect with a lag: it only shows up
after someone removes or renames a skill on a machine the author did not
control. The skill library is under the user's control, the extension is not;
an extension cannot require a file it does not own.

The failure was not "the skill went missing". It was that the extension had
taken a dependency on a path outside the repo, so a routine user cleanup
silently degraded a safety guard. The `pr-wait` case was worse in the sense
that it was quiet: `pr-wait` fell back to a bare PATH lookup, so the remedy
kept naming a command that may or may not exist anywhere.

## Decisions

**1. An extension may only depend on what it already requires: its repo code
and the external binaries it declares.** A remedy, a notice, or a check may
name `gh`, `git`, or any other binary the extension already probes for at
session start. It may not name a file under `~/.pi/agent/skills/`, a skill
script, or anything else outside the extension's own dependency set.

**2. A remedy must be runnable as written.** When the guard blocks a merge,
the command it prints has to exist on the machine that printed it. Where the
workflow is `gh api graphql`, the remedy is the `gh api graphql` command,
inline. The guard already depends on `gh`; the remedy now depends on nothing
new.

**3. A hook never names a skill.** ADR-0007 still stands: a general workflow
belongs in a skill, and the extension must not re-implement it as a tool. But
a hook's output — a remedy, a notice, a check — may not name a skill or point
at a skill script, because the skill lives outside the repo and may be
absent. Where a workflow has a skill home, the hook names the underlying
command (`gh`, `git`) and leaves the procedure to the agent.

**4. A skill's stronger guards stay available to the agent.** The old
`pr-review-threads` script refused a resolve without a disposition, verified
the thread belonged to the PR, and refused bulk resolve on a truncated
listing. Those rules belonged to the *procedure*, and they still do — they
live in the `review-pr-feedback` skill. The hook therefore names only the
plain `gh` mutation; the disposition discipline is what the skill teaches,
and the hook stays silent about it.

**5. A missing dependency is reported once, at session start, and only for real
dependencies.** The `gh` probe stays. The skill probe is gone: it warned about
something the extension no longer needs.

## Consequences

- `lib/pr-threads.ts` builds `gh api graphql` commands (list and
  `resolveReviewThread`) instead of quoting a skill script; `lib/pr-wait.ts`
  builds `gh pr checks --watch` instead of quoting the `babysit-pr` script.
- The session-start warning about a missing `pr-review-threads` skill is
  removed, along with its test.
- The `pr-wait` binary fallback to a bare PATH name is removed: there is no
  PATH binary any more, only `gh`.
- ADR-0007 decision 4 is superseded by decision 1 of this ADR. The rest of
  ADR-0007 stands.
- A review question changes shape: "is this new command runnable?" replaces
  "is this skill installed?". The first is checkable in the repo; the second
  depends on the machine.

## Alternatives considered

- **Keep the skill dependency and make the warning louder.** Rejected: the
  warning is a symptom report. The extension would still hand out a dead
  command on every machine where the skill is absent, which is exactly the
  situation the user created on purpose.
- **Re-implement the whole skill inside the extension (GraphQL list, reply,
  resolve with dispositions).** Rejected: that is the tool ADR-0007 removed,
  and it duplicates a procedure that has its own tests and its own home.
- **Vendor a copy of the skill script into the extensions repo.** Rejected:
  two copies of one procedure drift, which is the same finding ADR-0007
  recorded against keeping both the tool and the skill.

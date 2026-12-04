# Feature map

One file per user-facing feature that a session can actually prove. Keep the map
honest: a journey listed here has been run at least once, and a journey that no
longer passes is a finding, not a reason to soften the expectation.

Run any journey through `../scripts/drive.ts`; see `../SKILL.md` for flags, the
two tiers, and the evidence directory.

| feature | extension | kind of proof |
|---|---|---|
| [`sleep-guard`](sleep-guard.md) | `sleep-guard.ts` | refusal text in the tool result, plus the allowed case |
| [`bash-timeout`](bash-timeout.md) | `bash-timeout.ts` | in-process handler probe (a live model masks it) |
| [`git-trunk-commit-guard`](git-trunk-commit-guard.md) | `git-trunk-commit-guard.ts` | refusal text plus an unchanged commit count in a scratch repo |
| [`git-branch-move-guard`](git-branch-move-guard.md) | `git-branch-move-guard.ts` | refusal text, an unchanged HEAD, and a record supplied through `TMPDIR` |
| [`background-tasks`](background-tasks.md) | `task-orchestrator/` | `bg_task` results across list → start → kill |

Not yet mapped, and why:

- `protected-paths.ts` — its own filename is denied to tools, so a session
  journey cannot name what it is testing; a matcher-level probe is the honest
  tier.
- `pi-perf.ts`, `sdk-presence.ts` — they surface at startup or in the TUI footer,
  which a `-p` run does not render.
- `scheduler.ts` — needs a state a one-shot `-p` run does not reach: it acts on a
  later wakeup.
- `dcg-guard.ts` — outside this map's scope; it needs its `dcg` binary
  present to guard anything.

## Adding a feature

1. Prove the journey by hand once with `drive.ts`, including the side effect you
   can check outside the transcript.
2. Write the file with the four H2s below, quoting the command you actually ran
   and the output you actually saw.
3. Add the row above, and say plainly in `Gotchas` what the proof does not cover.

Required H2s: `Sub-features`, `How to get to it (user POV)`,
`Driving it with drive.ts`, `Gotchas`.

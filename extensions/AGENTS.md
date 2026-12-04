# Extensions

Personal Pi extensions in `~/.pi/agent/extensions/`. Start with `README.md` for install and use.

- Implementing → `CODING_STANDARDS.md` in this directory.
- Reviewing → `CODING_STANDARDS.md` plus the repo-root `.opencodereview/rule.json`.
- Validating → `package.json` scripts.
- Adding an external binary → `DEPENDENCIES.md`.
- Working in `task-orchestrator/` → `task-orchestrator/AGENTS.md`.

## Worktree placement

Where a new worktree goes is decided by one fixed-precedence ladder, not by
discovery (`git worktree list` feeds inventory and cleanup, never placement):

1. **Explicit override** — `git config worktree.dir`, a project AGENTS.md
   entry, or the user's own words. Beats every inferred rule. Only the git
   config is read by the ladder; an AGENTS.md entry or an instruction takes
   effect by being turned into `git config worktree.dir`, not by the code
   parsing prose.
2. **An existing worktrees dir in the repo** — any name that reads as one:
   `worktrees` itself, or a name ending in a separator plus `worktrees`
   (`.worktrees`, `.pi/worktrees`, `.claude/worktrees`, `my-worktrees`). An
   existing dir *is* the convention; reuse it rather than forcing a new one.
3. **In-repo default** — create `.worktrees/`.
4. **Global fallback** — `~/.pi/agent/worktrees/<repo>/`, only when the repo
   root is not writable. Not auto-reaped; the tree belongs to its creator.

Durable trees never go in `/tmp`, `/var/tmp`, or `/dev/shm` — uncommitted agent
work has to survive a reboot. The code side lives in
`task-orchestrator/dispatch/worktree-placement.ts`, which both consumers (the
ephemeral lifecycle and the `worktree:` selector) call, so they cannot drift.

## Agent skills

### Verifying an extension

`.agents/skills/verify-extensions/` — prove an extension in a real Pi session
(guards that refuse, tools that register, tasks that start and stop), not only in
unit tests. `bun test` proves the predicates; `scripts/drive.ts` proves the
extension loaded and fired.

### Issue tracker

Issues live in this repo's GitHub Issues via `gh`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context. See `docs/agents/domain.md`.

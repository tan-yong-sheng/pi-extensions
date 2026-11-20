# ADR-0002: Enforce repo gates in a global Pi extension, not per-repo hooks

Status: accepted (2026-11-19)
Scope: `extensions/git-repo-gates.ts`, `extensions/lib/repo-gates.ts`,
`extensions/git-trunk-commit-guard.ts`, `lefthook.yml`, the retired `scripts/`

## Context

Three deterministic rules governed how large a change may be and whether it
may land on a branch that has diverged:

- **File size** — a staged file over 5,000 tokens (`ceil(bytes / 4)`) is
  blocked when new or grown past a small legacy tolerance; a file already
  over the limit at HEAD that did not grow is allowed silently (the ratchet
  only reports growth), and a file that was under the limit is blocked as soon
  as it crosses it — the tolerance never applies to files that were not
  already oversized. Renames are judged against their source blob.
- **PR size** — a `git push` whose diff against the base exceeds 1,000 changed
  lines or 20 files is blocked; 501+ lines or 16+ files warns, with stronger
  wording past 800 lines. Generated paths never count, and
  `PI_PR_SIZE_EXCEPTION="<justification>"` downgrades a block to a warning.
- **Divergence** — a `git push` that would conflict with the base is blocked;
  a branch that is merely behind is warned.

They first lived as advisory Pi extensions (`push-divergence-guard.ts`,
`pr-size-guard.ts`) that could only *message* the model. Live testing showed
the message was unreliable: the guard's push parsing missed `2>&1 |` pipes,
and even when it fired correctly the advisory was easy for the agent to talk
itself out of. The deterministic fix moved the rules into `lefthook.yml`
pre-commit/pre-push hooks backed by `scripts/check-*.mjs`. That worked — but
only in this one repository. `~/.pi/agent` is a global agent config, and the
rules are meant to follow the agent into every workspace, not just the
checkout that happened to carry the hook.

An earlier belief that a Pi extension cannot block a tool call was wrong:
`docs/extensions.md` documents `{ block: true, reason }` on `tool_call`, and
`git-trunk-commit-guard.ts` already uses it. So a global extension can enforce
what a per-repo hook enforced.

## Decision

Move the three rules into a single global extension,
`extensions/git-repo-gates.ts`, backed by pure, git-runner-injected logic in
`extensions/lib/repo-gates.ts`. It listens on `tool_call`, finds `git commit`
and `git push` sites with the same shell/CD/GIT_* parser the commit guard
already uses, runs the policy, and returns `{ block: true, reason }` to refuse
the command or `pi.sendMessage` to warn.

`lefthook.yml` keeps only what is genuinely repository-specific: `betterleaks`
secret scanning and the `validate` build gate. `scripts/` and the three
`check-*.mjs` files are deleted.

## Consequences

- **Every workspace is covered.** The rule follows the agent, not the
  checkout. The budgets are fixed by the project rules and are not
  configurable per repository: a per-repo override would have to live under
  `.pi/`, which the repository ignores, so it could only ever be a
  machine-local bypass that no review could see — a gate that looks enforced
  while being locally switchable off. A file that trips the gate is split or
  shrunk, not exempted; a file already oversized at `HEAD` keeps its ratchet
  allowance until it is touched.
- **Enforcement moves earlier.** The gate fires when the agent issues the
  command, before git runs, instead of inside the hook. This is stricter for
  agent-driven work and *looser* for non-agent work: a human running
  `git commit` in a terminal bypasses the extension entirely. `betterleaks`
  and `validate` stay in lefthook precisely because they must catch
  non-agent pushes too.
- **File-size measures the staged index at command-issue time.** It reads
  `git diff --cached` / `git cat-file -s :<path>`, so a file added earlier in
  the *same* shell command (`git add x && git commit`) is not yet staged when
  the gate runs. The push gates (PR size, divergence) measure `HEAD` against
  the base and are unaffected. This is a documented limitation, not a silent
  one.
- **Helpers are shared, not copied.** `parseGitCall`, `shellPayload`,
  `unwrapPrefixes`, `SHELLS` and `GitCall` are exported from
  `git-trunk-commit-guard.ts` and reused; `findCommitSitesIn` was generalized
  to `findGitCallSitesIn` with an `accept` predicate so commit and push share
  one scan loop.
- **The gate logic is pure and tested without Pi.** Each policy is a function
  of a `GitRunner` (`(args) => Promise<GitResult>`), so `repo-gates.test.ts`
  drives every verdict through a fake runner keyed on the exact argv. A
  mutation that flips a comparison or drops a skip rule changes a verdict.

## Alternatives considered

- **Keep the lefthook hooks and drop the extension.** Rejected: lefthook only
  fires in this repository, so the rule would not generalize to other
  workspaces — the explicit requirement.
- **Keep advisory extensions.** Rejected: they cannot refuse a command and
  proved unreliable in live testing.
- **Duplicate the shell parser in the new lib.** Rejected: two parsers for
  `git` invocations would drift; exporting the guard's helpers keeps one
  source of truth.

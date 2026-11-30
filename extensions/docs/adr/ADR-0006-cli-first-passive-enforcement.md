# ADR-0006: CLI-first with passive enforcement

Status: accepted (2026-11-28)
Scope: `extensions/*.ts`, `extensions/docs/adr/`

## Context

Agents already type `git` and `gh` directly — 13,020 such calls in the last 30
days of sessions. The harness cannot make them stop, and should not try: the
CLI is the agent's native interface, and every wrapper tool added on top is
context cost plus a translation layer that drifts from the real command.

What the harness *can* do is enforce passively, at the two points where the
agent's CLI use is already visible: `tool_call` (before execution) and
`tool_result` (after). ADR-0002 established that Pi extensions can block a
tool call; this ADR extends that to the full detect/react surface.

A 30-day trace of 443 sessions (1,474 git/gh failures) shows where passive
enforcement earns its keep — and where it does not:

- Guards already work: ~200 protected-branch blocks, plus `dcg-guard`,
  `pr-merge-guard`, `git-repo-gates`.
- The biggest gaps are **reporting**, not blocking: 81% of `git push` calls
  pipe to `tail`/`head`, hiding pre-push hook failures (44 occurrences) and
  push rejections; 37% of failures are chain-tail exit-code noise where the
  last unrelated command fails and git looks broken.
- Raw git failures are rare (6 push-rejected, 1 conflict). Building tooling
  for them would be solving a problem the traces do not show.

## Decisions

**1. Agents keep using the CLI. Restrictions and context attach to
`tool_call` / `tool_result`, not to new tools.** Policy lives in the harness;
the agent's command vocabulary stays `git`/`gh`.

**2. No shell-string parsing for what a hook can decide structurally.** If the
question is "is this a push to main?", "is this a force push?", "does this
command contain `--no-verify`?", a `tool_call` hook answers it from the
command string the harness already has — no tool, no model call, no schema.
Parsing is only justified where the decision needs repository state (current
branch, remote, PR head), and even then the hook reads git directly rather
than asking the agent.

**3. `tool_result` is a context surface, not just an error surface.** The two
highest-value additions from the trace are annotations, not blocks:

- detect `git push` piped to `tail`/`head` and surface that the output was
  truncated (the hook failure reason is in the elided portion);
- detect lefthook pre-push failure output and name the failing check;
- detect chain-tail exit codes and state which command produced the failure.

**4. Block only what is irreversible or policy-bearing.** Protected-branch
push, force-push, `--no-verify`, merge of a conflicting/draft PR. Everything
else annotates or steers. A block the agent cannot route around teaches it to
work around the harness.

**Amendment (2026-11-30): the PR body is policy-bearing at creation.**
A body that omits the `pr` skill's six template sections (Summary / Evidence /
Testing / Risk / How to revert / Merge Danger)
is not fixable after the fact: review bots read the body at creation and judge
on it, and an audit of PRs #1-#291 found only 8 of 185 (4.3%) met the template.
So `pr-body-check.ts` blocks `gh pr create` in `tool_call` when the body it
would submit is missing a section, and also when the body cannot be inspected
(`--fill`, `--web`, `--editor`, `--template`, a command substitution, an
unreadable `--body-file`) — "unknown" cannot be treated as compliant. The
remedy is one edit before the create, which keeps the call routable. A
non-empty `PI_PR_BODY_EXCEPTION="<reason>"` bypass mirrors
`PI_PR_SIZE_EXCEPTION` in ADR-0002, and the `tool_result` note stays as the
advisory backstop for bypassed or bot-rewritten bodies.

The gate triggers on a parsed `gh pr create` invocation, not on the command
text: a commit message that merely mentions `gh pr create` is not a create and
is not blocked. A create wrapped in `bash -c "..."` is parsed through the
quoted string and gated the same way. A body value that the shell expands
(`$(...)`, backticks, `$VAR`) is treated as uninspectable, because the literal
text the gate reads is not the body the reviewer sees.

## Consequences

- The detection matrix (pattern → hook → block/steer/annotate → evidence) is
  the backlog; each row is one small hook, not one tool.
- `sleep-guard` currently blocks CI polling with no alternative; ADR-0006
  implies the fix is a sanctioned wait form, not a stricter block.
- Two known false positives become bugs to fix rather than features to add:
  `dcg-guard` PowerShell segmentation misfiring on heredocs (70 session files),
  and worktree-guard message verbosity.

## Alternatives considered

- **Adopt `@henryqw/pi-pr` wholesale.** Rejected: it brings 10 tools, a route
  machine, Herdr coupling and exact-OID push leases — a different architecture
  that duplicates guards this repo already has. Its *ideas* (frozen authority,
  bounded CI repair, two-phase commit) are worth borrowing as single tools
  where state genuinely crosses calls; its *shape* contradicts ADR-0005.
- **Keep adding per-command tools (`git_commit`, `gh_pr_checks`, …).** Rejected:
  13,020 CLI calls in 30 days is evidence the CLI is the interface; tools
  would sit unused next to it while costing schema every turn.
- **Rely on prompt instructions alone.** Rejected: ADR-0002 already showed
  advisory messages are unreliable — the agent talks itself out of them.

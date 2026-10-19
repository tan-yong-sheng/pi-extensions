# ADR-0003: `/subtask` degrades to a blank child when the session has no conversation

Status: accepted (2026-12-18)
Scope: `bg-tasks` extension — `/subtask` command (amends ADR-0002 decision 1)

## Context

ADR-0002 made `/subtask` fork-first: branch the live session, start the
child from the fork. The resolver refused with "nothing to fork" in three
cases — no persisted file, no conversation, and a deleted session file. In
the first two there is genuinely no context to carry, so the refusal
discarded a useful command exactly where a plain background subagent would
have worked: a user typing `/subtask` into a fresh session got a warning
instead of a task.

## Decision

`resolveSubtaskSession` (renamed from `resolveForkSubtaskSession`) returns a
three-way plan instead of fork-or-refuse:

- **blank** — the session has no conversation yet (no leaf). The child
  starts with `--no-session`, carrying only the task; the receipt
  notification says so ("started with a blank session").
- **refused** — a conversation exists but its persisted source is missing
  (file not assigned or deleted from disk) or branching failed. Refusal is
  kept on purpose: a blank child would silently drop the user's context.
- **fork** — unchanged from ADR-0002.

`runSingleAgentBackground` gained `noInlineFallback` so a refused subtask
(pueue missing) says "Nothing was queued" instead of promising a
foreground run the subtask caller never makes.

## Rationale

1. **Degenerate case, not a new case.** With no conversation, a fork *is* a
   `--no-session` child by construction: nothing branches, the task prompt
   is the whole input. The command then means "run this in a background
   child and send the result back" — matching the user's intent in a fresh
   session.
2. **Refusal stays where context is lost.** The rule: never degrade when
   the user's conversation would be dropped. The deleted-file case is the
   boundary; degrading there would turn "your context is gone" into "your
   context is silently gone."

## Consequences

- User-visible surface: the command description, the blank-vs-fork receipt
  texts, and the refusal text. `subtask.test.ts` pins the three plans and
  the never-drop-into-blank rule (conversation present + file missing →
  refused).
- Orphan-fork cleanup now runs only for the fork plan; a blank plan
  created nothing to drop.
- ADR-0002 is otherwise unchanged: fork location, receipt shape, no
  recursion, one-option runner.

## Related

- Amends ADR-0002 decision 1 (fork-first): fork when there is a
  conversation, blank when there is not, refuse when the conversation's
  file is gone.

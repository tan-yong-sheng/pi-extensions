# ADR-0005: Prefer hooks before tools; one tool per extension

Status: accepted (2026-11-28)
Scope: `extensions/*.ts`, `extensions/CODING_STANDARDS.md`, `extensions/docs/adr/`

## Context

`CODING_STANDARDS.md` §6 already states the ordering — "Prefer hook-only, then
command, then one minimal tool" — but as a style guideline, not a decision
record. Nothing records *why*, so the rule erodes: a new capability arrives and
the default reflex is "add a tool", because a tool is the shape the agent
already knows how to call.

Two facts make the ordering load-bearing rather than stylistic:

1. **Every tool schema is sent every turn.** A tool's parameters, descriptions
   and examples are permanent context cost. A hook costs nothing until the
   event fires. On a resource-tight machine running many sessions, schema bloat
   is a real budget, not a theoretical one.
2. **Hooks and tools do different jobs.** A hook *detects and reacts* to an
   event the agent already caused (a `tool_call`, a `tool_result`, a settle).
   A tool *constructs and returns* something the agent cannot get otherwise.
   Using a tool where a hook suffices buys context cost and an extra round
   trip, and still does not intercept the raw CLI call the agent will make
   anyway.

The repo already demonstrates both shapes. Guards are hook-only
(`git-trunk-commit-guard.ts`, `git-repo-gates.ts`, `protected-paths.ts`,
`dcg-guard.ts`, `sleep-guard.ts`). Single-purpose tools exist where state
crosses calls: `todo` (session tree state), ai-memory (session observations),
scheduler (timed wakeups). `pr_review_thread` was the counter-example and has
since moved out — see ADR-0007, which applies a harness test before this one.

## Decisions

**1. Ordering is hook > command > tool.** Before adding any capability, ask in
order: can a lifecycle hook detect and react to it? If not, can a prompt
template or command carry it? Only if neither works does a tool get proposed.
This is `CODING_STANDARDS.md` §6 promoted from guideline to decision.

**2. One tool per extension.** An extension that needs agent-callable
functionality exposes exactly one tool. Multiple tools in one extension means
the extension is really several, and the agent pays schema cost for all of
them every turn. Split by concern instead.

**3. A tool is justified only by state across calls.** The test is: does the
interaction require remembering something between two agent turns that a hook
cannot hold? `inspect` → `commit` (an inspection id bound to a HEAD), a frozen
CI-repair authority, a session tree — yes. "Run this git command and tell me
the result" — no, that is a hook on `tool_result`.

**4. Hooks never parse shell strings to decide what a hook can decide
structurally.** See ADR-0006.

## Consequences

- New capability proposals must name which tier they land in and why the
  cheaper tiers were rejected.
- An extension with two `pi.registerTool` calls is a review finding, not a
  style preference.
- Tool count stays flat; context cost per turn stays flat.

## Alternatives considered

- **Keep it as a CODING_STANDARDS guideline.** Rejected: guidelines drift;
  ADRs are reviewed and dated, and this rule keeps being re-litigated.
- **Allow multiple tools per extension when related.** Rejected: "related" is
  doing the work — the cost is per-schema, not per-extension, so grouping does
  not reduce it.

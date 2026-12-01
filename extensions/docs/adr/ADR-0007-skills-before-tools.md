# ADR-0007: Universe workflows become skills; only Pi-shaped features become tools

Status: accepted (2026-11-30)
Scope: `extensions/*/`, `extensions/*.ts`, `extensions/CODING_STANDARDS.md`, `extensions/docs/adr/`

## Context

ADR-0005 asked "hook, command, or tool?" and answered: a tool needs state across
calls. That test is necessary but not sufficient. It still lets a capability in
as a tool when the real question is *who is supposed to own it*.

`pr_review_thread` is the worked example. Listing, answering and resolving
review threads is a `gh api graphql` workflow. Nothing about it is Pi-specific:
an agent in Claude Code, Codex, Grok or OpenCode does exactly the same three
GraphQL calls against the same API. Shipping it as a Pi tool made it
1. **unavailable to every other harness** the same workflows run in;
2. **context cost on every turn** for the parameters of an action most turns
   never take;
3. **a second implementation** of a procedure that already exists as a
   documented script the agent can read, run, and fix;
4. **harder to inspect** — a tool call is opaque, while `scripts/pr-threads
   list 232` is a command the agent (and the reviewer) can read line by line.

It was removed and repackaged as an agent skill, and — at the time this ADR
was written — the merge guard pointed at that skill by path, exactly as it
already pointed at the CI watcher. ADR-0008 later reversed that specific
step: the guard now names plain `gh` commands, because a skill is not
something an extension may depend on.

The opposite case is real and must not be swept away by this rule. A feature
that is **shaped by Pi's own runtime** cannot be a skill, because a skill is
model-facing prose plus scripts and has no access to the harness:

- `subagent` — spawns a Pi agent with a Pi system prompt and Pi tool set;
- `bg_task` — Pueue-backed task state that survives `/reload`;
- `todo` — a session-scoped tree the model must read back;
- scheduler — timed wakeups into this session.

None of these mean anything outside Pi. Their whole value *is* the
integration.

## Decisions

**1. The boundary test is "would this work, unchanged, in another coding
agent?"** If yes — a general skill (prose + scripts) that any harness can
install. If no, because it depends on Pi's runtime (session state, hooks,
subagent spawning, TUI, lifecycle events) — a Pi extension/tool.

**2. A tool needs a Pi-shaped reason, not just a network call.** "It needs
GraphQL", "it needs an API key", "it has several subcommands" are not reasons.
State that only Pi holds, or an effect only Pi can apply, is.

**3. Skills are portable by construction.** A skill ships a `SKILL.md` and
scripts; it runs under any agent that can read files and run shell commands.
Prefer it whenever the workflow is the *same procedure* for every agent.

**4. An extension may not name a skill at all.** (Superseded by ADR-0008: a
hook's output may not point the agent at a skill or a skill script, because
the skill lives outside the repo and may be absent.) When a guard needs the
agent to perform a workflow, it quotes a command that exists on the machine:
one implementation, one place to fix.

**5. Moving a capability out of a tool is a normal, expected refactor.** The
tool's protocol facts stay in the extension only where the extension itself
needs them. After removing `pr_review_thread`, the merge guard kept
`pr-lookup.ts` (`fetchHeadOid`, `fetchPullRequestById`) because the guard
validates a head commit; the thread commands moved to `lib/pr-threads.ts`, and
the procedure that surrounds them went to a skill (see ADR-0008 for the limit:
the guard's remedy is plain `gh`).

## Consequences

- A new capability proposal must name its harness: general workflow → skill,
  Pi-runtime feature → tool. "Tool" without a Pi-shaped justification is a
  review finding.
- `CODING_STANDARDS.md` §2 carries the short form of the test; this ADR carries
  the reason.
- ADR-0005's tool list no longer includes `pr_review_thread`; its "state across
  calls" test is now applied only after this ADR's harness test passes.
- The extensions repo can lose a tool without losing the ability: the skill is
  installed per-agent, and `~/.pi/agent/skills/<name>` symlinked to the shared
  library keeps this harness working.
- **Enforcement moves with the capability, but a guard still names only
  commands it can run.** The tool enforced ownership of a thread and required
  a disposition on resolve. Those rules now live in the skill's script, where
  the procedure is written down once. What the merge guard owes the agent is a
  remedy that exists: since ADR-0008, it names `gh api graphql` instead of the
  skill script, and its behaviour no longer changes when a skill is removed.
  The cost of the move is that the disposition rules are enforced by a script
  outside this repo, so the script needs its own tests rather than the
  extension's suite.
- A script that ships with a skill is the unit of review for that workflow: it
  is the only place the procedure is written down, so it carries the guards the
  tool used to carry.

## Alternatives considered

- **Keep `pr_review_thread` and also publish a skill.** Rejected: two
  implementations of one procedure, which drift, and the tool remains the one
  the model picks by habit (it is registered) while the skill rots.
- **Make every tool a skill.** Rejected: `subagent`, `bg_task`, `todo` and the
  scheduler cannot be expressed as prose plus scripts; they need Pi's session
  runtime.
- **Leave it as a CODING_STANDARDS line only.** Rejected: the same reason
  ADR-0005 gives — a guideline is re-litigated every time someone wants a tool,
  while a dated ADR is the fixed point to point at.

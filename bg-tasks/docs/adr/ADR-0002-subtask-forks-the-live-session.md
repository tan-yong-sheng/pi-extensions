# ADR-0002: `/subtask` forks the live session instead of synthesizing a brief

Status: accepted (2026-10-17)
Scope: `bg-tasks` extension — `/subtask` command + fork dispatch

## Context

Claude Code ships a **user-fired** `/subtask`: the live conversation forks
into a detached background subagent, the main agent keeps working, and the
child's result comes back into the session.

`bg-tasks` could already run a background subagent, but only from an agent
persona (`discoverAgents`) on a **blank** session — `runSingleAgentBackground`
hard-coded `--no-session`. A subagent therefore never saw the transcript the
user was actually reading, and nothing could be fired by the user mid-run.

Two constraints shaped the shape of the fix:

- **One module graph per folder.** The extension loader uses
  `moduleCache: false`, so a new folder gets a *separate* module graph. The
  command must live in `bg-tasks/`, not a sibling folder.
- **SDK seam budget** (ADR-0001): SDK touch stays in `index.ts` +
  `subagent.ts` + `background-task-inspector.ts`.

## Decision

Five parts, all inside `bg-tasks/subagent.ts` (+ 2 lines in `index.ts`):

1. **Fork-first.** `/subtask` branches the current session file with
   `SessionManager.open(parentFile, forksDir).createBranchedSession(leafId)`
   and launches the child with `--session <fork>`. It does not summarize,
   prune, or re-state the conversation into a prompt.
2. **Detached with a receipt.** The handler awaits only the pueue enqueue,
   then returns a `taskId` receipt. The result returns later through the
   existing `Sender`/delivery path. No `await` on the child.
3. **Fork location `<parent-dir>/<parent-stem>/forks/`.** Derived as
   `dirname(parent)` + `basename(parent, ".jsonl")` + `forks`. The `sessionDir`
   argument to `SessionManager.open()` is what puts it there.
4. **No recursion, no surface.** No fork-of-fork, no rosters, no chains, no
   scheduling, no model-callable tool. The command is reachable only by a
   user typing `/subtask`.
5. **One option on the existing runner.** `runSingleAgentBackground` gained
   `options.sessionFile`; the arg line became
   `["--mode", "json", "-p", ...subtaskSessionArgs(options?.sessionFile)]`.
   No new runner and no new module.

## Rationale

1. **The transcript is the un-fakeable part.** A synthesized brief loses tool
   results, file reads, and reasoning. A verbatim branch keeps them, including
   signed thinking blocks (the signature covers the block content, so it stays
   valid), and the child's first request can hit the parent's prompt cache.
2. **Awaiting would defeat the command.** Serializing the main agent is
   exactly what `/subtask` exists to avoid; the delivery path already knows how
   to return a background result to a session.
3. **A sibling fork would hijack the next resume.** Pi's recent-session
   discovery is non-recursive and picks the largest-mtime `*.jsonl` in the
   directory. A fork written beside its parent, still being appended to by a
   live child, would capture the user's next `pi -c`.
4. **A second runner would be a one-adapter seam.** ADR-0001's test: an
   interface with one implementation is hypothetical. One option on the
   existing dispatch path is the smaller change.
5. **Concurrent forks cannot collide** — not because the nesting separates
   them (two `/subtask` calls from one session share the same `forks/`
   directory), but because `createBranchedSession` gives every fork its own
   timestamp+id filename.

## Consequences

- **SDK budget unchanged.** `SessionManager` was added to `subagent.ts`'s
  import list (already an allowed file). Still **3 SDK-touching prod files**
  out of 29 in `bg-tasks/`; the seam did not widen.
- **The child is persona-free.** No `--append-system-prompt` (empty
  `systemPrompt` skips the flag) and no `--tools`, so pi rebuilds the system
  prompt from the same config and grants the full tool set. It inherits the
  session's *configuration*, not a byte-identical system prompt — session
  files do not persist the prompt.
- **Thinking level can drop.** If the runtime supplies no
  `ctx.thinkingLevel`, the shared fallback pins the per-agent default
  (`"low"`) — a fork can run below its parent's level. Left as-is: changing
  that fallback would change semantics for every dispatch path. Observed in
  the dispatch evidence below.
- **Forks accumulate.** Each dispatched `/subtask` leaves a file under
  `<parent-dir>/<parent-stem>/forks/`; a dispatch that never queued removes the
  fork it made instead of orphaning it. For the rest there is no GC, and the
  parent session's own directory is the natural unit for cleanup.
- **`bg-tasks/subtask.test.ts` is SDK-touching** (it imports `SessionManager`
  to build a real session). The gate counts it (27 -> 28 files scanned) and
  passes; production seams are unaffected.
- **A fork is not a worktree.** A fully-privileged child edits the same
  checkout. `/subtask` does not route through the worktree machinery.
- **No inline fallback when pueue is missing.** The `subagent` *tool* falls
  back to running in-session; `/subtask` refuses and says so. An inline run
  could not resume the fork — it would just run the task in the user's own
  session, consuming the very context the command exists to offload.
  `runSingleAgent` has no `sessionFile`, so there is nothing to fall back to.

## Evidence

- **Fork fidelity (end to end).** Child launched as
  `pi --mode json -p --session <fork>` answered a fact that existed only in
  the parent transcript ("favorite number is 4371"). The same prompt with
  `--no-session` answered that it had no record. Fork file grew 2 -> 6 lines;
  the parent stayed at 2.
- **Dispatch.** Driving `runSingleAgentBackground` with no-op host shims and a
  fake ctx returned `{background: true, taskId: "pueue:296", group:
  "pi-bg-tasks-s-<hash>"}` with a command containing `--session <fork>`, no
  `--no-session`, and `--thinking low` (the fallback noted above).
- **Suite.** `bg-tasks/subtask.test.ts` 11 tests; full suite 671/671;
  `bun run typecheck` clean; `bun run gate` PASS (28 SDK-touching files).
- **Hazard, harness-only.** Driving the dispatch from a bare `bun` script made
  the child re-invoke that script: the child command resolves the pi binary
  from the *running* script, so the script dispatched itself until the file was
  deleted (pueue 296-304). In-session dispatch resolves
  `.../dist/bundle/cli.js` instead, so production cannot self-dispatch. The
  tasks were killed, the group removed, and the temp dirs deleted.
- **Not verified at runtime:** the handler's full in-session path (receipt
  notification + delivery back into a live session). Headless `pi -p` does not
  reach the command layer — it sends a slash command as a plain user message —
  so this needs an interactive session.

## Related

- Follows ADR-0001: no new SDK seam; one option on an existing runner; SDK
  touch stays in the three allowed files.
- Rejects (as out of scope, not as bad ideas): agent rosters, chains,
  scheduling, model-triggered delegation, fork-of-fork, and steer/detach
  mid-run. nicobailon/pi-subagents (MIT) implements the wider surface,
  including the fork resolver this design ports.
- `ExtensionCommandContext.fork()` exists in the SDK but switches the *user's*
  session to the fork; `/subtask` needs a background copy, so it branches
  directly.

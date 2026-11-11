# SPEC: mid-run steering and end-run queuing for background subagents

Related research: `extensions/task-orchestrator/docs/research/subagent-control-channel.md`.
Status: ready-for-agent.

## Problem Statement

A background subagent dispatched from this session cannot be influenced after
it starts.

`task-orchestrator` dispatches a subagent as a one-shot CLI child
(`pi --mode json -p "<task>"`) inside a Pueue task. Print mode runs the
prompt to completion, writes the final answer to stdout, and exits. There is
no channel on which anything could arrive while the agent is thinking.

From a user's perspective this produces three concrete failures:

1. **Wasted work cannot be redirected.** A `scout` that has been sent down the
   wrong path keeps going down it. The only options are to kill it and lose
   the work, or to let it finish and pay for a result the user already knows
   is wrong.
2. **Knowledge that arrives mid-run cannot be used.** When the user learns
   something new while the agent works — a failing test name, a file that
   turns out to be the real culprit, a constraint discovered in another
   terminal — that information cannot be given to the running agent. It can
   only be used on the next run.
3. **Sequenced instructions cannot be expressed.** "Do X, then when you are
   done, also do Y" is not expressible. The follow-up has to be a separate
   dispatch, and the second dispatch re-reads the world instead of continuing
   the first one's context.

The underlying reason is not a missing feature in the glue. Pi's
`AgentSession` already has exactly the two delivery lanes needed —
`steer()` (delivered at the next turn boundary, before the next model call)
and `followUp()` (delivered only when the agent has no more tool calls) — and
both are usable from any host that holds a live session. The one-shot print
mode simply cannot reach them, because it never holds a session beyond the
first prompt.

Note the asymmetry that makes this worth fixing rather than accepting: the
**TUI** can do this today. A user in an interactive session can press Enter
while the agent works and the message lands at the next turn boundary. The
headless path — which is where long runs actually live — cannot. The
capability exists in the product and is missing from one mode of it.

## Solution

Give a running background subagent two message lanes, delivered to the
child over a durable control channel, and expose them to the caller as two
tool actions.

**The mechanism.** Pueue keeps owning everything it owns today: process
lifetime, the queue, the dependency graph, the log file, the restart
semantics. What changes is one thing — the **child command**. Instead of
`pi --mode json -p "<task>"`, the child becomes *our runner*: a small
process that creates a live Pi session through the SDK, prompts it once,
writes the same JSON event stream to stdout that `pi --mode json` writes,
and watches a **control inbox directory** for requests. A request for
mid-run delivery is applied with `session.steer()`; a request for
after-the-run delivery is applied with `session.followUp()`.

**The transport.** The control channel is an **atomic file inbox**, not a
pipe and not RPC. The parent writes a request file (temp file, then
`rename()` into place) into a directory the child watches; the child consumes
it, applies it to the live session, and records the outcome. Files were
chosen over pipes for three reasons: they survive a parent `/reload` or
crash (the request is still on disk when the child picks it up), they need
no long-lived socket to survive between two independent processes, and they
are platform-independent — the same reason the `pi-subagents` project
abandoned `SIGUSR2`-based interrupts, which Windows cannot deliver across
processes.

**The user surface.** One new tool action on the existing `subagent` tool:
`action: "inbox"` is the single control-channel surface, with an `op`
parameter selecting the operation. `op: "steer"` delivers a message to a
running subagent's next turn boundary; `op: "followup"` delivers a message
to be processed after its current work finishes; `op: "read"` (the
default) reports the inbox state; `op: "close"` closes the inbox. All
report the delivery disposition, so the caller knows whether the message
was queued or actually accepted.

**What stays the same.** The child still writes a JSON event stream to
stdout. The activity pane, the error row, the `<subagent-result>` block and
the log-window sizing all keep working against the same bytes, because the
runner reproduces Pi's own event projection rather than inventing a format.

## User Stories

1. As a user with a running subagent, I want to send it a correcting instruction mid-run, so that it stops pursuing the wrong approach before it finishes.
2. As a user with a running subagent, I want to add information it does not have (a test name, a file path, a constraint), so that it can use that information in the turn it is about to take.
3. As a user whose subagent is about to finish, I want to queue a follow-up message for after it finishes, so that "do X, then also do Y" is one dispatch rather than two.
4. As a user, I want the queued follow-up to run in the same subagent context, so that the second half of my request can build on the first half's findings.
5. As a user, I want to see whether my steering message was *queued* or *delivered*, so that I know whether it will still take effect.
6. As a user, I want a rejected steering message (bad model, unauthenticated child, invalid request) to fail loudly with the reason, so that I do not assume a correction landed when it did not.
7. As a user, I want to steer a subagent I spawned in an earlier session, so that a long-running investigation is still reachable after a `/reload`.
8. As a user, I want a queued follow-up to survive a `/reload` of the parent session, so that my instruction is not lost because I restarted the UI.
9. As a user, I want to list the pending steer and follow-up messages of a running subagent, so that I can see what the agent is about to be told.
10. As a user, I want to cancel a queued message before it is delivered, so that a mistaken instruction does not fire later.
11. As a user, I want the activity pane to keep showing the subagent's tool calls and prose in the same format as today, so that steering does not cost me observability.
12. As a user, I want the completion notification to still carry the subagent's final answer, so that a steered run reports its result the same way an unsteered one does.
13. As a user, I want a steered subagent to still report a failure the same way an unsteered one does, so that the error row and exit code remain trustworthy.
14. As a user, I want the run's activity view to reflect the messages I injected, so that I can see when my steering landed relative to the agent's tool calls.
15. As a user, I want two steer messages to arrive in the order I sent them, so that a sequence of corrections reads as a sequence.
16. As a user, I want a steer message to take effect at a turn boundary rather than in the middle of a tool call, so that I never corrupt a half-finished operation.
17. As a user, I want a queued follow-up to wait until the agent has no more tool calls, so that it does not race the work it depends on.
18. As a user, I want a follow-up to be delivered even if the agent had nothing left to do, so that "then also do Y" fires after "do X" finishes.
19. As a user, I want an empty steering message rejected at the boundary, so that a blank instruction never silently becomes a turn.
20. As a user, I want an oversized steering message rejected with the limit stated, so that a runaway paste fails fast instead of corrupting the request.
21. As a user, I want the number of queued follow-ups bounded, so that a misbehaving caller cannot fill the child's inbox without limit.
22. As a user, I want a steering request written while the child is between the last turn and its exit to be answered deterministically (accepted or explicitly refused), so that the race at the end of a run is not silent.
23. As a user, I want to steer a subagent running in an isolated worktree, so that the correction lands in the same checkout the agent is editing.
24. As a user, I want to steer a subagent dispatched with a forked session (the `/subtask` path), so that the fork's context is preserved through the correction.
25. As a user, I want a steering action on a task that is not a subagent to be refused with a clear reason, so that I do not think a shell job took a model turn.
26. As a user, I want a steering action on a task that has already finished to report that fact, so that I do not believe a dead agent received my message.
27. As a user, I want the queue policy (all-at-once vs one-at-a-time) to be settable per subagent, so that five queued follow-ups do not land in one turn.
28. As a user, I want the subagent's own tool set and model unchanged by the presence of the control channel, so that steering does not alter what the agent can do.
29. As a user, I want the child's stdout to stay a clean JSON event stream, so that the existing log parsers and the activity pane keep working.
30. As a user, I want the child's exit code to stay meaningful (0 on success, non-zero on failure), so that Pueue's task state still tells me whether it worked.
31. As a user, I want a steer request to be delivered exactly once (not re-applied on a retry or a restart), so that the agent does not act on the same correction twice.
32. As a user, I want the request to be visible in the child's log (as a line, not raw JSON), so that I can see when my instruction was accepted.
33. As a user, I want to be able to inspect a subagent's pending messages without sending anything, so that I can check state before acting.
34. As a user, I want the control inbox to be per-subagent, so that two concurrent subagents cannot receive each other's messages.
35. As a user, I want the control inbox cleaned up when the subagent finishes, so that the filesystem does not accumulate per-run directories.
36. As a user, I want the subagent's transcript and session file written as before, so that resume and export keep working.
37. As a user, I want a background subagent to still be killable and restartable through the existing `bg_task` actions, so that steering does not introduce a second lifecycle.
38. As a user, I want the whole feature to work without any configuration step, so that I do not have to enable a switch before steering works.
39. As a user, I want the feature to need no settings.json change, so that it works the same in every project and container.
40. As a user, I want a steering failure to be visible in the parent session's footer or a notification, so that a request that never landed is not silent.
41. As a user, I want the two lanes to have separate policies (a steer interrupts, a follow-up waits), so that "correct it now" and "and then also do this" stay distinguishable.
42. As a user, I want a steer message to be delivered before the next model call rather than after it, so that the correction actually changes the next step.
43. As a user, I want the runner to drain its inbox at exit so that a message written in the final moments is either applied or explicitly reported as undelivered, so that I never have to guess.
44. As a user, I want a subagent to be steerable even when it was dispatched by another extension or by a chain link, so that the capability is a property of the subagent, not of one dispatch path.
45. As a user, I want the total cost of a steered run to be reported the same way as an unsteered run, so that steering does not distort the usage numbers.
46. As a developer of this extension, I want the control-inbox protocol to have one implementation with one owner, so that two files cannot disagree about the request format.
47. As a developer of this extension, I want the SDK surface of the change confined and recorded, so that the Pi-SDK seam budget stays honest.
48. As a developer of this extension, I want the child runner to be scriptable in tests without a real model, so that delivery semantics are testable cheaply.
49. As a developer of this extension, I want the existing log-parsing tests to keep passing unchanged, so that the format-compatibility claim is enforced by the suite rather than by assertion.
50. As a user, I want steering to work for a subagent that is currently blocked on a long tool call, so that the correction waits for the boundary instead of being lost.
51. As a user, I want a steer request I issue right after dispatch to reach the subagent even if the subagent has not started yet, so that the correction is never lost to a startup race.

## Implementation Decisions

### The child is a runner, not a CLI invocation

- Pueue keeps owning process lifetime, the queue, the dependency graph, the
  log file, restart semantics and the `pueue wait` completion signal. The
  dispatch path changes in exactly one place: the command that Pueue runs.
- The new child is a **runner process** that calls Pi's SDK
  `createAgentSession(...)`, prompts it once with the task, and then runs a
  control-watch loop. The runner is invoked by the same `getPiInvocation` /
  `buildPueueShellCommand` path that today builds `pi --mode json -p`, so
  the PTY wrapper (needed because Node block-buffers stdout on a pipe) is
  preserved unchanged.
- The runner is a **new process**, not a new in-process path. The extension
  host may reload at any moment; a separate process survives that, and the
  file inbox is what makes it reachable afterwards.
- The runner is **not** `pi --mode rpc`. Rationale, in full: Pueue does not
  own a stdin pipe for a task it runs, so the parent would have to hold the
  child's stdin open across the entire run and across parent reloads; RPC
  responses interleave with events and require correlation-id bookkeeping;
  and the child's stdout would become the RPC protocol rather than the
  model's event stream, breaking the three log readers that the activity
  pane and the completion notification depend on. Both surveyed
  `pi-subagents` projects reach the same conclusion — neither uses RPC mode
  for children.

### The control channel is an atomic file inbox

- One inbox directory **per subagent run**, under the extension's single tmp
  root: `<bgTasksTmpDir()>/agent-<sessionHash>-<numericId>.inbox/`. The
  tmp root is the same one that already holds the pending blobs, the
  settled outbox, the vanish tombstones, the group lock and the prompt
  directories, so the inbox inherits that root's ownership checks (`0700`,
  uid verification, symlink rejection) instead of introducing a second
  place to secure.
- The **path is minted by the parent and injected into the child**, not
  derived independently by both sides. Pueue 4.0.4 injects `PUEUE_GROUP`
  and `PUEUE_WORKER_ID` into a task's environment but **not** the task id
  (verified against a live daemon), so a runner cannot derive its own
  inbox path. The parent holds the numeric id the moment `--print-task-id`
  returns it, so the parent computes the path and passes it to the child
  through the task environment:
  - dispatch adds the task as `--stashed` and reads its numeric id;
  - dispatch runs `pueue env set <id> PI_AGENT_INBOX <path>`;
  - dispatch records the path on the dispatch blob, so the parent never
    re-derives it later;
  - dispatch starts the task, and the runner reads `PI_AGENT_INBOX`.
- The `env set` step happens **between the add and the start**, which is
  where the existing dispatch already has a Stashed window (the tree is
  created while the task is Stashed, then the task is started). The
  injection adds no new state machine and no new window.
- The env var reaches the child **through the existing `script -q -c` PTY
  wrapper** unchanged (verified), so the shell-command builder needs no
  change to carry it.
- The runner **refuses to start without `PI_AGENT_INBOX`**. It never
  invents a path, never falls back to a default, and never starts
  unsteerable. A missing variable is a hard failure with a stated
  reason, and the dispatch that produced it is rolled back.
- Requests are written **atomically**: a uniquely-named temp file in the
  same directory, then `rename()` into the final location. A reader never
  observes a partial file.
- The runner **watches** the inbox with native file watching where
  available and falls back to interval polling when watching is
  unavailable or fails. A slow safety poll runs in addition to the fast
  watcher, so a missed event is still picked up.
- The inbox has **separate directories per request kind** (`steer`,
  `follow-up`), so a request is never ambiguous about its lane, and so that a
  follow-up can never be mistaken for a correction.
- There is **no `stop` lane**. Stopping a run is already a daemon
  operation (`pueue kill`), and the `closed` marker already makes the
  runner's shutdown state authoritative. A third lane would duplicate a
  capability that exists and works, and would add a delivery path with no
  second implementation to justify it.
- Requests carry a **timestamp and an id**, so ordering is deterministic
  (timestamp, then id) and so a request is applied at most once.
- The inbox is **closed explicitly** when the child is shutting down: a
  marker file makes the closed state authoritative, so a request written
  into the race at exit is *refused with a reason* rather than silently
  dropped. The parent surfaces that refusal.
- The inbox directory is **removed** when the run finishes. Cleanup is
  best-effort: a leftover directory is inert, and a failed cleanup must
  never block the completion notification.

### Request payloads are validated at the boundary

- A request is a typed record with a **declared message kind** (`steer` or
  `follow-up`), a **non-empty message**, a **bounded message size**, an
  **id**, and a **timestamp**.
- Empty messages, oversized messages, malformed ids, unknown kinds and
  non-object payloads are **rejected at the boundary** and never reach the
  session. A rejected request produces a distinct, reportable outcome from
  a rejected *delivery*.
- The number of **pending follow-ups is bounded**, and the bound is
  reported to the caller when exceeded.
- Every request is **untrusted data**: the message body reaches a model as
  user input, so it is stripped of terminal escapes and never interpreted
  as an instruction to the extension itself.

### Delivery uses Pi's native lanes, and reports the disposition

- A mid-run request is applied with the session's **steer** operation, so
  delivery happens after the current assistant turn finishes its tool calls
  and **before the next model call**. A queued follow-up request is applied
  with the session's **follow-up** operation, so it is delivered only when
  the agent has no more tool calls and no pending steering messages.
- Both operations are awaited, so a **rejection is observable**: a request
  that the session refused is reported as refused, with the reason. There is
  no fire-and-forget path.
- The **disposition** distinguishes "the message is queued and will be
  delivered at the next boundary" from "the message was handled
  immediately". The parent reports it.
- The **queue policy** (deliver all pending messages at the boundary, or
  one at a time) is settable per subagent, and both lanes have independent
  policies.
- The child's **session events are subscribed** so that a queue-state change
  is observable and so that the injected messages are visible in the child's
  own log as a recognisable line rather than as opaque bytes.

### The child's log stays byte-compatible

- The runner writes **the same JSON event stream** that `pi --mode json`
  writes, for the events the extension's log readers actually consume.
- **The projection is not importable, and does not need to be.** Pi's
  `toJsonEvent` is not exported from the package root, and the package's
  `exports` map exposes only `.` and `./rpc-entry`, so
  `./modes/json-event.js` cannot be imported under this extension's own
  package contract (the host packages are peer dependencies, and reaching
  into their `dist/` would break the SDK seam gate). The runner therefore
  does not import the projection.
- **What the projection actually changes is narrow.** It rewrites
  `message_update` only — dropping the `partial` field — and passes every
  other event through unchanged. That was verified directly against the
  installed package.
- **The three log readers consume only `tool_execution_start` and
  `message_end`**, and both of those pass through the projection
  byte-identically. `message_update` is never read by any of them.
- So the compatibility requirement is precisely: **the runner emits
  `tool_execution_start` and `message_end` in exactly the shape the current
  child emits**, and either omits `message_update` or emits it with the
  `partial` field dropped. This is a small, testable contract — a shape
  assertion, not a byte-for-byte reimplementation of a private function.
- Consequently the three existing log readers — the activity parser, the
  error reader, and the final-answer extractor — keep working **unchanged**,
  and the existing tests that pin them keep passing unchanged. That
  unchanged-suite property is the evidence for the compatibility claim, not
  a comment.
- The runner **flushes** its output. The existing PTY wrapper already
  addresses the block-buffering problem; the runner must not introduce a
  second buffering layer.
- The injected steering messages are recorded in the child's log as
  human-readable lines, not as raw JSON, so the log stays readable and the
  activity pane is unaffected.

### The user surface is tool actions first

- The **tool actions** are the first surface: a `steer` action and a
  `queue` action on the subagent tool. The TUI keybindings are a **separate,
  later** piece of work, matching how this extension has sequenced its
  surfaces before.
- The actions take the subagent's task id and the message. They report the
  outcome: queued, delivered, refused with a reason, or the task is not a
  steerable subagent / is no longer running.
- A **status action for pending messages** is included: the caller can read
  the pending steer and follow-up lists without sending anything.
- A **cancel action** for a pending message is included.
- The feature is **always on**: every dispatched background subagent runs
  through the runner, so its control inbox is live. There is no
  settings.json switch and no opt-in step.
- The capability is a property of the **subagent**, not of one dispatch
  path: a subagent dispatched from a chain link or by another extension is
  steerable on the same terms.

### SDK seam and the ADR-0001 budget

- This change **adds SDK touch**, which the ADR-0001 budget (SDK confined to
  three files) does not currently allow. The budget is therefore
  **explicitly amended** by a new ADR rather than quietly exceeded. The
  amendment records: which files now touch the SDK, why the runner must
  (a child process cannot share the parent's session objects), and what the
  ratchet is after the change.
- The SDK surface stays **narrow and mechanical**: create a session, prompt
  it, call two delivery methods, subscribe to events, dispose. No
  rendering, no delivery, no daemon logic moves into the runner.
- The **control-channel protocol has exactly one owner**: one module
  defines the request shape, the validation, the atomic write, and the
  consumption. The parent side and the child side are the same protocol
  viewed from two ends, and they cannot drift because there is one
  definition.
- The **delivery/ordering semantics stay in Pi**, not in our code. We do not
  reimplement turn boundaries or queue policy; we call the session.

### Concurrency and isolation

- One inbox **per subagent run**, so concurrent subagents cannot receive
  each other's messages.
- A steering request names **one** target. Addressing several targets at
  once is not offered: the failure mode of a mis-addressed multi-target
  request is much worse than the inconvenience of two requests.
- A subagent running in an **isolated worktree** is steerable, and the
  correction lands in the same checkout the agent is editing.
- A subagent dispatched with a **forked session** is steerable, and the
  fork's context is preserved through the correction.

### Failure and recovery

- A request written to a **closed or missing inbox** is refused with a
  reason, and the refusal is reported. Silence is never the outcome.
- A **failed inbox injection** (`pueue env set` fails, or the task reaches
  the runner without `PI_AGENT_INBOX`) is a hard failure, not a degraded
  mode. The runner refuses to start, the dispatch reports the reason, and
  the task is killed and rolled back so that no unsteerable child is left
  running. Steering that silently does not work is worse than a visible
  dispatch failure.
- A child that **dies mid-run** leaves its inbox on disk. The parent can
  still read it for diagnosis; the requests are inert.
- A **restart** of a failed task re-runs the child from scratch, and the
  inbox is recreated empty. A request is never re-applied across a
  restart, because the request id is consumed exactly once.
- A request that the session **rejected** (for example the child has no
  model or no credentials) is reported as refused with the reason, and the
  failure is visible in the parent session — as a notification or a footer
  marker — not swallowed.
- The child's **exit code** stays meaningful: zero on success, non-zero on
  failure. Pueue's task state continues to describe the outcome.

### Cost and usage accounting

- A steered run reports **usage the same way** an unsteered run does. The
  injected messages are ordinary user messages in the child's session, so
  the child's own accounting already covers them; the parent does not
  double-count them.

## Testing Decisions

### What makes a good test here

Test the **observable behaviour** of the control channel and the dispatch
surface, not the internal structure of the runner. Concretely: given a
request written into an inbox and a session double, the runner applies the
right lane operation with the right text, exactly once; given an invalid
request, the request is refused and the reason is reported; given a request
written after the inbox closed, the request is refused rather than dropped.

### The seam

One seam, at the highest point available: **the control-inbox protocol**,
tested with a fake session. The fake session records the calls it receives
(`steer`, `followUp`, `prompt`) and can be made to reject, to report a
disposition, or to stay running. The fake is the second adapter for the
session seam, which is what makes the seam real under this extension's
own deletion test.

The runner's event-stream output is tested separately against Pi's own
event projection: given the same session events, the runner's stdout bytes
must equal what JSON mode produces. That is a **contract test against the
host package**, not a snapshot.

### Modules tested

- The control-channel module: request validation (empty message, oversized
  message, bad id, unknown kind, non-object payload), atomic write, ordered
  consumption, exactly-once application, closed-inbox refusal.
- The runner's inbox-watch loop, against a fake session: a steer request
  produces a steer call; a follow-up request produces a follow-up call; a
  rejected call is reported as refused; requests are consumed in
  (timestamp, id) order; the runner drains the inbox at exit.
- The dispatch surface: the `steer` and `queue` actions reach the right
  inbox for the right task; a non-subagent task is refused with a reason; a
  finished task is reported as no longer running; the status action reports
  the pending lists.
- **The existing log-parsing tests unchanged.** The activity parser, the
  error reader and the final-answer extractor keep their current tests, and
  those tests are the evidence that the log format did not change.

### Prior art in this codebase

- The **delivery** tests already pin the reload/restart recovery cases and
  the "output-block selection" cases; the inbox's survival-across-reload
  property is tested in the same shape.
- The **dispatch** tests already pin the label grammar and the receipt
  shape; the new actions' receipts follow the same shape.
- The **notification-format** tests already pin the `<subagent-result>`
  block and the trust note; a steered run's notification is asserted
  against the same tests.
- The **task-backend** tests already distinguish a subagent task's log
  window from a shell task's; that distinction must keep holding.

### What is not unit-tested

- The runner's real behaviour against a real model. That is a live
  verification, run by hand against a real subagent, and recorded as such.
- The exact equivalence of our event stream to `pi --mode json`'s byte for
  byte is a contract test against the host package, plus one live
  comparison on a real run.
- Pueue's own behaviour. It is the daemon; we do not test it.

## Out of Scope

- **Steering shell background tasks.** A build, a test suite and a dev
  server have no model turn to steer. The actions refuse these tasks with a
  clear reason.
- **`pi --mode rpc` as the child transport.** Rejected on the merits; see
  the implementation decisions.
- **TUI keybindings** for steering and queuing. A separate, later piece of
  work; the tool actions come first.
- **Adopting `pi-subagents` or `@tintinweb/pi-subagents` wholesale.** They
  overlap this extension's own subagent tool, their concurrency models
  conflict with Pueue's, and they are a much larger surface to take on.
  Their patterns — a file-or-bus control channel, disposition envelopes,
  graceful wrap-up — are adopted; their code is not.
- **Multiple steering targets in one request.** One request, one target.
- **Sending images** with a steering message. Text only in this pass.
- **A user-facing queue editor.** The status and cancel actions are the
  surface; a visual queue editor is later work.
- **Changing the two existing delivery lanes of the parent session.** The
  parent's own steer/follow-up behaviour is Pi-core and untouched.
- **Durable (reboot-surviving) queued follow-ups.** The inbox lives in the
  volatile tmp root, matching the durability class of the existing delivery
  outbox (`pending-<hash>.json` and `settled-<hash>.json` are volatile too).
  A reboot therefore loses queued follow-ups the same way it loses pending
  delivery notifications today. This is a deliberate trade-off, not an
  oversight: a durable queue would need a second state root, a second
  ownership check and a GC pass, and it would break the extension's one-tmp-
  root invariant. Revisit only if a user reports losing a queued follow-up
  to a reboot.
- **A durable inbox.** The same reasoning and the same trade-off, applied to
  the whole inbox rather than only the queue lane.

## Further Notes

- The research note that this spec is built on is
  `extensions/task-orchestrator/docs/research/subagent-control-channel.md`.
  It records the primary sources: Pi's `AgentSession` type documentation for
  the two lanes, Pi's RPC command list, the RPC-mode and print-mode
  implementations, the control-channel implementation of the `pi-subagents`
  project (including why it abandoned signal-based interrupts), the event-bus
  RPC of the other project, and this extension's own log-format dependency.
- **A finding from the live daemon that changes the design.** Pueue 4.0.4
  injects `PUEUE_GROUP` and `PUEUE_WORKER_ID` into a task's environment but
  **not** the task id (verified live). A runner therefore cannot derive its
  own inbox path, and the "deterministic path derived from the task id"
  design this spec originally described is not implementable. The spec now
  mints the path in the parent and injects it with `pueue env set` between
  the `add --stashed` and the `start`; the injection was also verified to
  reach the child through the `script -q -c` PTY wrapper unchanged. The
  `env set` mechanism is a fact about the installed Pueue version, so the
  implementation should re-verify it against the daemon it runs against
  rather than assume it.
- **An open question the tickets should settle.** Resolved in this revision:
  the inbox has **no `stop` lane**. Pueue already offers `pueue kill`, and
  the `closed` marker already makes shutdown authoritative, so a third lane
  would duplicate a working capability rather than extend it.
- **A second finding from the installed package.** `toJsonEvent` is not
  exported from the package root and the `exports` map does not expose
  `./modes/json-event.js`, so the spec's original "supported import from
  the package" was not implementable. The requirement has been narrowed to
  the two events the log readers consume, both of which the projection
  leaves unchanged (verified directly against the installed package). The
  implementation should assert the shape of those two events rather than
  attempt to reproduce a private projection.
- **A known cost.** The inbox injection adds a second daemon round-trip
  (`pueue env set`) to the subagent dispatch path, which already performs
  several. It slots into an existing Stashed window rather than opening a
  new one, but it is a real addition to dispatch latency and is recorded
  here rather than left to be discovered during implementation.
- **Five questions the research did not settle**, each of which the
  implementation must answer with evidence rather than assumption:
  1. Does a session created through the SDK produce exactly the event
     projection that JSON mode produces? (Verifiable against the host
     package; must be proven.)
  2. Does a follow-up delivered after the run end start a new turn, and how
     long may that turn run? (Not stated in the type documentation; observe
     on a real run.)
  3. Does a parent `/reload` affect a child runner? (The file inbox suggests
     not; the parent's *delivery* of the child's result is a separate path
     that already has reload-loss handling.)
  4. What do the two delivery methods do when the child has no model or no
     credentials? (Unstated; the failure must be reported, not swallowed.)
  5. What is the window between "the child exits" and "Pueue records the
     exit", and what happens to a request written in it? (Handled by the
     closed-inbox marker and the exit drain; the exact behaviour must be
     observed.)
- **The log format is the real risk in this change, not the steering.** The
  activity pane, the error row and the completion body all parse the
  child's stdout today. The spec's central design choice — reproduce Pi's
  event projection rather than invent a format — is what keeps that risk
  near zero, and the unchanged test suite is the evidence.
- **Sequence.** The work splits into: (1) the control-channel module and its
  tests; (2) the runner and its contract test against the host package; (3)
  the dispatch actions and their tests; (4) the live verification. Step 2 is
  the one that can invalidate the design, so it comes early, and the
  decision to keep the log format is confirmed there before step 3 builds
  on it.
- The SDK-budget amendment this spec requires should land as a new ADR
  alongside the implementation, not after it.

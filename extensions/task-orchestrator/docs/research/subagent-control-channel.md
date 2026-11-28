# Research: steering and message queuing for background subagents

Status: research (not a build proposal). Date: 2026-11-10.
Question: can a running background subagent be steered mid-run, and can it
receive messages queued for after the run ends — and if so, through what
mechanism?

Versions checked: `@earendil-works/pi-coding-agent` 1.5.1, `pueue` 4.0.4,
`@tintinweb/pi-subagents` (master, 1.4k stars), `pi-subagents`
(nicobailon, 0.87.0).

---

## 1. The current arrangement

`task-orchestrator` dispatches a background subagent as a **shell command in a
Pueue task**:

```ts
// subagents/subagent.ts:782 (background) and :549 (foreground/inline)
const args: string[] = ["--mode", "json", "-p", ...subtaskSessionArgs(options?.sessionFile)];
```

Three facts follow from that one line:

1. **`-p` is print mode.** `dist/modes/print-mode.ts` runs the initial prompt
   with `await session.prompt(...)`, writes the final assistant text to
   stdout, and returns. There is no stdin listener and no lifecycle that
   outlives the prompt. A single shot.
2. **`--mode json` is only an output projection.** `dist/modes/print-mode.ts`
   subscribes to session events and writes `JSON.stringify(toJsonEvent(event))`
   per line. It is the same run as `-p`; JSON mode changes the *wire format*,
   not the *lifetime*.
3. **Pueue owns the process lifetime.** The pueue task stays `Running` until
   the child exits, and its log file is the child's stdout.

### The consequence

Because the child is a one-shot CLI, there is no channel on which a message
could arrive mid-run. This is not a gap in our glue; it is the CLI's shape.

---

## 2. What Pi's core already provides

`AgentSession` has two native delivery lanes, independent of any CLI mode
(`dist/core/agent-session.d.ts`):

| Method | Contract |
|---|---|
| `steer(text, images?, options?)` | *"Queue a steering message while the agent is running. Delivered after the current assistant turn finishes executing its tool calls, before the next LLM call."* Returns `QueuedInputDisposition` = `"handled" \| "queued"`. |
| `followUp(text, images?, options?)` | *"Queue a follow-up message to be processed after the agent finishes. Delivered only when agent has no more tool calls or steering messages."* |

Both are `async`, so the rejection path is observable: a `steer()` that throws
has not been queued. `session.pendingMessageCount`, `getSteeringMessages()`,
`getFollowUpMessages()` and the `queue_update` session event
(`{ type: "queue_update", steering, followUp }`) expose the queue state.

`clearQueue()` returns `{ steering, followUp }`. `steeringMode` /
`followUpMode` are `"all" | "one-at-a-time"`.

**The lanes are Pi-core behaviour, not print-mode behaviour.** Any host that
holds a live `AgentSession` — the TUI, the RPC mode, or our own runner — can
use them.

---

## 3. Pi's own headless answer: RPC mode

`pi --mode rpc` is a JSON-lines protocol over stdin/stdout
(`dist/modes/rpc/rpc-types.ts`). It exposes the lanes directly:

```jsonc
{"id": "1", "type": "prompt", "message": "..."}                  // start
{"id": "2", "type": "steer", "message": "..."}                    // mid-run interrupt
{"id": "3", "type": "follow_up", "message": "..."}               // after the run
{"id": "4", "type": "clear_queue"}                               // drop both lanes
{"id": "5", "type": "set_steering_mode", "mode": "all"}          // lane policy
{"id": "6", "type": "set_follow_up_mode", "mode": "one-at-a-time"}
{"id": "7", "type": "abort"}
```

Responses carry a `disposition` so the caller can tell "queued" from
"handled" (a slash command that ran instead). `get_state` reports
`pendingMessageCount`, `steeringMode`, `followUpMode`, `isStreaming`.

Pi ships a typed client (`RpcClient`, exported from the package root) with
`.prompt()`, `.steer()`, `.followUp()`, `.clearQueue()`, `.onEvent()`.

### Why we should not use it here

Pueue is a **log-capturing** process manager. It starts a command with a
redirected stdout/stderr, records the exit code, and exposes `pueue log`.
It has no concept of a long-lived bidirectional stdin pipe on a task it
owns.

Driving `pi --mode rpc` from inside a Pueue task would mean:

- the extension must hold the child's stdin pipe open across the whole run,
  across `/reload`, across a parent-session crash;
- request/response correlation ids must be tracked, since RPC is
  asynchronous and responses interleave with events;
- the pueue log would contain the RPC protocol, not the model's JSON event
  stream — which is precisely what `delivery/subagent-output.ts` and
  `ui/overlay-details.ts` parse today for the activity view, the error row,
  and the final answer.

That last point is the decisive one: **the log format is a live dependency**,
not an implementation detail.

---

## 4. What the two `pi-subagents` projects do

Neither uses `pi --mode rpc` for children. Both use **in-process
`AgentSession` objects** plus a **file-based control channel** for the
detached case.

### 4a. `pi-subagents` (nicobailon, 0.87.0)

- Foreground children: `AgentSession` created inside the parent process
  (`src/runs/shared/child-session.ts`); steering is a direct method call.
- Background children: a **detached runner process** that creates the
  session in-process (`src/runs/background/subagent-runner.ts`).
- Cross-process control: `src/runs/background/control-channel.ts` — an
  **atomic-file inbox** under the run directory:

  ```text
  <runDir>/control/
    interrupt.json          # interrupt
    timeout.json            # timeout
    stop.json, stop-requests/     # stop
    steer-requests/*.json   # steer
    revival-briefs/*.json   # follow-up
    command-requests/*.json # status / yield / cancel
  ```

  The parent writes `*.tmp` then `rename()`s into the target directory
  (atomic on POSIX and Windows). The runner watches with `fs.watch` plus a
  5-second safety poll, and falls back to interval polling when native
  watching is unavailable or fails.

- The request payload is typed and validated before it is trusted:

  ```ts
  export type SteerDeliveryMode = "steer" | "follow_up" | "auto";
  export interface SteerRequest {
      type: "steer"; id: string; ts: number; message: string;
      mode?: SteerDeliveryMode;
      targetIndex?: number; targetIndexes?: number[];
      source?: string;
  }
  ```

  Limits are enforced at the boundary: empty message rejected, 128 KiB
  message cap, at most 20 queued follow-ups, request ids validated by
  pattern.

- The runner applies the request to the live session:

  ```ts
  if (followUp) await created.followUp(text);
  else          await created.steer(text);
  ```

  and reports back `delivered` vs `queued`.

- The file-based inbox exists for a concrete reason, recorded in the module
  header: the earlier implementation delivered the interrupt with
  `process.kill(pid, SIGUSR2|SIGBREAK)`, which **Windows cannot deliver
  across processes** (`ENOSYS`), leaving async runs uninterruptible there.
  The file inbox is authoritative and platform-independent.

- Delivery status is observable: `subagents:steered` fires for a *queued*
  steer as well as a delivered one.

### 4b. `@tintinweb/pi-subagents` (Claude Code-compatible)

Different architecture, same outcome — and it also does **not** use
`pi --mode rpc` for children.

- Children are `AgentSession` objects owned by an `AgentManager`
  (`src/agent-runner.ts`).
- Steering is exposed to the model as a tool (`steer_subagent`) and to the
  user as a viewer action; a queued steer is delivered at the child's next
  turn boundary.
- Cross-extension control uses the **Pi event bus**, not a pipe:

  ```ts
  pi.events.emit("subagents:rpc:steer", { requestId, agentId, message });
  pi.events.emit("subagents:rpc:stop",  { requestId, agentId });
  pi.events.emit("subagents:rpc:spawn", { requestId, type, prompt, options });
  ```

  Replies arrive on a per-`requestId` channel:
  `{ success: true, data }` or `{ success: false, error }`. A `ping`
  handshake reports the protocol version, and `subagents:ready` announces
  that handlers are armed.

- Its **graceful max-turns** feature is worth copying in spirit: at
  `max_turns` the extension steers *"Wrap up immediately — provide your
  final answer now."*, allows a grace period, and hard-aborts only after
  that.

- It distinguishes two concurrency pools on purpose: background agents take
  a slot from `maxConcurrent` (default 10) and **queue** when it is full;
  foreground agents do not, because a blocked foreground agent is already
  serialising the parent.

### The transferable pattern

Both projects agree on the shape:

| Concern | Mechanism |
|---|---|
| Child execution | In-process `AgentSession`, never a `-p` CLI child |
| Cross-process control | A file inbox (nicobailon) or the Pi event bus (tintinweb) |
| Delivery lanes | Pi's native `steer()` / `followUp()` |
| Delivery observation | A `disposition`/`success` envelope, never fire-and-forget |
| Steer timing | Next turn boundary, not mid-tool-call |

Neither reaches for `pi --mode rpc` as a child transport.

---

## 5. Why the log format is the real blast radius

Our log parsing is not incidental. `delivery/subagent-output.ts` walks the
child's log as a JSON event stream and owns three readers:

- `extractLogActivity` — turns `tool_execution_start` records into `→` rows
  and `message_end` assistant text into prose blocks. It reads
  `record.toolName` and `record.args` (the `pi-agent-core` event shape).
- `extractLogError` — finds the last `message_end` whose `stopReason` is
  `error` or `aborted`.
- `extractSubagentFinalOutput` — concatenates assistant text from
  `message_end` records; this is the `<subagent-result>` block delivered to
  the parent.

Callers: `ui/overlay-details.ts` (the Details/activity pane) and
`delivery/notification-format.ts` (the completion notification body).

`backend/pueue-process.ts` also sizes the read window from this: a
subagent's log is an event stream in which complete tool calls are ~1.6% of
lines, so `SUBAGENT_LOG_LINES` is 400 rather than the shell default of 15.

**Any move away from `pi --mode json` changes the bytes those three readers
parse.** Two options:

- **(A) Keep the byte format.** Our runner emits the same JSON event
  shape Pi's JSON mode emits, so the log stays byte-compatible and all three
  readers keep working unchanged.
- **(B) Change the readers** to parse a new format, and update the window
  sizing, the activity rows, the error detection, and the result extraction.

(A) is strictly less work and keeps the "a subagent's log is its `pi --mode
json` event stream" invariant that `backend/pueue-process.ts` and
`delivery/subagent-output.ts` both document.

**The projection turned out to be narrower than the research assumed, and
not importable.** Two findings, both verified directly against the
installed package (1.5.1):

*Finding 1 — `toJsonEvent` is not importable.* The research assumed it was
"exported from the package root (`dist/modes/index.ts`)". It is not. The
package's `exports` map exposes only `.` and `./rpc-entry`:

```
$ node -e "const m=require('./index.js'); console.log('toJsonEvent' in m)"
false
$ import("@earendil-works/pi-coding-agent/modes/json-event.js")
ERR_PACKAGE_PATH_NOT_EXPORTED
```

The file exists at `dist/modes/json-event.js` and can be required by path,
but this extension's package contract forbids that: the host packages are
peer dependencies (`extensions/package.json`), and reaching into their
`dist/` would break the SDK seam gate. So the runner does not import the
projection — it does not need to.

*Finding 2 — the projection only rewrites `message_update`.* Everything
else passes through unchanged:

```
tool_execution_start unchanged: true
message_end unchanged: true
message_update projected: {"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text"}}
```

And the three log readers read **only** `tool_execution_start` and
`message_end` — `extractLogActivity` dispatches on exactly those two
types, and `extractLogError` and `extractSubagentFinalOutput` both read
`message_end`. `message_update` is never read.

So the compatibility requirement is precise and small: **the runner emits
`tool_execution_start` and `message_end` in the shape the current child
emits**, and either omits `message_update` or emits it with `partial`
dropped. That is a shape assertion in a test, not a reimplementation of a
private function.

Note also the PTY wrapper: `buildPueueShellCommand` wraps the command in
`script -q -c ... /dev/null` because Node block-buffers stdout on a pipe,
which would leave `pueue log` empty until exit. A runner that writes the
event stream to stdout inherits the same constraint and must keep the
`script` wrapper (or flush explicitly).

---

## 6. Alternatives considered

| Option | Verdict |
|---|---|
| `pi --mode rpc` as the Pueue child | Rejected. Pueue does not own a stdin pipe for a task; RPC responses interleave with events and need correlation; and the log would become the RPC protocol, breaking the three event-stream readers. |
| `pueue send <id> <input>` into the child's stdin | Rejected for now. `pueue send` exists and writes to the task's stdin, but `pi -p` never reads stdin, and a print-mode child has no reader to receive it. `plan.md` already records this as **DEFERRED**, with the gate *"Concrete stall-probe evidence: `\n` into a running task produces an output delta."* That gate is still unproven, and the mechanism would need a child that reads stdin anyway. |
| Adopt `@tintinweb/pi-subagents` wholesale | Rejected for this scope. It overlaps our own `subagent` tool, its concurrency model conflicts with Pueue's, and it is a large surface to take on. Its *patterns* (file/bus control channel, disposition envelopes, graceful wrap-up) are the reusable part. |
| Adopt `pi-subagents` (nicobailon) wholesale | Same verdict, plus it is a large package with its own Pueue-adjacent concepts. |
| **Keep Pueue; replace the `pi -p` child with an in-process runner + file control inbox** | **Recommended.** Preserves Pueue's process ownership and log capture; gains both delivery lanes; keeps the log format by matching the two events the log readers consume. |

---

## 7. The recommended shape, in one paragraph

Pueue keeps owning process lifetime, the log file, the queue, and the
dependency graph. What changes is the **child command**: instead of
`pi --mode json -p "<task>"`, it becomes **our runner** — a small script
that calls Pi's SDK `createAgentSession(...)`, prompts it once, writes the
same JSON event stream to stdout that `pi --mode json` writes, and watches a
**control inbox directory** for steer/follow-up/stop requests that it
applies to the live session via `session.steer()` / `session.followUp()`.
The parent extension gains two tool actions (`steer`, `queue`) that write
atomic request files into that directory. Because the requests are files,
they survive a parent `/reload` or crash: the request is still there when the
child picks it up.

### 7a. How the parent and the child agree on the inbox path

This was settled empirically against the installed daemon, and the answer
was not the obvious one.

**Pueue 4.0.4 does not tell the child its own task id.** A task's
environment carries `PUEUE_GROUP` and `PUEUE_WORKER_ID` and nothing else
that identifies the task:

```
$ pueue add --print-task-id --group probe-tmp-grp 'env | grep -i pueue'
984
$ pueue log 984
PUEUE_GROUP=probe-tmp-grp
PUEUE_WORKER_ID=0
```

So a runner **cannot** derive its own inbox path from its task id. Any
design where both sides independently derive the same path is not
implementable against this daemon.

**The working mechanism is environment injection into a specific task.**
Pueue's `env set` writes a variable into one task's environment, and it
applies to a task that has not started yet:

```
$ pueue add --stashed --print-task-id --group probe-tmp-grp 'echo $PI_AGENT_INBOX'
986
$ pueue env set 986 PI_AGENT_INBOX /tmp/pi-bg-tasks/agent-abc.inbox
Environment variable set.
$ pueue start 986
$ pueue log 986
INBOX=/tmp/pi-bg-tasks/agent-abc.inbox
```

The parent holds the numeric id the moment `--print-task-id` returns it, so
the parent mints the path and injects it. The `env set` call has to happen
while the task is still Stashed — which is exactly where the existing
dispatch already sits (it adds `--stashed`, creates the worktree, then
starts the task), so the injection fits into an existing window rather than
opening a new one.

The variable survives the `script -q -c` PTY wrapper that the extension uses
to force line-buffered stdout, so the shell-command builder needs no change:

```
$ PI_AGENT_INBOX=/tmp/x.inbox script -q -c 'echo IN=$PI_AGENT_INBOX' /dev/null
IN=/tmp/x.inbox
```

**Consequence for the design.** The parent owns the path outright, and
records it on the dispatch blob so that a later action reads the path rather
than re-deriving it. The runner refuses to start without the variable: it
never invents a path and never starts unsteerable, because a silently
non-functional steer is worse than a visible dispatch failure.

### 7b. Where the inbox lives, and what that costs

The inbox belongs under the extension's existing single tmp root,
`bgTasksTmpDir()` (`<tmpdir>/pi-bg-tasks/`), alongside the pending blobs, the
settled outbox, the vanish tombstones, the group lock and the prompt
directories. It therefore inherits that root's existing hardening — `0700`
mode, uid verification, symlink rejection — instead of introducing a second
location to secure.

The cost is durability. Everything in that root is volatile: a reboot takes
the pending delivery blobs and the settled outbox with it. The inbox is in
the same class, so a reboot loses queued follow-ups exactly as it loses
pending delivery notifications today. That is consistent with the existing
behaviour rather than a new gap, and a durable queue would need a second
state root, a second ownership check and a GC pass. The trade-off is
recorded rather than silently inherited.

---

## 8. Open questions this research did not settle

1. **Does `createAgentSession` produce the same event stream as
   `pi --mode json`?** Partly answered in §5: the requirement is narrowed
   to the two events the log readers consume (`tool_execution_start` and
   `message_end`), both of which the projection leaves unchanged, and the
   projection itself is not importable. What remains is a live comparison
   of the runner's emitted stream against the current child's, on a real
   run — still evidence, not assumption.
2. **Does a `followUp` delivered after the run end keep the process alive
   long enough to act on it?** `followUp` is documented as *"processed after
   the agent finishes"*. Whether the session then starts a new turn (and how
   long that turn may run) is not stated in the type docs and must be
   observed on a real run.
3. **Does `/reload` of the *parent* session affect a child runner?** A file
   inbox suggests not, but the parent's delivery of the child's *result* is
   a separate path that already has reload-loss handling.
4. **How do `steer` and `followUp` interact with a child that has no model
   or auth?** `prompt()` validates model and API key before sending; the
   steer/follow-up paths are documented to expand templates and to throw on
   extension commands, but their auth-failure behaviour is unstated.
5. **What is the window between "child exits" and "pueue records the exit"?**
   A steer request written in that window is lost unless the runner drains
   its inbox at exit. `nicobailon` handles this with an explicit
   "inbox closed" marker file; we would need the same.

### 8a. Answers from live verification (issue #102)

Each question was answered on a real run through the real dispatch path
(headless pi → `subagent` tool → pueue → runner) against
`magpie/group/router-coding`. Full write-up and evidence paths:
`extensions/.agents/skills/verify-task-orchestrator/references/research-answers-102.md`;
the acceptance-criteria table is in
`extensions/.agents/skills/verify-task-orchestrator/references/results-102.md`.
The raw session logs are not in the repo — they were produced at commit
`eaf14ff` and are readable with
`git show eaf14ff:extensions/task-orchestrator/verify-102/evidence/<file>`.
The re-runnable harness now lives in
`extensions/.agents/skills/verify-task-orchestrator/scripts/`.

1. **Same event stream? — Yes.** Runner child and plain `pi --mode json -p`
   child emit an identical top-level event-type set
   (`session, agent_start, turn_start, message_start, message_update,
   message_end, turn_end, agent_end, agent_settled`). Evidence:
   `evidence/runner-session-events.jsonl` vs `evidence/plainpi-events.jsonl`
   (set comparison identical).
2. **`followUp` after run end keeps the process alive? — Yes.** A follow-up
   queued while the run is live triggers a SECOND turn before exit via the
   runner's `agent.continue()` drain. Observed two turns in one process:
   `FIRST_ANSWER` then `SECOND_TURN_RAN`. Evidence:
   `evidence/q2-followup-end-session.out`.
3. **Parent `/reload` affects the child runner? — No.** The child is an
   independent pueue-owned OS process; `session_shutdown` returns early on
   `reason === "reload"` before `stopSessionTasks` (index.ts). Not observed
   on a live reload (headless `-p` has no reload); answer rests on the
   shutdown-handler code path + process isolation. Evidence:
   `research-answers.md` Q3.
4. **steer/followUp with no model/auth? — No crash, no hang.** A bad model
   surfaces as `message_end` `stopReason:"error"` (404), the process still
   exits 0, and the inbox is CLOSED; a later steer is refused
   (`"inbox is closed"`). Evidence: `evidence/noauth-events.jsonl`,
   `noauth-stderr.txt`.
5. **Exit→pueue-record window? — Refused, never silently lost.** Two guards:
   parent refuses once daemon state is `done` ("no longer running (state:
   done)"); inbox refuses after the runner publishes `CLOSED`
   (`"inbox is closed"`). A request committed before the close is drained by
   the exit loop. Evidence: `evidence/q5-window-session.out` + direct
   `submitControlRequest` probe against a CLOSED inbox.

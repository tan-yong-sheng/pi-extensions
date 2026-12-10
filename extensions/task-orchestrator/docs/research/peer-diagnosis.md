# Peer / task-orchestrator diagnosis

Repo: `pi-extensions` · extension: `extensions/task-orchestrator`
Live peers at time of writing: `01a2324f` (stratum), `01a23e31`, `01a23e35`, `01a23e37` (pi-extensions).

---

## 1. `peer wait` — does not exist (gap, not a bug)

`peer` tool actions are exactly `send | peers | outbox | inbox | retry | cancel | resume`
(`index.ts:2339-2362`, schema at `index.ts:2456-2463`). There is no `wait`.
`bg_task wait` is Pueue-only (`index.ts:245`, `bg_task` `action=wait`).

**Verdict: true positive — missing feature.**

What a `wait` must anchor on: *not* `agent_end`.
Pi 1.8.0 lifecycle (`docs/extensions.md`): `agent_end` fires when one agent run finishes,
but a peer may end a turn without replying, may be compacted, or may have queued
follow-ups; `agent_settled`/`agent_before_settle` are the "run is truly done" boundary.
A reply is an *inbound ledger row*, not a lifecycle event. So `peer wait` should:

- poll/subs for a reply whose sender is the target peer, reading the durable
  source that survives delivery — the **session transcript**, not only the ledger:
  `confirm()` removes delivered records from the ledger (`peer/inbound-ledger.ts`,
  `confirm(messageIds)`), so a poll that starts after the reply was confirmed
  would miss it. The transcript is the durable record: a delivered peer message
  appears as a `custom_message` entry with `customType: "peer-message"` whose
  `details.messageId` (or `details.messageIds` for a batch) is the id
  (`peer/inbound-peer.ts`, `peerMessageIdsInTranscript`). A `peer wait` should
  therefore confirm a reply against the transcript, and treat the ledger's
  inflight rows as the "still undelivered" hint.
- with an optional timeout (default: none → block until first reply),
- optionally also report `agent_settled` so the caller can distinguish
  "peer went idle without answering" from "still working".

The ledger is one file per session, named with a hash of the session id and
ending in `.json` — `~/.pi/agent/peer-inbound/<safe>-<sha256[:12]>.json`
(`peer/inbound-ledger.ts`, `ledgerPathFor`). It is not a `.jsonl` file, and it is
not the durable source of a delivered reply.

Do not gate on `agent_end` alone — that is the classic false "peer is done" signal.

---

## 2. `/tasks` overlay — peer rows show wrong data on every row (CONFIRMED)

**Root cause:** `peer/activity.ts:60`

```ts
annotations.set(peer.instanceId, ` activity=${parts.length > 0 ? parts.join(",") : "none"}`);
```

Every peer — including peers with zero managed tasks — gets the literal annotation
`activity=none`. `buildPeerRows` (`peer/peer-rows.ts:77-101`) trims it and stores it as
`row.activity`; `peerLine` (`ui/peer-section.ts`) appends it verbatim. Result: **every**
row carries `activity=none` / `activity=running:1,...`.

The unit test encodes the bug, so it passes:
`ui/peer-section.test.ts:34-47` expects `activity=running:1,paused:1` literally.

This string was designed as a *label annotation* (like `subagent=pueue:158`, see
`index.ts:2466-2472`) but is reused as display text. Two consumers, one format.

**Fix (shipped):**
- `peerActivityAnnotations` keeps the ` activity=` label but emits **no entry
  at all** for a peer with no active managed tasks — `activity.ts` only sets
  the annotation when `parts.length > 0`. The label stays part of the contract
  with both consumers, so the rendered row only loses the idle placeholder.
- `peer/activity.test.ts` asserts the map has no entry for an idle peer
  rather than expecting `activity=none`.

**Verdict: was a true positive — FIXED in `main`.**

---

## 3. `/tasks` — Down at the bottom cannot return to the top (CONFIRMED)

`moveCursor` (`ui/overlay-document.ts:89-118`) walks the rows with a step loop and
stops when there is no further data row in that direction:

```ts
const at = ...;                                  // clamped to the last data row
const dir = delta > 0 ? 1 : -1;
let steps = Math.abs(delta);
let index = at;
while (steps > 0) {
  let next = -1;
  if (dir > 0) { for (let i = index + 1; i < rows.length; i++) { if (rows[i]!.kind !== "section") { next = i; break; } } }
  else          { for (let i = index - 1; i >= 0; i--)      { if (rows[i]!.kind !== "section") { next = i; break; } } }
  if (next < 0) break;                           // no row left in that direction
  index = next;
  steps--;
}
return index;
```

So the loop stops at the first data row with no further data row behind it: Down on the
last row is a no-op, Up from the first row is a no-op. Section headers are skipped, so a
step can cross a header. Home and End do reach the ends
(`ui/background-task-inspector.ts:323-329` calls `moveCursorTo(0)` and
`moveCursorTo(rows.length - 1)`), and Tab jumps between sections — but nothing wraps:
pressing Up on the first row stays put, so a reader who scrolled past the top has to
know Home exists. `ui/overlay-cursor.ts` `stepCursor` *does*
wrap but is dead code — nothing in `ui/` imports it (only its own test).

**Fix (shipped):** `moveCursor` gained an `options?: { wrap?: boolean }`
parameter (`ui/overlay-document.ts`). With `wrap`, a single-row move builds
the list of data-row indices once and takes `data[(pos + delta) mod n]`, so
Down on the last data row lands on the first and Up on the first lands on the
last; section headers stay skipped and page-sized moves plus Home/End stay
clamped. The only production caller, `moveSelection` in
`ui/background-task-inspector.ts`, passes `wrap: true` for the single-row
Up/Down keys (PageUp/PageDown pass `false`). `ui/overlay-cursor.ts`
`stepCursor` remains unused dead code.

**Verdict: was a true positive — FIXED in `main` (PR #327).**

---

## 4. `d08bff32` rejected as a peer target (TRUE, ambiguous identity)

Peer identity is dual and both halves are 8-hex-shaped:

- `Peer.name` = session short id, e.g. `01a2324f` (`peer/registry.ts`, service `list()`).
- `Peer.instanceId` = 32-hex UUID; `targetRef` = `instanceId.slice(0, 8)`
  (`peer/target-resolver.ts:11-17`).

A git object prefix (`d08bff32`) is **indistinguishable** from a peer ref/name by shape.
The miss reaches the resolver's final `unknown` return (`target-resolver.ts:162-173`),
which builds its reason with `notFoundRefusal(wanted, livePeerNames)` — the `unknown`
branch at `target-resolver.ts:151-159` handles only *ambiguous* instance prefixes, not
this miss. Before this PR `notFoundRefusal` returned a bare
`No live peer matches "<target>".` with no hint at all, and the agent in the other
session read the failure as a *git* lookup ("not on the remote, not in local refs, not
as a valid object") — i.e. it fell back to `git rev-parse` because the peer refusal did
not say "this is not a peer".

There were also **two** resolvers: the private `resolveTarget` in `peer/service.ts` and
the exported one in `peer/target-resolver.ts`. They had drifted; the tool path used
`target-resolver.ts`, and the legacy private one was still reachable from `service.send`
with its own exact-then-prefix matching. Both now go through `matchSession`.

**Fix (shipped):**
- `notFoundRefusal` now takes the live peer names when the caller knows them and, for
  a git-shaped target, says plainly that it was **not** interpreted as a git object,
  names what peer targets look like, and lists who the reader could have meant:
  "`d08bff32` is not a live peer (peers are session ids like `01a2324f` or instance refs
  like `a1b2c3d4`). Live peers: …".
- The two resolvers are collapsed: `peer/service.ts` `resolveTarget` is a thin wrapper
  over `matchSession` in `peer/target-resolver.ts`, so the delivery path and the route
  resolver run the same tiers (`sessionTiers`) in the same order. A bare `pueue:` target
  is reserved for a run and never falls back to a peer name, while `name [ref]`, the
  full uuid and the full instance id still reach a peer literally named `pueue:42`.
- The git-ish hint is applied **after** peer resolution fails, never as an
  up-front shape rejection: session names and instance refs are also hex, so
  rejecting 7-40 hex targets up front would refuse real peers.

**Verdict: true positive — error text/UX, not a resolution-logic bug.**

---

## 5. Why are peer files still in `~/.pi/agent/peers`? (FALSE POSITIVE as a bug)

`registry.ts:14-23` + `writeRegistration` (`registry.ts:180-204`) write **both**:

- `<bgTasksTmpDir>/peers/<namespace>/<instanceId>.json` (tmp root, ADR-0012), and
- `<agentDir>/peers/<instanceId>.json` (legacy copy) "for one release so mixed-version
  peers keep finding each other during a rolling upgrade".

`agentDir` = `~/.pi/agent`. So the directory is **intentional**, not a stray.
Live evidence: `/tmp/pi-bg-tasks/peers/` holds 20 instance dirs; `~/.pi/agent/peers/`
holds 2 legacy JSON files.

Still agentDir-resident (not migrated): the inbound ledger
(`peer/inbound-ledger.ts:22-25`, `index.ts:331-332` → `~/.pi/agent/peer-inbound/`).
Sockets are in `/tmp/pi-peers-1000-<namespace>/`.

**Action:** not a bug. Schedule removal of the legacy write after one release, and
consider moving `peer-inbound/` to the tmp root in the same pass.

---

## 6. `pi.appendUsage()` — available, unused (FALSE POSITIVE in this revision)

Pi 1.8.0 exposes `pi.appendUsage(usage)` (`docs/extensions.md:1701`), which adds to the
footer cost/stats totals.

**Status in the current stacked revision: FIXED, on a host that has `appendUsage`.**
Subagent spend reaches the footer totals when the host exposes the API.
`extensions/task-orchestrator/index.ts` binds the usage recorder to `pi.appendUsage`
(`bindUsageRecorder((record) => appendUsage.call(pi, record))`), and
`subagents/subagent-usage.ts` builds the record from the runner's reported usage.
The record envelope and its field names are defined in
`subagents/subagent-usage.ts` (`UsageRecord`), a type local to this extension. The host
binding casts the API argument to `unknown` (`pi as unknown as { appendUsage?: (record:
unknown) => void }`), so the record is not checked against an SDK type.

**Version limit.** `pi.appendUsage` arrived with the 1.8.0 SDK; the repo's CI lockfile
still resolves 1.6.0, where the property does not exist. `index.ts` guards at runtime:
on 1.6.0 the recorder is never bound and child usage is simply not accounted for the
footer totals — the pre-change behaviour, not a crash. The fix therefore requires a
host with `appendUsage`; on 1.6.0 it is not applied.

This item is therefore **not** a true-positive gap on a 1.8.0 host any more; it stays in
this document as the record of what the diagnosis found.

---

## 7. Other extensions' writes under `~/.pi/agent`

| Path | Writer |
|---|---|
| `peers/`, `peer-inbound/` | task-orchestrator (`registry.ts`, `inbound-ledger.ts`) |
| `sessions/**/*.pi-crash.log`, `pi-continue-loop-state.json` | pi-continue-loop extension |
| `auth.json`, `mcp-auth.json`, `models*.json`, `settings.json`, `trust.json`, `mcp.json`, `package-trust-audit.jsonl`, `run-history.jsonl`, `crashes.json` | Pi core |
| `install/`, `bin/`, `npm/`, `git/`, `agents/`, `prompts/`, `skills/`, `extensions/` | Pi core / install |

Only task-orchestrator and pi-continue-loop write *state* into `~/.pi/agent` from
extension code; everything else is core.

---

## 8. Stall detection: CPU/RAM + "kill at 0% CPU" — do NOT auto-kill

Forensic evidence (session `01a232c2`, pueue `158`/`159`): the agent hung **2h47m at
0% CPU**, and the cause was **stdin**: pueue keeps the child's fd 0 as a pipe; the agent
blocked reading an approval prompt that never receives EOF. `/proc` showed
`fd/0 -> pipe:[...]` and state `S`.

Why "0% CPU ⇒ stalled ⇒ kill" is wrong:

- 0% CPU is the *normal* state for `sleep`, `pueue wait`, network waits, `gh pr checks
  --watch`, and any agent legitimately waiting on a tool/peer.
- The actual defect is an **open stdin pipe**, not low CPU. Killing on CPU would murder
  healthy long waits.

What is worth building instead:

1. **Fix the cause**: close/redirect stdin at dispatch (or pass `--no-approval` only when
   the prompt is known non-interactive). This is the real fix for the 2h47m hang.
   **Status: FIXED.** The dispatch path wraps the pueue command in
   `script -q -c <inner> /dev/null < /dev/null` (`subagents/subagent.ts`,
   `buildPueueShellCommand`). The `< /dev/null` redirect is on **`script`'s own
   stdin**, not on the child: `script` runs the child on a pseudo-terminal, so the
   child's fd 0 is the pty slave (`/dev/pts/N`, verified with
   `readlink /proc/self/fd/0` inside the `script -c` body). What the redirect
   changes is that `script` itself gets an immediate EOF, ends the pty session,
   and the child's read returns EOF instead of blocking on the inherited pipe.
   Re-verified here: `script -q -c 'readlink /proc/self/fd/0; head -c 5
   /dev/stdin' /dev/null < /dev/null` prints the pty path and exits at once with
   `head` at status 0. The original "never returns" reproduction under pueue was
   the forensic evidence for the hang; it was not re-run in this revision, so it
   is cited as the original observation rather than as a fresh measurement.
2. **Surface, don't kill**: per-task RSS + CPU + state + "stdin is an open pipe" from
   `/proc/<pid>`. Pueue's `status --json` has **no `pid` field** (verified: keys are
   `command, created_at, dependencies, envs, group, id, label, original_command, path,
   priority, status`), so per-task CPU/RAM needs either `pueue` group/pid lookup or a
   `/proc` scan matched on the task's command/cwd.
3. **Auto-action only on a conjunction**: 0% CPU delta over N minutes **and** state `S`
   **and** fd 0 is a pipe with no writer progress **and** no child processes **and** no
   output for N minutes → then *warn* in `/tasks`, and only kill on explicit opt-in.

**Verdict: true positive as a monitoring feature; false positive as an auto-kill policy.**

---

## 9. New-session peer-message suppression — prompt, not a gate

Inbound delivery already exists (`peer/inbound-ledger.ts`, `deliverPeerControlMessage`,
`index.ts:780-920`). Suppressing messages to fresh sessions must stay **advisory**:
the extension cannot know whether the user explicitly asked the new session to receive
something, and a hard gate would silently drop intentional handoffs.

**Recommendation:** add a short standing instruction to the session-start/agent prompt
("peer mail may be stale; verify before acting") rather than a delivery filter. If a
filter is ever added, it must be opt-out per session and must never drop `outbox`
rows (they are durable by design, ADR-0009).

---

## 10. Coordination / shared task ownership — passive detection only

Agreed with the agenttrail-repo direction: **no mandatory file locks**. A shared
registry under `/tmp/pi-bg-tasks/` (already the tmp root) with passive detection is
the right shape. Locks would reintroduce the deadlock/stale-lock failure mode that
the peer registry already solved. What the peer registry actually does
(`peer/registry.ts`): a per-instance registration file whose `pid` is probed with
`processAlive` (`registry.ts:293`, `process.kill(pid, 0)`, `EPERM` counts as alive),
and `pruneDeadPeers` removes any registered peer whose pid is dead
(`registry.ts:279-285`). There is **no heartbeat and no TTL**: liveness is the
kernel's view of the process. A dead peer's registration file is not deleted on its
own — it sits on disk until the next `pruneDeadPeers` call probes the pid and
removes it, so the file can outlive the process it describes. A coordination
registry should copy that mechanism (pid + `processAlive` + prune), not invent a
TTL — a TTL would expire a long-running but healthy task.

---

## Priority order

| # | Item | Verdict | Effort |
|---|---|---|---|
| 2 | peer rows `activity=none` on every row | TP bug — FIXED | S |
| 3 | Down does not wrap to top | TP bug — FIXED (PR #327) | S |
| 6 | `pi.appendUsage()` unused | FP on a 1.8.0 host; needs 1.8.0 SDK (`index.ts` guards 1.6.0) | — |
| 4 | peer-target error text + dual resolvers | TP UX — FIXED (one grammar in `target-resolver.ts`) | S |
| 1 | `peer wait` | TP gap | M |
| 8 | stall *monitoring* (not auto-kill) | TP feature | M |
| 7 | stdin fix for hung subagents | TP root cause, fixed in this revision | — |
| 5 | legacy `~/.pi/agent/peers` write | FP (intentional) | — |
| 9 | new-session suppression | advisory only | S |
| 10 | coordination registry | passive only | M |

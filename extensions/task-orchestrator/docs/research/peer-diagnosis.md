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

- poll/subs on the inbound ledger for a message whose sender is the target peer
  (`peer-inbound/<agent>.jsonl`, `peer/inbound-ledger.ts`),
- with an optional timeout (default: none → block until first reply),
- optionally also report `agent_settled` so the caller can distinguish
  "peer went idle without answering" from "still working".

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

**Fix (small):**
- `peerActivityAnnotations` should return the counts suffix only (`running:1,paused:1`)
  or `""` when empty, and skip peers with no active tasks entirely.
- `peer-rows.ts` should not `.trim()` a prefix it does not own; render `activity` only
  when non-empty.
- Update `ui/peer-section.test.ts` to the new format.

**Verdict: true positive — real bug, trivial fix.**

---

## 3. `/tasks` — Down at the bottom cannot return to the top (CONFIRMED)

`moveCursor` (`ui/overlay-document.ts:99-120`) clamps:

```ts
const at = ...; const next = Math.min(docRows.length - 1, at + delta);
if (next === at) return docCursor;   // no wrap
```

So Down on the last row is a no-op; Up from the first row is a no-op. The only way back
to the top section is Tab (section jump). `ui/overlay-cursor.ts` `stepCursor` *does*
wrap but is dead code — nothing in `ui/` imports it (only its own test).

**Fix:** make `moveCursor` wrap for `delta === ±1` when `next === at` (and keep clamp for
PageUp/PageDown/Home/End), or route Down/Up through a wrapping helper. Keep `Escape`/
`Enter` semantics unchanged.

**Verdict: true positive — UX bug, one-line-ish fix.**

---

## 4. `d08bff32` rejected as a peer target (TRUE, ambiguous identity)

Peer identity is dual and both halves are 8-hex-shaped:

- `Peer.name` = session short id, e.g. `01a2324f` (`peer/registry.ts`, service `list()`).
- `Peer.instanceId` = 32-hex UUID; `targetRef` = `instanceId.slice(0, 8)`
  (`peer/target-resolver.ts:11-17`).

A git object prefix (`d08bff32`) is **indistinguishable** from a peer ref/name by shape.
The resolver's `unknown` branch (`target-resolver.ts:151-159`) returns `reason` +
`candidates`, but the agent in the other session read the failure as a *git* lookup
("not on the remote, not in local refs, not as a valid object") — i.e. it fell back to
`git rev-parse` because the peer refusal did not say "this is not a peer".

There are also **two** resolvers: the private `resolveTarget` in `peer/service.ts:623`
and the exported one in `peer/target-resolver.ts`. They have drifted; the tool path uses
`target-resolver.ts`, the legacy private one is still reachable from `service.send`.

**Fix:**
- Make the `unknown` refusal text explicit: "`d08bff32` is not a live peer (peers are
  session ids like `01a2324f` or instance refs like `a1b2c3d4`). Live peers: …" and
  state that it was *not* interpreted as a git object.
- Collapse the two resolvers into `target-resolver.ts`.
- Optionally: reject targets that parse as a 7-40 hex git-ish string with a specific
  hint, since peer names are always `01…`-prefixed session ids in practice.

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

**Status in the current stacked revision: FIXED.** Subagent spend now reaches the
footer totals. `extensions/task-orchestrator/index.ts` binds the usage recorder to
`pi.appendUsage` (`bindUsageRecorder((record) => appendUsage.call(pi, record))`), and
`subagents/subagent-usage.ts` builds the record from the runner's reported usage.
The record envelope and its field names are defined in
`subagents/subagent-usage.ts` (`SubagentUsageRecord`) against the SDK type, not
hand-written at the call site.

This item is therefore **not** a true-positive gap any more; it stays in this
document as the record of what the diagnosis found.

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
   **Status: FIXED.** The dispatch path now redirects the child's stdin from
   `/dev/null` (`subagents/subagent.ts`: the pueue command is wrapped in
   `script -q -c <inner> /dev/null < /dev/null`, so the child's stdin is
   `/dev/null` and reads hit EOF immediately instead of blocking on an open
   pipe). The hang reproduced under `script -q -c 'head /dev/stdin' /dev/null`
   never returns; the same script with `< /dev/null` exits at once.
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
registry under `/tmp/pi-bg-tasks/` (already the tmp root) with passive detection
(heartbeats + TTL, like `peer/registry.ts` `isPeerAlive`) is the right shape. Locks
would reintroduce the deadlock/stale-lock failure mode that the peer registry already
solved with `processAlive` + TTL pruning (`registry.ts:78-90`, `240-255`).

---

## Priority order

| # | Item | Verdict | Effort |
|---|---|---|---|
| 2 | peer rows `activity=none` on every row | TP bug | S |
| 3 | Down does not wrap to top | TP bug | S |
| 6 | `pi.appendUsage()` unused | FP (fixed in this revision) | — |
| 4 | peer-target error text + dual resolvers | TP UX | S |
| 1 | `peer wait` | TP gap | M |
| 8 | stall *monitoring* (not auto-kill) | TP feature | M |
| 7 | stdin fix for hung subagents | TP root cause, fixed in this revision | — |
| 5 | legacy `~/.pi/agent/peers` write | FP (intentional) | — |
| 9 | new-session suppression | advisory only | S |
| 10 | coordination registry | passive only | M |

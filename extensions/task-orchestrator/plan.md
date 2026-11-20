# task-orchestrator plan (subagent + background tasks)

> Layout note 2026-10-19: the extension moved from `bg-tasks/` to
> `task-orchestrator/` with modules grouped by seam. Paths and file names in
> this plan are historical unless a section says otherwise. Runtime
> identifiers (`BG_TASKS_*`, `bg_task`, the `bg-tasks` pueue group,
> `pi-bg-tasks/`) did not change.

> Status 2026-09-24: minimal feature set DONE and live-verified. This file is
> the source of truth; `.lavish/bg-queue-review.html` predates most patches
> (its §1–§4 diagrams miss waiter/settled-flush/pending/hold/vanish — see
> "Lavish report drift" below) and is kept for the grill questions only.
> `.lavish/architecture-review-20260923-1537.html` (r3) is the current review
> and is NOT drifted: Steps 0–3 DONE (136→137→138 graph, delivery.ts 575+9
> tests suite 23/23 with 145→147 live, chain-graph.ts 199+6 tests suite 29/29,
> C1 task-label.ts 113+5 tests + C3 adapter+shim deleted suite 35/35).

## Status index — read this first

This index supersedes the scattered status wording further down: earlier
sections were written across weeks and use `parked`, `skip→research`, `keep
parked` and `tier N` interchangeably. Those rows stay where they are as the
record; **this table is the answer to "what is deferred, what is rejected, and
what is proposed to build next."** Sections are cited by name, not by line
number, because this file keeps growing and a line citation rots on the next
edit.

| Tag | Meaning |
|---|---|
| `SHIPPED` | In the tree, verified (live probe or suite) |
| `PROPOSED NEXT` | Approved and queued for a build, gate stated |
| `RESEARCHED, NOT BUILT` | A design was approved in amended form; blocked on a named probe, not on effort |
| `DEFERRED` | Deliberately not now. **Not backlog** — the re-entry gate is named |
| `REJECTED` | Will not be built. Reason recorded; reopening needs new evidence |
| `OPEN QUESTION` | Undecided. **No build is proposed** |
| `OPEN VERIFICATION` | Needs a human's eyes, not code |
| `OUT OF SCOPE` | Belongs to another track |

### PROPOSED NEXT — background management

_(empty)_ — nothing is approved for build right now. Every remaining candidate
is gated, not queued: see *RESEARCHED, NOT BUILT* and *DEFERRED* below.

### Reload-loss output drop — FIXED 2026-10-19 (layer `fix/reload-loss`)

The settled outbox persists the pending-capture gate (`outputReady:false`)
instead of dropping it, and `Delivery.resumePendingCaptures()` — called from
`bindHostAdapters` and `beginSession`, both of which run before any flush can
observe the queue — re-reads the daemon log in the new process. Each read
carries a token: if its row was dropped (restart, purge, confirm) the outcome is
discarded instead of stamping the next run. The gate is bounded by
`CAPTURE_GRACE_MS` (30s) counted from the read's own start, or from the row's
age when no read is running, and is released output-less when no reader is
bound, the read fails, or the bound elapses — an output-less notify always
beats a stuck queue. Expiry is passive (the next `flushable()` opens it; the
module owns no timers), so a hung reader's notify waits for the next flush
attempt.

Evidence: `delivery/delivery.test.ts` — ten durable-outbox cases fail against
the 40fb3a4 source once the new `CAPTURE_GRACE_MS` export is stubbed in (the
base does not export it; the unmodified head test file does not load there).
Against the layer's first commit (7b14fda) three cases fail: the two M1/M2
gate cases (restart-inside-capture, a 300s-old rehydrated row) and the
`dropSession`-release case, since 7b14fda deduped reads without ever releasing
the key. That case therefore passes on the 40fb3a4 source, which had no dedupe
to leak, and fails on 7b14fda — it pins the key release the dedupe needs, not
the dedupe itself (with the guard gone a duplicate enqueue only costs one extra
bounded read; that dedupe is pinned by its own case). The purge non-resurrection
guard fails on the base but passes on 7b14fda. `.tmp/reload-loss-probe.ts` is gitignored, so it is not
reviewable from the tree: it recorded 6/6 (loss) before the fix and 4/6 after,
with the persisted-flag assertion and the loss assertion flipping. A reload after the bound has
elapsed still delivers output-less; the fix does not extend that window. One
trade is accepted: a restart inside the capture window discards the old read's
result (pueue `restart` overwrites the log, so that text is not reliably the
new run's), and if the new run's own read fails the notify goes out
output-less. Rolling back to the base branch does not strand such a row: base
honours the gate in memory but its `persistOutbox` drops the flag, so the next
outbox write erases it and the following reload sends that row output-less.
Delete `settled-<hash>.json` for the group to avoid that silent downgrade.
That gap leaves the conditional file trace with little value beyond
diagnostics — see *Deferred: conditional file trace (background-management only)*.

#### Wiring defect found by live testing 2026-10-20 (same layer)

The layer's first six commits fixed a store the process never used. `index.ts`
built the singleton as `new Delivery({ store: filePendingStore() })`, and the
constructor's test default ("an explicitly-provided store without an outbox
gets a memory outbox") then gave production a **memory** settled outbox and
memory tombstones. So `persistOutbox()` wrote nowhere durable, `resumePendingCaptures()`
never saw a row, and every durable-outbox unit test passed against an outbox the
production call site does not construct.

Live evidence, branch entry in a pane with `BG_TASKS_PUEUE_BIN` pointed at a
pueue shim that sleeps 6s on `log`: during a capture window `/tmp/pi-bg-tasks/`
held **no** `settled-*.json`, and after `kill -9` mid-capture plus a same-session
restart (`pi -c`) the shim's trace showed **zero** `log --json` calls — nothing
was left to resume. The row had been announced only in memory.

Fix: `processDelivery()` (`delivery.ts`) constructs the singleton with all three
file stores, and `index.ts` calls it. That protects the callers that use it; the
constructor's memory default is still reachable by anything passing `store`
alone, which is why the wiring is pinned as well: a behavioural test (the
process singleton writes `settled-<hash>.json` under `$TMPDIR`), a file-outbox
round trip (the capture gate on disk, then a second `Delivery` on the same files
resumes the read and delivers that row with the output captured on resume), a
file-store tombstone lifecycle test (write to disk, construct a second
`Delivery` on the same file, observe the rehydrated marker), and a structural
test: with block and full-line comments stripped, `index.ts` must not contain
`new Delivery(`, and its `const delivery = processDelivery();` must sit on a
line of its own. A reverted call site fails it, and a commented-out call —
full-line or trailing — cannot satisfy the anchored match.

One consequence to keep in mind: the vanish tombstones were also memory-only in
production before this fix, so persisting them newly extends the false-vanish
suppression window from "until the process exits" to `TOMBSTONE_MAX_AGE_MS`
(7 days). A same-generation retry of a run that was wrongly vanish-noted stays
suppressed for that long. A new dispatch is unaffected — `noteDispatch` mints a
`runSeq` above the tombstone — so the blast radius is same-generation retries
only. The window is per task id: with no later dispatch it starts at the vanish,
and each later persist for that id refreshes `at` while keeping the vanished
generation's `vanishedSeq`, so a new dispatch leaves the old generation's
tombstone alive for a full 7 days from that dispatch. Expired and malformed
rows are dropped at rehydrate.

Re-measured live after the fix, same shim: the settled row is on disk while the
read is in flight, the post-restart process issues a second `log --json --lines
15 <id>`, and the row drains from `settled-<hash>.json` — the resume path now
reaches the payload it was written for. Print mode (`pi -p`) exits before the
follow-up turn prints the notification body, so the rendered body was verified
interactively (A5), not in the scripted run.

### SHIPPED — background management batch (2026-09-26/27, the `Next` track)

The whole `follow → bulk → chain rows → Chains/WASD → green re-run → pre-start
copy → delivery-sender` sequence closed on 2026-09-26/27 (verdict and per-row
detail in *Next (background-management only)* below). Index-level facts:

- `pueue follow` — **overlay half shipped** 2026-09-26: `f` on an expanded
  `running` Details row (`backend/pueue-process.ts:followArgs`/`spawnFollow`,
  `ui/background-task-inspector.ts:startFollow`/`stopFollow`; live
  `FOLLOW_LINE_1..8`). The `bg_task action=follow` tool half stays DEFERRED —
  it is not a member of `Action` (`index.ts:136`).
- Bulk chain restart (#R) — **shipped** 2026-09-26 as the stateless variant A:
  `model/chain-graph.ts:collectDescendants` +
  `backend/task-backend.ts:restartLinks` (`restartClosure` at `index.ts:919`,
  tool `bulk:true` at `index.ts:1407-1431`, overlay `b`/`B`). This supersedes
  the *Deferred cascade* text and the "promote `#R` to `Next` only after 3
  probes" sentence further down; both stay as the record of why A beat B.
- Chain-sequence row prefix, `Chains` section + downstream walk (WASD), green
  re-run at the `b` key, and the pre-start log short-circuit shipped in the
  same window.
- Delivery-sender + host gateway (`delivery/delivery-sender.ts`) shipped
  2026-09-27: receipts are in-memory trace, file-backed truth only, no new
  timers. The gap it recorded — reload during the `readLog` capture keeps the
  notification and loses the output — closed 2026-10-19 (durable
  `outputReady:false` + resume re-read, `delivery.ts`).

### SHIPPED — Details activity view + `o` full output (2026-10-26)

The operator's report: the Details pane printed a background subagent's log as
the literal JSON event stream, and a shell task's output stopped at 4,000
characters with no way to see more.

- **Activity view.** A background subagent's pueue log IS its `pi --mode json`
  event stream (verified against `~/.local/share/pueue/task_logs/944.log`: 2,376
  lines, 100% parseable, PTY-written so `\r\n`-terminated). Details now parses
  it — `delivery/subagent-output.ts:extractLogActivity` — and renders one
  `→` row per tool call through the SAME formatter the inline subagent card
  uses (`model/tool-call-format.ts`, extracted from `subagents/subagent.ts` so
  `ui/` need not import a process-spawning module). A failed run leads with its
  error (`extractLogError`), mirroring the inline card; a successful one still
  shows only the extracted final answer. Shell tasks are never parsed. Any log
  that yields no items falls back to today's raw tail, and the fallback is
  NAMED (found live: the old copy said "showing the log" while the pane showed
  activity rows).
- **`o` full output.** `o` on expanded Details lifts the display bound (4k →
  `DEEP_OUTPUT_MAX_CHARS` 100k, subagent answer 8k → 100k) plus the activity
  cap, and for a SHELL task it also widens the daemon-side window
  (`LOG_LINES` 15 → `DEEP_READ_LINES` 200). The section label gains ` · full`
  so an active mode is visible. It never maps to `pueue log --full` — the
  daemon's non-streamable JSON blob is still forbidden. Turning it off is free
  (no second fetch). A subagent's window does NOT change with `o`: it is
  already the wide one its event stream needs (see below), so `o` shows MORE
  of the same window — every row, and a far larger character budget.
- **Why 100k, not unbounded.** `fitBody` re-wraps the whole body on EVERY
  render, and the pane re-renders on every poll tick (3 s) and keypress.
  Measured: 4k → 5 ms, 100k → 39 ms, 1 MB → 283 ms per re-wrap. The bound keeps
  scrolling responsive; the truncation marker says the real cut, so the label
  never promises completeness.
- **Where the cap that mattered actually was.** Measured on the real log:
  `pueue log --lines 15` returned 716 KB; `--lines 200` returned 816 KB. The
  fetch was already expensive and ~99% discarded — the 4,000-char display bound
  was the binding constraint, and a readable activity list needs the larger line
  window (15 lines held 1 tool call, 200 held 6-7).

Verified: `bun run validate` (typecheck + sdk gate + watch-sdk + 1555 tests / 0
fail), a live `drive.ts` session proving the extension loads and its tool fires,
and a scripted render of the real 944 log through the real pipeline at both
depths. Snapshots updated (7 header-hint frames — the only intended drift).

#### Review round 1 — 4 Important found, 4 fixed (independent reviewer)

An independent read-only reviewer (`magpie/nvidia/minimaxai/minimax-m3.1-flash`)
found four Important defects. All four are fixed, each with a test that fails
without its fix:

1. **Terminal-escape injection (security).** A tool NAME from the log stream
   went to the screen unstripped, and `fitStyledBody` deliberately preserves
   ANSI — so an OSC sequence in a tool name could drive the terminal (title
   set, clipboard, hyperlink). Fixed at the boundary: `safeArgs` now strips
   escapes from every string at any depth, and the tool name is stripped too.
   `safeArgs` also became shape-preserving (numbers/booleans/null keep their
   types; objects and arrays recurse), because the old version stringified
   every value and made `read /p:1-2` render as `read /p:1-2` only by luck of
   the formatter's `String()`. Test: "a tool name carrying an OSC sequence
   cannot drive the terminal".
2. **The activity path ignored the character bound (DoS).** `ACTIVITY_ITEM_CAP`
   capped the ITEM count, not the rendered size: a synthetic 5 MB log produced
   **50,518 rows / 2,167 ms per render**, and the pane re-renders every poll
   tick and every keypress. Fixed with `ACTIVITY_MAX_CHARS` (4k shallow,
   `DEEP_OUTPUT_MAX_CHARS` deep): items are walked newest-first against a
   character budget and rendered as ONE styled block, with honest notices
   (`… N earlier actions · o for all`, `… output cut at N characters`). An
   oversized single item is itself bounded. After the fix the same log renders
   **54 rows / 47.5 ms** (~30× faster); deep mode 1,024 rows / 68.7 ms.
3. **`deep` leaked onto a different task.** When the selected task vanished at
   poll time, the inspector fell back to index 0 — of a DIFFERENT task — while
   keeping `deep`, so the replacement was rendered as "· full" off a shallow
   fetch. Fixed: the removal path clears `output`, `pendingReason`,
   `detailsScroll` and `deep`.
4. **`o` during live watch lied.** The 50-line follow stream overwrites
   `output` on every chunk, so the pane would say "· full" over a shallower
   watch window. Fixed: `o` ends the watch (`f` brings it back), and the follow
   stream is seeded with the current mode's window (`DEEP_READ_LINES` in deep
   mode) instead of a hard-coded 50.

Two smaller findings, also fixed:

- **A flaky test, not a regression.** "a delayed stash gets a Starts field"
  took `Date.now()` in the test and again inside the renderer, so the
  countdown lost a millisecond and read "39m 59s" instead of "40m" — it passed
  only when both calls landed in the same millisecond. Now the clock is
  injected (`nowIso`), which the module already supported for this purpose.
- **Two readers parse the same log.** The failure path parses the log twice
  (activity + error). Measured: 13.7 ms + 9.9 ms on a 5 MB log, and the
  success path parses once. Kept separate on purpose — the two readers have
  distinct contracts and independent tests, and the total stays inside the
  measured render budget — but recorded here so the cost is not a surprise.

Re-verified after the fixes: `bun run validate` → 1565 pass / 0 fail (27
snapshots). `fallow --changed-since HEAD` reports no dead code and no clone
group in the touched files; the one remaining clone group
(`task-backend.ts:153-163` vs `297-307`) and the health-threshold findings are
PRE-EXISTING at HEAD, and the one "unused file" is the untracked
`ai-memory-pi.ts`, which this change does not own.

#### The operator's own observation: the pane alternated between JSONL and `→` rows

The operator asked why "Recent Logs" sometimes showed JSONL and sometimes
`→ …`. The cause was measured, not guessed:

- A subagent's log is its `pi --mode json` event stream, and a COMPLETE tool
  call is **1.6%** of its lines. On the real 2,375-line log: 38
  `tool_execution_start` events among 1,961 `message_update` events (mostly
  `thinking_delta` — the agent's private reasoning, never user-visible).
  Tool calls sat a median of **35 lines apart**, 114 at p90.
- The fetch window was counted in RAW LINES (15). A tool call therefore landed
  in the window **by luck**. When it missed, the pane had no `→` row to
  convert and fell back to printing the raw stream — the JSONL the operator
  saw. The same log, same pane, two different looks.

Fixed in two parts, because the window alone was not enough:

1. **The window is sized in tool calls, not in raw lines.** A subagent always
   gets `SUBAGENT_LOG_LINES` (400 lines); a shell task keeps `LOG_LINES`.
   Measured on the real log: 15 lines = 699 KB and **1** tool call, 200 lines =
   797 KB and 7, 400 lines = 891 KB and **11** — the wide window costs ~12%
   more bytes than the 200-line one, because the bytes are dominated by the
   giant event lines near the end either way. One owner for the rule
   (`logLinesFor`), used by the fetch AND the live-watch seed. `deep` never
   fetches LESS than shallow: a "more" key that quietly narrows the window
   would be a lie.
2. **The pane never shows the wire format.** `extractLogActivity` now reports
   how many EVENT records the text held, so one parse answers both "is this an
   event stream?" and "what did the agent do?". A subagent whose window has
   events but no displayable items gets a plain statement — "(no tool activity
   in the fetched window — the agent may still be working)" — instead of the
   raw JSONL. A shell task is unaffected: its output is plain text with no
   events, and it still shows its raw output.

So "Recent Logs" for a subagent is now CONSTANT: `→ read /path:1-40` /
`→ $ cmd` rows, or one honest line saying there is nothing yet. Never the
wire format. A shell task still shows its plain output — there is no tool name
to show, because its log is not an event stream (the operator's earlier
decision: shell output is never parsed as activity).

#### One more defect found in the final self-review: the bound kept the WRONG end

The activity view walks items newest-first, but the raw-log fallback used
`boundedText`, which keeps the HEAD. The fetched text is a LOG TAIL (the last
N lines), so the head is the OLDEST end of that window: in deep mode the pane
showed the first 100k characters of the last 200 lines and DROPPED the most
recent output — the opposite of what "Recent Logs" and the `o` key promise.
Fixed with `boundedTail` (`lib/output-limits.ts`), a tail-keeping bound used
by both log paths (the fallback body and the live follow buffer — a follow
chunk is the newest bytes, so a head cut there threw away the chunk that had
just arrived). The marker says so explicitly, and it is honest about its own
cost: "showing the last <N> characters of 20000", where <N> is the number that
actually SURVIVED — the marker spends part of the bound, so a marker claiming
the whole bound over-promises by its own length. A tail cut can land inside an
astral character, so the
helper drops an orphaned surrogate half at the start (the head cut's guard
cannot see that case) and the test sweeps the bound values rather than
pinning one, because which value lands the cut depends on the marker's own
length.

Verified: the new test fails against the old head-keeping bound (3 failures)
and passes with `boundedTail`; `bun run validate` → 1572 pass / 0 fail.

#### Review round 2 — `ocr review --from origin/main --to <branch>`

The second reviewer (`ocr`, 17 files, 15 comments) found five distinct defects
— three of them the same root cause reported from three files. All five are
fixed, each with a test that fails without its fix:

- **Terminal-escape injection through ARGUMENT KEYS (security, high).** The
  first round stripped escapes from argument VALUES. Keys were copied
  verbatim, and an unknown tool's fallback prints `JSON.stringify(args)` — so
  a log event carrying an OSC sequence in a KEY still reached the terminal
  through the styled wrap, which preserves escapes by design. Keys are now
  stripped at every nesting depth (`safeValue`).
- **A malformed event could crash the pane (bug, medium).** The formatter
  assumed `path`/`command`/`content` were strings and called string methods on
  them; the log is untrusted JSON, so `{path: 42}` threw inside the overlay's
  draw. The formatter now coerces each field it reads (`asText`/`asCount`) and
  degrades to the fallback instead of throwing — which also makes the shared
  formatter total for the inline card.
- **An unbounded failure message (correctness, medium).** The error leads the
  activity section, and `pushBody` only WRAPS: a provider error of megabytes
  put thousands of rows in the pane on every render, past both the activity
  and output budgets. The error is now bounded like the raw body, keeping the
  tail (the end of a provider error is the part that names the failure).
- **The truncation marker over-promised (correctness, medium).** `boundedTail`
  said "showing the last <maxChars> characters" while the marker itself had
  eaten that many, and a bound too small for the marker returned the marker
  ALONE — a notice with no log in it. The kept count and the marker's length
  are now settled together, so the stated count is the count that survived,
  and a bound with no room for the marker keeps the tail and drops the notice.
- **A deep fetch could land under the shallow label (state, medium).** Pressing
  `o` twice quickly meant "on, then off", but the in-flight deep fetch still
  landed and put the wider window under the ordinary label. A result fetched in
  the other mode is now stale and is dropped (the pane keeps the window it was
  already showing); the request token already covered selection changes.

**The performance finding was measured, not fixed.** The reviewer noted that
Details parses the event stream up to three times per render. Measured on a
real 685 KB window (`pueue` log 1082, 400 lines): `extractLogActivity` 3.7 ms,
`extractLogError` 3.0 ms, `extractSubagentFinalOutput` 2.9 ms — about 9.6 ms
per render, against a 16 ms frame. The pane re-renders on a 3 s poll tick and
on keypresses, so this is not a user-visible cost, and a single-pass scanner
would be a refactor of three functions for no observable gain. Recorded here
rather than silently ignored.

Verified: each fix has a test that fails without it (5/5 red); `bun run
validate` → typecheck 0, gate PASS, `bun test` 1587 pass / 0 fail.

### Session-scoped settled flush — SHIPPED 2026-10-05 (`5e3e1ef`)

`Delivery.flushable()` filters by `currentSession` (set via `beginSession(sessionId)` on `session_start`; a new id purges foreign settled+outbox rows, same id keeps them). Non-`reload` `session_shutdown` calls `dropSession(closingId)` so the closing session's rows can never flush into the next session. Fixes 2026-10-05 leak: `pueue:59/63` (session `01a10aa5…`) delivered into `01a10b5d…` via the unfiltered flush (`index.ts:flushSettledNotifies`, `delivery.ts:flushable`). Task kill on non-reload shutdown already existed (`stopSessionTasks`); this closes the notify half. Verified: typecheck + `bun test` 480/0 (3 new `session-scoped-flush` tests) + `bun run gate` PASS + live file-level probe against the real GROUP-keyed outbox (old-session row queued → new-id `beginSession` purges to 0, same-id reload still flushes 1, residue 0).

| Item | Gate / verify |
|---|---|
| Session-scoped settled flush — filter `flushSettledNotifies()`/`flushable()` by the current `footerSessionId`, and drop settled+outbox rows for the closing session on non-`reload` `session_shutdown`. Fixes 2026-10-05 leak: `pueue:59/63` (session `01a10aa5…`, group `…a28da178`) delivered into new session `01a10b5d…` via the unfiltered flush (`index.ts:flushSettledNotifies`, `delivery.ts:flushable`). Same-id paths (`/reload`, `/resume` reusing the id) keep delivering; new-id paths (`/new`, `/fork`, `/clone`) no longer inherit. Upstream precedent: fresh registry per session replacement, old registry never reopened (`registry.ts:1039-1040`); reload survival opt-in only for same-process reload with exact session id + cwd (`extension.ts` identity check, `docs/operations/configuration.md` “Opt-in reload survival”). Task kill on non-reload shutdown already exists (`stopSessionTasks`); this closes the notify half. | Typecheck + `bun test` (new test: old-session settled entry never flushes under a new session id; same-id reload still flushes) + live probe (`/new` after a pending follow-up leaves no cross-session note) |

Last shipped item before this: the age-TTL session group sweep (`3e0e165`).

### RESEARCHED, NOT BUILT

| Item | Gate that unblocks it |
|---|---|
| Conditional file trace — **amended form only** (`BG_TASKS_DEBUG=/path` or `BG_TASKS_TRACE_FILE=/path`, `trace/` child of `bgTasksTmpDir()`, redaction, `0700`, 1 MB rotate). ~40 LoC | Its original gate (one probe proving reload-loss → file recovers) is **spent**: reload-loss is proven and pinned by the committed `delivery.test.ts` reload/restart cases (the local `.tmp` probe is gitignored), and fixed 2026-10-19 by a log re-read, not a file. The trace now has to justify itself as a *diagnostic* event log (`state→state` + 4k text for `console.error`-lost-on-reload cases), so the re-entry gate is a concrete diagnosis someone cannot get today. See *Deferred: conditional file trace (background-management only)* |

### DEFERRED — with the re-entry gate (not backlog)

| Item | Re-entry gate |
|---|---|
| `pueue follow` **tool action** (`bg_task action=follow`) | Overlay half is already SHIPPED (see the batch above). Tool half: a human actually asks. The 15-line poll covers the agent loop (`fail→inspect→restart→verify`). *Pueue feature coverage → Tier 1* |
| `pueue send` action | Concrete stall-probe evidence: `\n` into a running task produces an output delta. Both original use cases still unproven. *Tier 1*, *Tier 3* |
| `--stashed` / `enqueue` | A separate lifecycle feature decision. Live constraint: `Running`/`Paused` cannot be retro-stashed, so the `Queued` window is tiny. *Tier 3*, *Research backlog* |
| `pueue edit` / `pueue switch` | Ship `--stashed`/`enqueue` first, **or** prove a `Queued` backlog >2 at `PARALLEL=16`. *Research backlog* |
| `pueue env set/unset` | Prove env survives `restart -i` with no log leak. *Research backlog* |
| `pueue restart` new-id mode + `-s`/`after:` remap | Breaks the `after:pueue:old` dependency graph — needs a remap design. *Tier 1* |
| `--immediate` | Conflicts with the queue semantics the extension is built around; `background:false` covers instant execution. *Tier 2* |
| `pause` / `start` | Parallel-slot queue already throttles compute; the alternative is a new state machine. *Tier 2* |
| Two-tier TTL for failure logs | Declined in favour of flat. Revisit only if failure logs prove to be re-read. *Stale session cleanup* |
| `status` query DSL, manual `parallel`/`group` | Client filter and manual CLI suffice. *Research backlog* |

### REJECTED

| Item | Why |
|---|---|
| Cron / recurring scheduling | Inherently stateful; breaks the stateless single-file invariant. *Explicitly not next*, *Tier 3* |
| DAG engine, daemon-side output piping, dynamic mid-run enqueue, array-command chains, timeout params, `onFailure`/`onManualStop` | Explicit scope decisions. *Explicitly not next* |
| Generic `BackgroundManager` abstraction over pueue | No second backend exists; extract `TaskBackend` when one does. *Explicitly not next* |
| `BG_TASKS_LOG` literal form | Superseded by the amended trace design above. *Deferred: conditional file trace (background-management only)* |
| Exposing `pueue group` management | Each session already gets its own group. *Tier 3* |
| `pueue reset` / `shutdown` | Destructive per Boundaries. *Research backlog* |

### DECIDED — recorded, not open

| Decision | Record |
|---|---|
| Reload-loss recovery is a daemon re-read, not a file trace | **2026-10-19.** The lost output was never written anywhere (the process died while `pueue log` was in flight), so a trace file cannot hold it. Persisting the `outputReady:false` gate and re-reading the log in the new process recovers the real text; the file trace's "recovery" only ever covered the microtask between the read resolving and `persistOutbox`. Gate release stays bounded: no reader bound, a failed read, or a capture pending past the 30s grace ⇒ deliver output-less, never strand the notify. |
| Runtime identifiers are a frozen compatibility contract | **2026-10-19.** `BG_TASKS_*`, `bg_task`, the `bg-tasks` pueue group base, `<tmp>/pi-bg-tasks/`, `bg-tasks-notification` and the footer key `bg-tasks` do not change with the folder or module layout. They are persisted live in pueue groups, `/tmp` blobs, session files, prompts and skills, so a rename needs a concrete external reason **plus** aliases → dual-read window → startup migration → deprecation. Module and file names are free to change — that is what the 2026-10-19 layout move did. A full ADR is warranted only when someone proposes a rename and needs the migration design. |

### OPEN QUESTIONS — no build proposed

| Question | Blocker |
|---|---|
| Hint for orphan RUNNING tasks in dead sessions | Needs a dead-session signal that does not exist: pi writes no durable "closed" fact, and resume reuses the session id under a new pid |
| ~150 MB of log files with no task row | `clean` cannot reach a row that is gone; deleting files with no state row has no cross-check to validate against |
| Red-team #2 — session-death-before-delivery strands dirty worktrees | Plan records it as a separate, larger track: rescue must be defined per effect-kind first. *Red-team review 2026-09-27* |

### OPEN VERIFICATIONS — human eyes, no code

| Item | State |
|---|---|
| V2 chain-inputs overlay | OPEN — protocol stated, never driven. *Open live verifications* |
| Wake-seam turn half | Content path verified; turn-resume path is Pi-core behaviour no extension code can change. *Known issues* |
| V1 wake-seam | CLOSED 2026-09-27 (notification, not a resumed turn — expected) |

### Other tracks — not background management

Worktree hardening `LAYER 1` / `LAYER 3` deferred with re-entry triggers ·
agent catalog Phase 2 deferred, ordering decided as subagent Phase 2 before
worktree · nono allowlist analysis (*Red-team review 2026-09-27*, item 3).

## Done (all verified live unless noted)

1. **Stateless single-file subagent** (`subagent.ts`)
   - `cwd` removed from `SubagentParams`; dispatch uses session cwd only.
     Worktree (if it lands) becomes the sole location knob.
   - Model validate-on-dispatch (`resolveSubagentModel()`): exact
     `provider/model`, bare-id, or suffix match via `pi --list-models`
     (20s cap, fail-open); unknown/ambiguous → `isError` with candidates.
   - Generic model docs (no hardcoded names; `provider/model` placeholder).
   - Verify: `CWD_GONE` queues with no `cwd` in schema; unknown model
     errors; bare-id resolves to canonical `bansos/...`.
2. **Project-agent confirm clamp** (`subagent.ts` execute)
   - Untrusted project agents ALWAYS prompt, regardless of
     `confirmProjectAgents:false`; flag only takes effect in trusted
     projects. Call card shows `confirm: off (trusted only)`.
3. **Thin `after:` chaining** (both tools, pueue `--after` passthrough)
   - Linear + fan-in; daemon fails the chain on dep failure (all-must-succeed).
   - `chain:<ids>` label drives `↩ pueue:N` suffix + Details `Waits on`.
   - Verify: echo A→B chains, `chain:100` + `dependencies:[100]` correct.
4. **Wake modes: follow-up (default) · silent · notify** (+ decode-only legacy `hold`, U5/U6 2026-09-24)
   - `hold` REMOVED from dispatch (chain-first successor, plan Next §4 →
     shipped): `parseCompletionMode("hold")` rejects with the chain
     migration error; schemas no longer list it; `claimHoldPredecessors`
     is a no-op shim; `isHeld` always false; no park/claim/footer/overlay
     rows. Old `completion:hold` daemon labels + retained blobs still
     decode (codec preserves `hold`) and ride the silent-with-output path
     (Delivery stamps, graph renders ancestors) — no stranding, no dupes.
   - Verify: suite 48/48 (`hold-removed` + `hold-migration`); live
     chain-first 167→168→169 (see Next §4).
5. **Event-equivalent delivery: `pueue wait` waiter + `agent_settled` flush**
   - Per-dispatch `pueue wait -q <id>` (blocking, daemon-side; `runPueue`
     timeout `<= 0` = no timeout). Single `notifyTerminal` path for
     waiter + poll + catch-up + reconcile; `notified` set marks only
     successful sends (silent marked delivered, never retried).
   - Since 2026-11-20 a resolved waiter observes the full session
     snapshot instead of only its own task, and same-tick resolutions
     are coalesced (`delivery/waiter-settlement-queue.ts`), so
     simultaneous completions arrive as ONE batched notification
     (measured live: 3 notifications -> 1 with `count="3"`).
   - Root cause fixed 2026-09-24: core `sendCustomMessage` only QUEUES
     follow-ups while streaming — fast tasks finishing mid-turn vanished.
     Follow-up notifies defer to `agent_settled` (core's own flush pattern);
     notify-only sends stay immediate.
   - Two reconcile bugs fixed: active-task ghost (`<status>running</status>`
     follow-up, 107) — active tasks never notify; seed bug (101/102/103/104
     arrived ~1h late) — adopted pending seeds as active so the missed edge
     reconstructs exactly once.
   - Verify: 105 (sleep 5) + 106 (scout twin) arrived as real turns
     (SLEEP5_OK / SUBAGENT_TWIN_OK); 108 sleep-60 `s`→`x` → exactly one
     notify-only manual-stop note (`done/killed`, no turn).
6. **Reload-proof pending + vanish-loud** (`PendingEntry` file in `bgTasksTmpDir()`)
   - Written pre-waiter on every dispatch; removed on delivery/vanish/claim.
     Reload adopts same-session pending (active → fresh waiter,
     terminal-undelivered → immediate deliver); other-session untouched.
     Pending id absent + undelivered → one `vanished` note, then forgotten.
   - `bgTasksTmpDir()` (`<tmp>/pi-bg-tasks/`, SHIPPED 2026-09-26): one folder
     for pending blobs, settled outbox, group lock, prompt dirs. No migration
     from the old flat `/tmp/pi-bg-tasks-*` / `/tmp/pi-subagent-*` paths —
     blobs are delivery hints (poll covers missing blobs), strays rot in tmp
     and the OS reaps them.
7. **Footer: running/queued/failed/held only** (no `done` badge)
   - Plain success needs no badge (already notified or silenced). `held`
     exclusive (no double-count). Coalesced refresh, 2-empty-poll quiesce
     guard, dispatch stamp.
8. **Overlay** (`background-task-inspector.ts`)
   - Stripped task-text from rows (`subagent scout · model`); thinking
     suffix (`(minimal)`); `◷ Hold` row (warning) via shared
     `isHeldForSuccessor()` (footer + notifier read the same predicate);
     Details pinned header + whole-section `detailsScroll` (Status→logs
     together, f9); bottom padding before `╰─╯` (f6); `c` clear,
     inline `s`/`x` stop confirm; `Held for successor` Completion text.
   - `bg_task list` → `[hold] (parked…)`; `status` → `hold (parked…)`.
   - Verify: f10 eyeball green (thinking, ↩, Hold, pinned header, padding).
9. **Failure convention docs** (guidelines, both tools)
   - Commands continue INSIDE one task (`;` / `|| true`); agents stop via
     bare `after:`; flaky link → `pueue restart --in-place`. (`pause-on-failure`
     checked: doesn't exist as a flag — not documented.)
10. **Silent kill** (`x`): notify-only manual-stop note, never a turn.
    Verified live (108).

## Grill answers (lavish Q1–Q8; settled by evidence except Q2/Q6)

- Q1 chain-first ✓ (A→B chains verified repeatedly)
- Q2 stall reminder: **DEFERRED 2026-09-24 — nag layer removed after pueue:119 spam (see Deferred: stall management); footer `held` + claims kept**
- Q3 defer array-chains ✓ · Q4 close-after-verify ✓ (this rewrite)
- Q5 convention-only ✓ (shipped as guidelines) · Q6 per-tool thresholds
  (folds into Q2) · Q7 all-must-succeed ✓ · Q8 keep `chain:` ✓

## Grill round 2026-10-01 — overlay text-fitting seam (11/11 settled; SHIPPED 2026-10-01)

Artifact: `.lavish/bg-tasks-overlay-fit-grilling.html`. **All five plan steps landed
2026-10-01** — seam + `commandFor` slice removal (`e06e7fa`), error-text fit
(`9876620`), and the two previously parked defects: width fix (`32ede0e`) and the
model-visible row-tear fix (`8cd8179`). Q7 was answered as (b) before any code was
written, per plan step 1. Post-landing verification (2026-10-01): `bun test` 503/0
(bg-tasks 315/0), working tree clean on `fix/model-visible-rows`.

### Settled

| Q | Decision | Answer |
|---|---|---|
| Q1 | Scope behind the seam | **b** — Details fields + log/error body |
| Q2 | `commandFor` 80-char slice | **a** — delete it, return raw |
| Q3 | Multi-line commands in Details | **a** — show every line |
| Q4 | Bound on a wrapped field | **b** — cap rows, ellipsis on last |
| Q5 | Module placement | **a** — extend `overlay-layout.ts` |
| Q6 | Interface shape | **a** — one named function per policy |
| Q8 | Row cap value | **a** — 4 rows, fields only |
| Q9 | `OverlayTextMetrics` injection | **a** — keep it; module stays pi-tui-free and pure |
| Q10 | Who owns escape-stripping | **a** — the seam strips (`terminal-escapes.ts` stays the single implementation) |
| Q11 | `shortPath` | **a** — split; only its trailing truncation delegates |

### Q7 — SETTLED: **(b) take the first line, then truncate**

**What may a one-row list cell contain?** Q2(a) + Q3(a) together mean a *multi-line*
command reaches the *one-row* list cell. Measured against real pi-tui 2026-10-01:

    truncateToWidth("cd /x && for i in 1 2 3; do\n  echo two\ndone", 40, "…")
      -> "cd /x && for i in 1 2 3; do\n  echo \u001b[0m…"   <-- literal \n SURVIVES

A raw newline inside a single TUI row tears the border box and the column grid.
**(b) — take the first line, then truncate.** Honest: a one-row summary must not
present a three-line script as a single command. This also matches today's list
semantics, so the list is unchanged while Details becomes complete.

Consequence: Q6(a)'s "one named function per policy" needs **three** entry points, not
two — `fitRow()`, `fitField()`, `fitBody()`.

### Plan — all five steps DONE 2026-10-01

1. ✅ Answer Q7 — settled (b) before any code, as the step required.
2. ✅ `fitRow()`, `fitField()`, `fitBody()` in `overlay-layout.ts` (`e06e7fa`) —
   injected `OverlayTextMetrics` seam kept (Q9a); strip/wrap/row-cap live behind it.
3. ✅ `.slice(0, 80)` deleted from `commandFor` (`e06e7fa`), returns raw; the header
   comment records the latent bug (72-code-unit CJK banner measures 132 columns and
   the old slice returned it whole — 52 over budget).
4. ✅ All 9 `addWrappedField` sites go through `fitField`; log and error bodies
   through `fitBody` (`background-task-inspector.ts:1080`/`:1101`, error fit
   `9876620`); call sites no longer call `stripTerminalEscapes` themselves
   (grep: 0 hits outside the seam).
5. ✅ Tests landed: `overlay fit policies`, `firstLineSummary (one-row char budgets)`,
   `tasks overlay width invariant` describes; 35 seam references across 3 test files.

### Carried-forward constraints

- `truncateToWidth` is a **fitting** guarantee, not an **exact-fill** one:
  `truncateToWidth("日本語", 4, "…")` returns 3 columns. It never exceeds `n`.
  **Do not assert `visibleWidth(result) === n`.**
- `wrapTextWithAnsi` splits on `\n` into separate array entries, wraps each line
  independently, and preserves empty lines. Lines under the width round-trip
  byte-identically. Verified by execution, not by reading source.

### Also parked, unrelated to this round

- Width fix (`width: "85%"` → `width: 120`, dead `minWidth: 60` removed): live-verified
  in a real 172-col PTY — box 120 cols, gaps 26/26. **Committed `32ede0e` 2026-10-01.**
- Subagent regression test in `background-task-inspector.test.ts`: committed with the
  fix batch; suite green (503/0). **Hand-review still not recorded** — the one
  remaining caveat on this round.

### Investigation 2026-10-01 — was Q7 lost? ANSWER: no. It was sent one poll cycle later.

**Correction.** The first version of this section concluded "Q7 was never sent; the
Queue button was not pressed." **That was wrong.** Q7 arrived, carrying
`prompts[1]{… "q7: b" …}`, on the *following* poll task. No feedback was lost anywhere.

The real explanation is simpler than any of the four hypotheses tested: **queueing is
per-send, not cumulative.** q8–q11 had been queued and drained by one send; Q7 was
queued after that send had already been consumed, so it waited for the next poll. A
later poll returning a *smaller* `prompts[N]` than the number of cards on the page is
**not evidence of loss** — it only means the remaining answers had not been queued yet.

Revised findings:

- [x] **`bg_task action=status` truncates to the last 15 physical lines.** True, and
      independently demonstrated (a 40-line task surfaced only `line-26`…`line-40`).
      **But it did not touch the poll payload**, which is a few enormous lines and whose
      `prompts` rollup is emitted last and arrived complete every time.
- [x] **`lib/output-limits.ts` is not in this path.** Importers are exactly
      `bg-tasks/{task-state,background-task-inspector,chain-graph,subagent-output,
      pueue-process,chain-inputs}.ts`, `web-browser/index.ts`,
      `web-browser/core/limits.ts` and its own test. Nothing in the lavish CLI, the
      browser client, or the `<form>` handlers imports it.
- [x] **Q7's form was wired identically** to the four that arrived first: unique radio
      `name`, `queueKey`, `question` key, pre-checked default (`b`).
- [x] **No Lavish per-send cap.** `lavish-axi/dist/cli.mjs` returns
      `prompts: response.prompts || []` verbatim; the only `slice(0, N)` in that file is
      unrelated HTML/CSS comment scrubbing.

**Method lesson worth keeping:** the premature move was treating "the poll returned 4
of 5" as a defect before establishing that the 5th had been queued at all. The correct
check is *when was each answer queued*, not *how many came back*. A future round that
looks short should first be re-polled before being investigated as a loss.

**Standing hazard (still true, unrelated to this):** anything relying on `bg_task
action=status` for multi-line output is reading a 15-line tail. Where a complete
payload matters, say so rather than trusting the status view.

## Next (chain context inheritance + orphan-adoption — DONE; agent catalog Phase 2 is the current build target)

> SUPERSEDED by the Status index above (added 2026-10-02): the index declares
> agent catalog Phase 2 **deferred**, which overrules the "current build
> target" wording below. The section stays as the historical record.

> Status 2026-09-26: MVP chain items §1, §2, §4 all SHIPPED and LIVE-VERIFIED. §3 (Lavish HTML refresh) is optional and not yet done. §5 (chain inputs overlay) code is shipped; human-eye verification pending (V2 in Open verifications). §6 (--delay passthrough) SHIPPED 2026-09-26, Approach B — `task-label.ts`/`delivery.ts:PendingEntry.delay`/`index.ts`/`subagent.ts` + tests, live `Stashed{enqueue_at}`. `--priority` SHIPPED 2026-09-26 (both dispatch paths via `task-label.ts`). Current build target: agent catalog Phase 2 below.

1. **Hold chain context inheritance — PATCHED, needs `/reload` + chain test**
   (`index.ts`, `task-state.ts` + `task-label.ts` readers, `subagent.ts`): tail notification carries
   flat-graph ancestry (`<task-N>` + `<after>` edges, topo order, each id
   once — no fan-in duplication). Pending blobs extended with
   `chainAfter/completionInstruction/output/result`; written at dispatch,
   output stamped at flush (log may be cleaned by then), `chain:` walk is
   daemon-read-free. Caps: `LOG_LINES` 15/link, `BG_TASKS_CHAIN_GRAPH_MAX`
   10 (truncation marker). Failed/silent/timeout/vanished never enter.
   Live test: fresh hold → hold → follow-up, expect 3 `<task-N>` blocks.
   FIRST RESULT (109→110→111, 2026-09-24): graph shape CORRECT (both
   blocks, `<after>pueue:109</after>` edge, topo order, silent holds) but
   `<output>` MISSING in both blocks — queue-time capture raced the
   daemon (log not yet written at `pueue add` +instant). SECOND RESULT
   (112→113→114): still missing — held links never traverse the
   follow-up queue path, so the settle-time stamp never ran for them.
   Fixed: stamp held-link output at deliverTerminal time (terminal
   observed = log written). VERIFIED (116→117→118): both blocks carry
   `<output>` (GRAPH3_A_OK / GRAPH3_B_OK) + edges + instructions.
   Inheritance MVP PROVEN. Last-known-green post-C3: 136→137→138 full graph
   with outputs + edges (r3 Step 0); 145→146→147 through the new Delivery path.
   POST-C3 REGRESSION 2026-09-24 (164→165→166 AND 167→168→169): shape correct
   (topo order, `<after>pueue:164/167</after>` edges, instructions) but BOTH
   predecessor blocks MISSING `<output>`. Root cause: successor `after:` claims
   at dispatch time — before the predecessors complete — and the blobs were
   output-less when the tail walked them (held links park without traversing
   the follow-up queue stamp; claimed-successful holds confirmed + removed
   blobs at immediate delivery). FIXED in delivery.ts: (1) claimed-successful
   holds stamp output at delivery time (async readLog → stampBlob, closes the
   park-vs-queue gap); (2) confirmImmediate keeps the blob while a successor
   still references the id as chainAfter (tail walk reads stamped output;
   vanish cleans it once the daemon drops the task); (3) write-through
   checkVanish refresh ATTACHES chainAfter (sorted union) instead of last-write
   overwrite — the successor's chainAfter (= predecessor's chain only) no
   longer erases the predecessor's own edge when the claim races completion.
   Tests: delivery.test.ts +3 (ancestor-blob retention, chainAfter attach,
   reload no-re-deliver of retained blobs); suite 38/38. LIVE-VERIFIED post-fix
   (170→171→172, 2026-09-24, fresh process after /reload): both predecessor
   blocks carry `<output>` (POSTFIX_A_OK / POSTFIX_B_OK) + edges + instructions.
   Post-C3 regression CLOSED. RELOAD DEDUP FIX same session: retained ancestor
   blobs now carry persistent `deliveredAt` (confirmImmediate stamps it;
   isDelivered + reconcile + checkVanish honor it across /reload) — the 170/171
   duplicate immediate notes after reload no longer re-fire; confirmSilent
   stamps it too.
   (makes `hold` useful): when a successor claims held predecessors via
   `after:`, the tail notification carries the whole ancestry as a flat
   graph — one element per task, relationships as `<after>` edges — so
   history arrives push-style with the wake, zero extra tool calls.
   - Payload (inside existing `<background-task-notification>` wrapper,
     after tail's own fields, before `<directive>`):
     ```xml
     <task-100>
       <status>success</status>
       <command>echo HOLD_A_OK</command>
       <output>HOLD_A_OK</output>
       <completion-instruction>link A of hold-chain verification</completion-instruction>
     </task-100>
     <task-103>
       <status>done</status>
       <result>success</result>
       <command>echo MERGE_OK</command>
       <output>MERGE_OK</output>
       <after>pueue:100</after>
     </task-103>
     ```
     Flat graph chosen over nested `<inherited>` (nested duplicates shared
     ancestors at every fan-in; flat emits each id once in topo order,
     parallel + fan-in native via edge lists).
   - Carrier: pending-file blob per link (no label byte pressure, survives
     reload, both tools read it identically). Builder walks `chain:`
     ancestry from labels at tail-delivery time; both tools free (shared
     notifier in `index.ts`).
   - Caps: per-link output reuses `LOG_LINES` (15); max ~10 `<task-N>`
     blocks per notification, then `…truncated, see bg_task status`.
   - Exclusions: failed predecessor = chain dead (no inherit, notify
     immediately — already the rule); `hold-timeout`/`vanished` notes
     never enter the graph (events, not results); `silent` links carry no
     output (nothing to inherit).
   - Input side (successor *receives* context) — SHIPPED 2026-09-25
     (`collectChainInput` in `index.ts`, wired in `subagent.ts`
     `runSingleAgentBackground`; `collectAncestors` extracted from
     `buildGraph` in `chain-graph.ts` so the walk is shared exactly).
     Subagent successors with `after:` deps receive the ancestors' pueue
     logs as a prompt prefix — same `<task-N>` blocks the tail push
     renders, same bounds (`graphMaxLines` 15/link honoring
     `BG_TASKS_LOG_LINES`, `graphMaxTasks` 10 + truncation marker,
     failed/plain-silent/vanished excluded, `<after>` edges,
     XML-escaped, `<chain-context>` wrapper with read-only-data note).
     Precedence: ancestry first, then `Task:` (successor reads prior
     results before its own instructions). Bash successors get nothing
     (no prompt surface to prefix). Matrix for
     `bash (201) → bash (202) → subagent (203, tail)` — pueue log as context:

     | | 201 bash | 202 bash | 203 subagent |
     |---|---|---|---|
     | Input: receives prior pueue log? | No | No | Yes — prompt prefix with `<task-201>` + `<task-202>` (last 15 lines each, same shape as tail) |
     | Output: generates pueue log? | Yes | Yes | Yes — own result plus tail ancestry to parent |

     Design deltas from the matrix (all verified by probe, see below):
     - Reads are daemon-side by necessity (dispatch-time, predecessors may
       still run — stamped blobs don't exist yet; the R2Q2 tail-time
       verdict covers the push path only). Stamped blobs win when present
       (already-delivered predecessor).
     - Multi-id `pueue log` is poisoned: one ACTIVE id in the set makes
       finished ids return `(Pueue error) Failed to get log file handle:
       I/O error` — so one daemon call PER id (≤10/dispatch, best-effort;
       missing log = "no context yet", never a dispatch failure).
       `captureTaskOutputs` (batch) is kept for known-terminal sets only.
     - Walk is blob-only at dispatch (pending blobs carry chainAfter —
       daemon labels unreadable from the extension without a session-group
       status call); dead `collectByChain` helper deleted (defined, never
       called — walk follows edges, chainId affects render inclusion only).
     - `chain:"new"` tail with no `after:` gets no prefix (nothing to walk).
       Foreground `runSingleAgent` gets no prefix (background-dispatch only).
     - Tests: `chain-graph.test.ts` +2 `collectAncestors` (topo/fan-in/cap,
       vetoed-expand); suite 70/70.
     - LIVE-VERIFIED 2026-09-25: bash 199 (`E2E_FIRST_AAA`) → bash 200
       (`E2E_SECOND_BBB`, `deps:[199]`) → pi-shape 201 (`after:200`,
       `E2E_TAIL_OK` final assistant text extracted from the json log) —
       the prefix material (one log call per id) carries both outputs and
       the `chain:` edge ancestry the walk needs.
     - CODERABBIT FIXES 2026-09-25 (suite 77/77): truncation is
       seen-aware (exact-fit diamonds no longer report truncated;
       genuine overflow still does); dispatch-time `collectChainInput`
       skips non-terminal blobs instead of rendering success (tail push
       covers them at completion); summary first-line is trim-safe —
       running shows `output pending`, terminal-but-empty shows
       `(no output)`, status defaults to `pending`; subagent
       ancestors shaped via `extractSubagentFinalOutput` (marker
       `PendingEntry.subagentAgent`, old blobs degrade to raw) +
       `CHAIN_BLOCK_MAX_CHARS` 4k/block bound (total ~40k).
2. **Reload-orphan adoption test — PROVEN LIVE 2026-09-24 (pueue:173)**: `sleep 30` + `/reload` at ~26s (mid-sleep) → task finished post-reload, no wake until the next `agent_settled` (wake-seam behavior, not a bug in adoption — delivery sat queued with `deliveredAt=false`), then exactly one `ORPHAN_OK` follow-up with no `<output>`-less dupe; pending blob cleaned (173 absent), suite 48/48. Probes 139/141/143 confirmed non-counts (waiter-path deliveries). Reconcile-adopt + settle-flush path CLOSED live.
3. **Lavish HTML refresh** — SUPERSEDED 2026-09-27, do not redraw. §1–§4 diagrams + §8 table predate waiter/settled-flush/pending/hold-removal/vanish/Chains-section/WASD/bulk-restart/`b`-key/stopped-restart — every diagram is stale at the architecture level, not in details. Redraw cost exceeds value: `plan.md` is the source of truth, the two `.lavish/*.html` files stay for grill Q1–Q8 only. See `Lavish report drift` below (kept as the drift log).

4. **Chain-first declaration (hold-removal successor — SHIPPED 2026-09-24, plan `plans/2026-09-24-2002-feat-chain-first-hold-removal-plan.md`)**
   Forward-declared chains; chain-first as a logical `chainid` in `--label`, not a pueue group.
   - SHIPPED: U1 codec (`chainId`/`isTail` + `mintChainId`/`parseChainParam`), U2 dispatch enforcement on both tools (non-tail forces silent, stated in result), U3 Delivery classify (non-tail stamps + silences; tails follow-up), U4 graph collects by `chainid:` + `chain:` edges, U5 `hold` deleted from dispatch/schemas/UI (decode-only legacy), U6 migration (old `hold` → silent-with-output), U7 docs/help/plan.
   - LIVE-VERIFIED 2026-09-24: forward chain 167→168→169 (`chain d775b98ddc44`): non-tail links dispatched silent (forced, stated), tail follow-up; all three Success with labels `chainid:d775b98ddc44` (+`tail:1` on 169); blobs for 167/168 stamped (`CHAIN_A_OK`/`CHAIN_B_OK`, `deliveredAt` set) for the tail walk. Suite 48/48. Tail notification arrived as exactly one wake for pueue:169 carrying both ancestor blocks (`<task-168>` + `<task-167>`, each with `<output>`, instructions, `<after>pueue:167</after>` on 168) — no early wake from either non-tail link.
   - Remaining per plan verification contract: text-search sweep for hold seam — CLOSED 2026-09-25 (only decode-compat + history + no-op shim remain: `task-label.ts:23,130,137,213-217` decode preserves + dispatch rejects with migration error; `background-task-inspector.ts:18-21,107-108` deprecated alias + silent display; `index.ts:447-449,1062-1072,1193` no-op shim + U5 comments; tests `hold-removed` + `hold-migration` + stall-field stripping `delivery.test.ts:265-269`; 0 LoC). Mid-chain reload probe CLOSED (see below).
   - The race: `after:` declares the edge backwards (B→A) after A already chose its wake mode. `A = start(echo fast, follow-up)` finishes in ~3s → idle flush (~2s) delivers a turn and removes the blob; `B = start(..., after:pueue:A)` arrives too late to silence/inherit. Nothing retroactive can unsend A's turn. Fast tasks outrun chain declaration every time.
   - Why not a pueue group: groups are parallelism pools (slots, pause/start affect scheduling). One group per chain fragments the pool, needs create/cleanup lifecycle, and still carries no "silent except tail" semantics — the mapping would be re-implemented anyway. Wrong tool.
   - Minimal stateless version (no registry, no new daemon state — same statelessness as `chain:<ids>` today):
     - Chain creation = client-side id (`chain:new` → returns `chain:<uid>`). No server object, nothing persisted.
     - Every link carries `chainid:<uid>` in the label; only the tail carries the tail flag (`onCompletion:follow-up` + explicit tail marker). Dispatch enforces: non-tail links force `silent` regardless of requested `onCompletion`, stated in the result text. The LLM can't forget, and a 3s A can never notify because it was never allowed a wake mode.
     - Tail graph walk collects by `chainid:` + `chain:` edges instead of BFS from one tail dep — same rendering, no new store.
   - MID-CHAIN RELOAD PROBE CLOSED 2026-09-24: forward chain 170→171→172 (`chain 183c2b388e1c`, slow middle `sleep 45`), `/reload` while 171 ran. Exactly one tail wake for pueue:172 carrying both ancestor blocks (`<task-171>` with `<output>RELOAD_B_OK</output>` + `<after>pueue:170</after>`, `<task-170>` with `<output>RELOAD_A_OK</output>`) — no early wake from 170/171, no duplicate after reload, tail intact. Post-reload suite 48/48; pending shows 170/171 retained with stamped outputs + `deliveredAt`, 172 blob cleaned after delivery.
   - HOUSEKEEPING 2026-09-24: `pueue clean --successful-only` on the session group removed finished probes 167–173 (group empty); a `checkVanish([], SID)` pass removed the delivered ancestor blobs (167/168/170/171) as designed — delivered blobs are removed, never noted. Pending holds only other-session 154/163. Suite still 48/48.
   - Backstop for the old `after:`-only path: when B arrives with `after:A` and A is still undelivered (in `settledNotifyQueue`, un-notified), retroactively suppress A's send (drop from queue, mark silent). Covers "A dispatched follow-up 1s ago, B declared now". If A already delivered, B's result text says so + includes A's output inline — honest instead of silent.

5. **Overlay Details: Chain inputs row** (conditional, chain members only) — SHIPPED 2026-09-25, wired
   - Verdict: Yes — but scoped, not generic `Input`. Call it `Chain inputs` / `Inherited context` and show it only for `chainAfter`/`chainId` members. Generic `Input` for every task duplicates `Command`/`Task` and bloats the 90% non-chain case.
   - Why scoped-good:
     - Pros: chain wiring is invisible today (`Waits on` shows ids not context). You'd catch wrong `after:`/`chainId` before the tail fails. Reads already-stamped blobs (`delivery.ts:stampBlob`), same source as tail notification — no new daemon call.
     - Cons if generic: `bash` successors inject nothing today (plan Next §1 matrix: `bash→bash` Input=No), so `Input` would be empty/misleading. Full predecessor dumps = `15 lines * 10 tasks = 150 lines` in a 24-line Details window.
   - What it would show (reuse `chain-graph.ts:buildGraph` readers):
     | Task type                        | Details shows                                               | Source                           |
     |----------------------------------|-------------------------------------------------------------|----------------------------------|
     | non-chain #40                    | no Input row                                                | —                                |
     | middle `chain:d775b98ddc44` #42  | Input ← #41 + output preview (1 line / trunc) + instruction | pending blob stamped by Delivery |
     | tail fan-in #43 (after: #41,#42) | Input 2 upstream · #41 ✓ + #42 ✓ (30 lines)                 | same blob walk, topo order       |
     Still-running predecessor → `⟳ Running` + `output: (pending)` (honest, not stale).
   - Show `Chain` + `Chain inputs` only when `chainAfter`/`chainId` present; otherwise no row (no noise for non-chain tasks).
   - Content: topo-order upstream summary (`#id status · command preview → output first line` + `instruction`), total lines capped, full blocks remain in tail notification (`LOG_LINES` 15/link, `BG_TASKS_CHAIN_GRAPH_MAX` 10).
   - Running predecessor: `⟳ Running · output pending`; silent-vs-chainId rule mirrors `chain-graph.ts:linkFrom*` (plain `silent` excluded, `chainId` non-tail included).
   - Reuse `PendingEntry` stamped output (Delivery-owned); overlay never re-reads daemon log.
   - Cost: ~30 LoC: new `loadChainInputs: (id)=>PendingEntry|PueueTask` injected into `TaskInspector` (like `loadLog`), `chainAfter`/`chainId` check → skip render if absent, `boundedText`-truncate per-link. Zero new persistence.
   - SHIPPED 2026-09-25: `TaskInspector` takes `loadChainInputs?: TaskOverlayChainLoader` (`background-task-inspector.ts:154`, blob-only summary lines), `/tasks` overlay passes `(task) => chainInputSummaries(task, sessionId)` (`index.ts`). Unit tests cover `collectAncestors` walk only — loader wiring OPEN (see `Open live verifications` below for the human-eyes `/tasks` protocol; TUI-driven, flaky via herdr pane reads — the walk underneath is already unit-tested). **Code shipped; human-eye verification pending (V2).**
   - CODERABBIT FIXES 2026-09-25: same shaping as Next §1 (trim-safe
     first-line, `pending` default, non-terminal honest) — the overlay
     row shares the contract, not the code path.
6. **One-shot `--delay` passthrough — SHIPPED 2026-09-26, Approach B**
   - Background-management feature, both dispatch paths: optional `delay` param on both schemas (`bg_task start`, `subagent` background dispatch), shared via `task-label.ts` (`parseDelay`/`delayArgs`, same pattern as `parsePriority`/`priorityArgs` — one parser, both `addArgs` builders import it).
     `addArgs` gets `--delay <expr>` passthrough; non-delayed tasks keep
     existing unconditional waiter; delayed tasks skip waiter and rely on
     `agent_settled` flush (same mechanism as reload-orphan adoption, Next §2). Wired `index.ts:parseDelay→delayArgs→addArgs` + `noteDispatch {delay}` + `if (delayExpr===undefined) spawnCompletionWaiter` (skip `wait -q rc=124`); `subagent.ts` same; `delivery.ts:PendingEntry.delay` + `reconcile() stillDelayed = state==stashed && delay` skip waiter — `delayed-still-stashed` test `delivery.test.ts:104`; `task-label.test.ts:121` `parseDelay`/`delayArgs`.
   - Cost: ~15 LoC. No new persistence, no new daemon state. Live `pueue 4.0.4`: `--delay "10s" → {'Stashed':{enqueue_at:...}}` timed; `--stashed --delay` together `exit 0` same `Stashed{enqueue_at}` — not contradictory, `delay` stamps `enqueue_at` (`2026-09-26` probes `pueue add --stashed --delay`).
   - `--stashed`/`enqueue` NOT included (deferred separately, see Deferred section).
   - **State machine / slot accounting** (verified via `pueue status` + `task-state.ts`):
     - Dispatched → **Stashed** (not counted against 16-parallel slots; `queued` counter in footer includes stashed but running cap does not).
     - Delay expires → **Queued** (still no slot consumed; waits for a free slot).
     - Slot frees → **Running** (consumes one of 16).
     - This means the idle-flush path only needs to detect terminal transitions
       for delayed tasks — no special slot bookkeeping. The existing stall-detection
       logic already treats `stashed` as queued, so no changes needed there.
   - Implementation: on dispatch, if `delay` present → add `--delay` to
     `pueue add` args, skip `pueue wait -q`; `agent_settled`/`poll` flush delivers at terminal. No `delayed-set` — `PendingEntry.delay` is the marker.
   - Live-verify: `bg_task start --delay 5s "echo DELAY_OK"` → `Stashed{enqueue_at:+5s}` → `Queued` → `Success` within ~5s + poll, no early/late duplicate (Approach B).

## Known issues

- **Wake-seam turn half** (see Open live verifications V1 below): follow-ups arrive as terminal notifications, never as resumed turns, even with the idle re-arm fix. The queue drains only via settle flushes. Pi does not resume the agent to reply to a delivered follow-up — it sends a notification and waits for the next `agent_settled`. Content path is verified (output intact, blob cleaned); the turn-resume path is unverified. Manual verification protocol: V1 in Open live verifications below. This is a Pi-runtime behavior question, not a bg-tasks bug. No code change in this extension resolves it; it may require a change in Pi's core follow-up delivery.
- **`bg_task action=list` multi-line row tear — CONFIRMED live 2026-10-01, FIXED (committed `8cd8179` on `fix/model-visible-rows`).** Evidence bar met as prescribed: a 3-line command dispatched, `action=list` returned row 2 at column 0 with no `pueue:21 ::` prefix (template torn) and the command cut mid-word (`…original_command thr`) with no marker. The row builder is `index.ts:1233` (the earlier citation to `task-state.ts:336` was stale — `normalizeTask` passes the command raw). Fix, per Q7(b): `firstLineSummary()` in `overlay-layout.ts` (model-visible sibling of `fitRow` — first line, cut inside the budget with `…`, dropped lines counted `(+N lines)`, surrogate-safe) wired into three sites: the list row (extracted as `listRowLine` in `task-state.ts` so it is testable), the `bg_task` tool title (`index.ts:1553`), and the chain-inputs summaries (marker only — first-line policy unchanged). Live re-probe on restarted pi: `pueue:10 [running] age=2s :: echo PROBE_L1 (+2 lines)` — one physical row, counted. Suite 503/0, typecheck, gate clean. NOT fixed, by explicit decision (payload precedes the cut / freeform / storage-or-security bound): stall summary `:1190`, manual-stop `:1012`, commandPreview sites, worktree error echoes, forged-label warning `:530`, `task-label.ts` bounds. Still open: model-visible paths do not strip escapes (`modelText` only bounds length, `pueue-process.ts:53`) — recorded gap, scoped separately.

## Open live verifications — human-eyes only (0 LoC, opportunistic, no delegation)

- Status 2026-09-26: two items stay OPEN, both verifiable only by a human driving a live interactive session. No code to write, no herdr sibling delegation (rejected 2026-09-25: a sibling agent gets a different sessionId/group so it replicates the mechanism elsewhere instead of verifying this session; herdr `unknown`/`idle`/`done` states don't distinguish notification vs turn; the `/reload` step kills the observed agent; TUI overlay reads via `pane read` are flaky and prove the tool path, not the render).
- V1 wake-seam turn half: CLOSED 2026-09-27 as notification (fail, expected) — `sleep 30` + `/reload` mid-sleep → exactly one terminal `<background-task-notification>` (no resumed turn), then `status` done/success + `pueue log` `RELOAD_TURN_OK` intact + `clean` hygiene. Content path verified, turn-resume path stays unverified: Pi sends a notification and waits for next `agent_settled`, never resumes the agent. Pi-core runtime behavior, not a bg-tasks bug; no extension code resolves it. (Prior pueue:173 orphan-adoption `ORPHAN_OK` same verdict.)
- V2 Chain-inputs overlay: protocol — dispatch a short chain (`after:` + `chain:"new"` tail), open `/tasks` Details on a middle and the tail link: members show the `Chain inputs` row (topo-order upstream summaries + instruction, still-running shows `output pending`); non-chain tasks show no row. Pass = row present/absent exactly so; failure reorders Phase 2 work, never scheduling.
- Hygiene: one probe at a time, same-session group only, `pueue clean` after; record pass/fail inline and close this section when both pass.

## Cancelled: active stall reminders/batcher — SUPERSEDED 2026-09-25 by passive stall (was Deferred/REMOVED 2026-09-24)

- Cancelled, not deferred. Hold reminders are moot (`hold` dispatch removed U5/U6 — nothing to remind on); the running-quiet batcher is superseded by the shipped passive stall below. Do not reintroduce timers / `PendingEntry` mutation / `setInterval` / batcher.

- Removed from `index.ts`: `sampleRunningQuiet`, `dueHoldLine`,
  `dueQuietLine`, `flushStallBatch`, `collectStallBatch`, `StallLine`,
  `isStalledForFooter`, `stallThresholdMs/stallKindLabel/stallActionHint`,
  `hashOutput`, `holdRemindedTasks`, `terminalAt`, `HOLD_*`/`STALL_*`
  imports, `stalled` footer badge, `<status>stall-batch</status>`,
  `held-timeout` notes. `deliverTerminal` hold path is now a pure park
  (`if (held) return` — no reminders, no expiry). Abandoned holds sit in
  the footer until claimed or cleared with `c`.
- (Historical: the pre-C3 `pueue-adapter.ts` kept `HOLD_*`/`STALL_*` exports + blob fields
  dormant for old-blob compat. C3 deleted the adapter; `delivery.ts` strips
  stall-era blob keys on write.) Dormant blob fields
  (`heldSince/holdReminders/holdNextAt/stallHash/stallAt/stallSampledAt/
  stallNotified`) are stripped, not preserved — old blobs degrade
  to inert extra keys; removing them breaks nothing.
- Evidence: `pueue:119` re-emitted `reminder 2 of 4` hundreds of times
  (elapsed 5m→41m, count never advanced). `dueHoldLine` stamped
  `holdNextAt` via `updatePending` — a no-op once the blob is gone —
  pinning `nextAt` at `since+5m` forever; post-`4 of 4` expiry re-nagged as
  `1 of 4`. Structural, not a typo. (Q2 design below kept for reference.)
- Re-entry (closed): only on concrete evidence the passive view is insufficient, as one atomic unit (clock + single-flight + dedupe verified by log together) — never timers alone. The old per-blob clock/single-flight/dedupe criteria below are kept as history.
- (Q2 design, kept for reference):
   - Scope: `hold` (this proposal) + `running`-quiet (earlier plan:
     log-growth sampler 60s, commands ~5m kill-suggested, agents ~15m
     inspect-first). Queued/paused/stashed out of scope.
   - Hold backoff (value decays → exponential): `delay(n) = min(60m,
     5m * 2^n)` + ±20% jitter, `n` = reminders sent. First nudge 5m,
     then ~10m/~20m/~40m (~75m total). Persist `{heldSince,
     reminderCount, nextReminderAt}` in the pending-file entry. Claim
     resets count (re-hold starts fresh).
   - Expiry by **max-retries-count, not wall-clock**: `BG_TASKS_HOLD_MAX_REMINDERS`
     (default 4) → auto-release to plain `done/success`, pending removed,
     footer clears.
   - Grouped batcher: one notify-only message per flush tick for ALL due
     stall nags (cap ~10 lines + "…and N more, see /tasks"). High-value
     events stay solo: held-fail, first completions, vanish notes.
   - Never auto-kill; all knobs env-tunable; `silent` tasks skip tracking.

## Passive stall (queued-only, stateless) — SHIPPED 2026-09-25, REVISED 2026-09-26 to queued-only 15m unified

- Scope: passive only — derive `age = now - startedAt` at read time from `taskTiming().startedAt`, no timers / `PendingEntry` mutation / `setInterval` / batcher / `pueue log` polling (keeps the pueue:119 spam lesson). No `PendingEntry` fields added.
- Unified threshold 15m for both shell and agent (`BG_TASKS_STALL_COMMAND_MS` default 15m, `BG_TASKS_STALL_AGENT_MS` default 15m, env-tunable; previously 5m/15m split was for footer polling — noisy for builds, unified under queued-only). Skip `silent`/`hold` (same rule as `chain-graph.ts:linkFrom*`) and non-active states; queued/terminal never stall. `dev-server` long-runners should use `onCompletion=silent` to opt out. Sorted longest→shortest.
- No footer, no poll: `footerText()` shows counts only (`running/queued/failed`), no `· N stalled` badge and no `stallSummary` walk on the 3s `refreshFooter()` tick.
- Queue-gated tool output only: `bg_task start` that lands `queued` (`running>=parallel`, default 16 per `BG_TASKS_PARALLEL`) appends `stalled (>15m — N): pueue:ID age cmd; …` plus the existing `capacity:` backpressure line. `bg_task list` no longer shows stalled markers/lines; `/reload` safe, stateless.
- Unified parallel approved: single group `pi-bg-tasks-s-<hash>` per `sessionId × PUEUE_PROFILE`, `task-state.ts:PARALLEL` default `4 → 16` (`BG_TASKS_PARALLEL` env remains the override). Hard `8+8` split rejected — fragments throughput worst-case `14+2 → 8 running + 6 idle` for unpredictable LLM burst mix; 2 groups also doubles daemon/group/lock surface and breaks `chain: → after:` + `chainId` single-group invariant. If starvation proves real, prefer soft reserve/borrow (e.g. `16 unified, reserve 4+4`) not hard partition.
- Status: REVISED 2026-09-26 (`task-state.ts` both defaults 15m, `index.ts:footerText` stall badge removed, `index.ts:handleAction start` queued branch appends sorted stall line, `list` stall removed; `stall-summary.test.ts` updated for unified 15m). Log-growth sampler stays deferred (needs `pueue log` polling + hashing, never built).

## Decided: unified parallel 16 per session group — SHIPPED 2026-09-25 (was APPROVED)

- Single pueue group per Pi session (`pi-bg-tasks-s-<hash>`), `PARALLEL` default bumped `4 → 16`, tunable via `BG_TASKS_PARALLEL`. No `8+8` hard split. Rationale recorded in passive stall section above. Applies at group creation; pre-existing daemon groups keep their old slot count until recreated.

## Decided: single tmp root, no migration — SHIPPED 2026-09-26

- `bgTasksTmpDir()` (`task-state.ts`): `<tmp>/pi-bg-tasks/` holds pending blobs (`pending-<hash>.json`), settled outbox (`settled-<hash>.json`), group lock (`group-<hash>.lock/`), prompt dirs (`prompts-*/`, `prompts-bg-*/`). One owner, same pattern as the label codec — every tmp file this extension owns crosses one function instead of scattering `pi-bg-tasks-*` / `pi-subagent-*` entries across `/tmp`.
- No migration from the old flat paths. Why: (1) blobs are delivery hints, not data — a missing blob still delivers via the 3s poll `observe`; only the wake-mode tailoring degrades, no result is lost (`pueue log` is source of truth); (2) strays are self-cleaning — `/tmp` is OS-reaped, old names are never written again; (3) migration (~30 LoC + tests for read-merge-collision handling) costs more than one-time single-user debris; (4) no cross-version contract — nothing outside this extension reads these files (`sessionId` filtering already isolates). If strays are seen in `/tmp`, they are safe to delete.

## Deferred: conditional file trace (background-management only) — RESEARCHED 2026-09-27, NOT SHIPPED

- **Proposal:** `BG_TASKS_LOG=/tmp/<parent>/<sub>/bg-tasks.log` opt-in file trace.
- **Verdict:** DISAPPROVE literal. CONDITIONALLY APPROVE amended: reuse `bgTasksTmpDir()=join(tmpdir(),"pi-bg-tasks")` → `trace/` child, lazy only when requested; gate by path-aware `BG_TASKS_DEBUG=/path` or `BG_TASKS_TRACE_FILE=/path` (`1|true` keeps stderr-only for back-compat; `BG_TASKS_TRACE=1` defaults to `join(bgTasksTmpDir(),"trace",`bg-${hash}.log`)` with same `GROUP\0PUEUE_CONFIG_PATH\0PUEUE_PROFILE` hash as pending file). Do not mint `BG_TASKS_LOG`.
- **Scope:** `delivery.ts`/`index.ts` host wiring (`observe`/`reconcile`/`vanish`/`flushable`/`waitForId`, stall `queued>15m` line). No `subagent.ts` JSON stream/model keys. Line = `ISO session:short pueue:id state→state` + `boundedText(4k)` + `appendFileSync` per batch, ~1MB rotate keep `.1`, redact `apiKey/Authorization`, `mkdir 0700` + `lstat/uid/chmod` same as `bgTasksTmpDir()`.
- **Retention:** ephemeral (`tmpdir` OS-reaped). Persistent opt via same var → `join(getAgentDir(),"logs","bg-tasks.log")`. No cron.
- **Sandbox:** reuse `bgTasksTmpDir()` → no new `nono --allow`; fresh `/tmp/whatever` would need `nono run --allow`.
- Why needed: `console.error` lost on `reload` before flush (vanish 97/98, 170→171 retention, `wait rc=124` for `--delay`). Why gated: preserves stateless/single-file invariant, no factory timer/watcher per `docs/extensions.md`.
- Gate to ship: one concrete `tail` probe proving reload-loss → file recovers; ~40 LoC sketch above.
- **2026-10-19 update — the gate is spent and the premise narrowed.** The
  probe exists (`.tmp/reload-loss-probe.ts`, 6/6, gitignored local evidence) and
  proved reload-loss, but
  the "file recovers" half was simulated *inside the probe's own `readLog`*:
  the probe wrote the payload to a file before hanging, which no production
  code path does. The real window is a process death while `pueue log` is in
  flight — nothing has been captured yet, so a trace file cannot hold it. The
  drop is now fixed by persisting the capture gate and re-reading the log
  after reload (`delivery.ts` `persistOutbox` + `resumePendingCaptures`). What
  remains for this item is the diagnostic event log (`ISO session:short
  pueue:id state→state` + `boundedText(4k)`) that survives reload for cases
  where `console.error` is gone — useful, but no longer a delivery fix, and
  not approved for build.

## Explicitly not next

> Tagged to match the Status index: `DEFERRED` has a re-entry gate,
> `REJECTED` does not, `OUT OF SCOPE` belongs to another track. See the index
> tables for the gates themselves.

`DEFERRED` DAG engine, daemon-side output piping, dynamic mid-run enqueue,
array-command chains, timeout params, `onFailure`/`onManualStop` params
(DEFERRED per the Status index; no re-entry gate recorded).
`REJECTED` Cron / recurring scheduling — stateful by nature, breaks the stateless
single-file invariant. `DEFERRED` (gate: shipped under another name) One-shot
`--delay` moved to Next (Approach B); `--stashed`/`enqueue` deferred as a
separate lifecycle feature.
`OUT OF SCOPE` C5 AgentCatalog + C6 SubagentReport: PARKED until delivery lands
(r3 Step 4). Worktree management: separate `worktree.ts` track, out of scope here.
`REJECTED` Generic `BackgroundManager` abstraction over pueue — 2026-09-24: keep
`pueue-*` naming. C3 already isolates swap surface to 4 files (`pueue-process`/
`session-groups`/`task-state`/`task-ops` + `delivery` `waitFor` injection). No
second backend = wrong abstraction; extract `TaskBackend` only when a 2nd impl
exists. See r3 C3.

## Pueue feature coverage analysis (v4.0.4 research, 2026-09-26)

### Already covered

- `--after` / `--group` / `--working-directory` / `--label` / `--print-task-id` ✓
- `--priority` ✓ (`parsePriority`/`priorityArgs` in `task-label.ts`, both dispatch paths: `bg_task start` + `subagent` background dispatch)
- `--delay` ✓ (`parseDelay`/`delayArgs` in `task-label.ts`, both dispatch paths: `bg_task start` + `subagent` background dispatch; `Stashed{enqueue_at}` timed, Approach B skip `wait -q rc=124` → `agent_settled` flush — SHIPPED 2026-09-26)
- `pueue wait -q <id>` waiter path ✓
- `pueue clean` (successful-only + full) ✓
- `pueue kill` ✓
- Chain-first forward-chains (`chain:"new"` + `tail:true`) ✓
- Hold-seam, vanish, pending-file persistence, delivery flush ✓
- Passive stall (queued-only, unified 15m) ✓
- Unified parallel 16 per session group ✓
- Chain-inputs overlay row ✓
- Duplicate-running-command block with explicit `pueue:<id>` naming ✓
- Agent catalog Phase 1 (JSON inline) ✓
- `pueue restart --in-place` referenced in failure convention docs (line 77), but NOT exposed as a tool action

### Tier 1 — one-line additions, high signal, minimal cost

| Feature | pueue CLI | Current status | Effort |
|---|---|---|---|
| `--priority <n>` on `add` | `-o, --priority <PRIORITY>` — higher number runs sooner when slots free | SHIPPED 2026-09-26 — background-management feature, both dispatch paths via `parsePriority`/`priorityArgs` in `task-label.ts` (same pattern as `parseAfterIds`). | ~5 LoC, shipped |
| `pueue restart` action | `pueue restart [-i] [-s] <ids>` — re-enqueues failed/successful/stopped tasks; `-i` reuses same id (overwrites log), `-s` stashes the restarted copy | SHIPPED 2026-09-26/27 — single + bulk opt-in `-i` (~200 LoC: `index.ts` action branch + `restartClosure failed/all` + `delivery.ts:resetForRestart` + overlay `r`/`b` modal). Restartable: any `done` incl. stopped (`killed/removed/cancelled` — daemon accepts `restart -i` on all done; `a4ac879` live `restart -i 26` on Killed → Running, label preserved). `stashed`/`queued`/`running`/`paused` (`isActiveTask()`) rejected. `--delay` stashed tasks become restartable only after `Done`. | shipped |
| `pueue follow` action | `pueue follow [-l <lines>] <id>` — live `tail -f` stream of a running task | DEFERRED — running-only `tail -f` streaming. Current `pueue log --json --lines 15` poll (`POLL_MS 3s` in `background-task-inspector.ts` + `index.ts:status`) covers LLM loop (`fail→inspect→restart→verify`); `follow` is human watch path, only if demanded. | ~20 LoC new streaming action |
| `pueue send` action | `pueue send <id> <input>` — pipe `'y\n'` into an interactive process (apt install, sudo, etc.) | Not exposed. DEFERRED — stall probe + interactive-stdin use cases under research (see Deferred section below). | ~15 LoC if shipped as standalone action |

**Recommendations:**
- `--priority` — SHIPPED 2026-09-26. Optional numeric field on both tools (`bg_task start` `priority`, `subagent` `priority`) — background-management feature, not subagent-only. Shared via `task-label.ts` (`parsePriority` validates 0–100 int, drops garbage; `priorityArgs` builds CLI args). Zero new behavior beyond queue ordering; no waiter interaction, no edge cases. Default 0 (pueue default), range cap 100.
- `pueue restart` action — SHIPPED (single + bulk + stopped, rows 2/5 + `a4ac879`). `bg_task action=restart id=pueue:N [bulk:true]` (`session` scope via `scopedTasks` + `taskId()` parse; `onCompletion`/`chain` params forbidden — label `chainid`/`tail`/`chain:after`/`group`/`priority` preserved) gives `fail → inspect → restart-in-place → verify` loop. Restartable: any `done` incl. stopped killed/removed/cancelled (daemon accepts `restart -i` on all done — proven live `restart -i 26` on Killed → Running); `stashed`/`queued`/`running`/`paused` rejected with actionable error (`pueue:${id} is ${state} — only done tasks can be restarted`). New-id mode + `-s`/`after:` remap deferred (breaks `after:pueue:old` graph). Overlay: `r` single entry, modal `r`/`R`/`y` = single, `b`/`B` = bulk (`failed` red / `all` green re-run / stopped re-run).
- `pueue follow` action — DEFERRED, ship last. `pueue follow -l <lines> <id>` streaming via `spawn` + `AbortSignal` (~20 LoC, no `Delivery`/`PendingEntry`/`waitFor`). Where: overlay Details `f` when `state==running` (human `tail -f` for dev-server/build/`gh pr checks` >15 lines/s); optional `bg_task action=follow id=pueue:N [lines=50]` for LLM streaming. Not for `queued`/`stashed` (`--after`/`--delay` gated — `I/O error`) or `done` (`pueue log` suffices). Distinct from `pueue send` stall probe. Worth only if human asks.
- `pueue send` action — DEFERRED. Two potential use cases identified, both need research before shipping: (A) stall probe for bash tasks — send `\n` to running task and observe output delta to detect stuck-interactive processes; (B) interactive-stdin — the only original justification, rejected by agent-autonomy principle but may resurface via the stall-probe path. Build only when evidence supports one.

### Tier 2 — single dispatch-flag additions, moderate value

| Feature | pueue CLI | Current status | Effort |
|---|---|---|---|
| `--immediate` on `add` | `-i, --immediate` — skip the queue, start right away | Not exposed. Tasks always go through the parallel slot queue. | ~5 LoC (one flag) |
| `pueue pause` / `start` | `pueue pause <id>` / `pueue start <id>` — freeze a running task, resume it later | Not exposed. Can't throttle a task mid-run. | ~20 LoC two new actions |

**Verdict:** Neither shipped. `--immediate` conflicts with queue semantics the extension is built around; foreground mode (`background:false`) covers instant-execution needs. `pause`/`start` adds a whole new state machine; the parallel-slot queue already throttles compute via `BG_TASKS_PARALLEL`.

### Tier 3 — deferred / rejected

- `--stashed` / `enqueue` — deferred (see Deferred section below). Same waiter-blocker as `--delay` (`pueue wait -q <stashed>` rc=124) but operationally different: `--stashed` tasks never auto-enqueue, requiring a human `pueue enqueue` — a separate lifecycle feature. Approach A/B from Deferred section would apply if shipped. Manual path: `pueue add --stashed` + `pueue enqueue` from shell.
- Cron / recurring — rejected. Inherently stateful, breaks the stateless single-file invariant. True cron belongs in system cron/systemd or a pueue fork.
- Group management (`pueue group add/remove/parallel`) — rejected. Each session already gets its own group; cross-session group sharing isn't a pi use case.
- `pueue send` as stall probe / interactive-stdin — see Deferred section above. Standalone action deferred; needs concrete evidence.

### Research backlog — need further research (added 2026-09-26, after Pueue feature coverage v4.0.4)

> Gate: only `Importance >=Med` + `Complexity <=Med` + no new persistence/state machine. Each row is a hypothesis with an evidence bar to promote → `Next` or demote → `Explicitly not next`. Prevents the `pueue:119` spam lesson: research before timers/polling. Promotion rule: one concrete live probe + code sketch in this table before any LoC.
>
> Stalled/Queued note (2026-09-26 live `pueue 4.0.4` probes): `--priority`/`edit`/`switch` are `Queued`-only scheduling. With `PARALLEL=16` (`task-state.ts:14`) `Queued` only when `running>=16` or `chain:after:`/`delay` gate (window ~`POLL_MS 3s`). Live: `--stashed` → `{'Stashed':{enqueue_at:None}}` indefinite; `--delay "10s"` → `{'Stashed':{enqueue_at:...}}` timed (`Stashed→Queued→Running→Done`); `--stashed --delay` together `exit 0` → `Stashed{enqueue_at:...}` — not contradictory, `delay` just stamps `enqueue_at`. `edit: Only stashed or queued` + `$EDITOR` temp-file only, no `--command` (`edit --help`); `switch: Only works on queued and stashed` (`switch --help`); `--priority`: `higher number, faster it will be processed` (`add --help`), `Prio` column stored at `add` even if `Stashed`, dequeues only when `Queued` contends. `prio-test --parallel 2` proved `Queued 1 LOW` vs `99 HI`; `prio-sched --parallel 1` proved `HI 99` jumped ahead of earlier `sleep pri 0`. At 16, LLM burst rarely exceeds cap → 0 `Queued` → all three near-noop without `add --stashed` window.
>
> Stash-running probe (2026-09-26 `edit-probe --parallel 1` live): `add 'sleep 60' → 18 Running; pueue stash 18 → The command failed for tasks: 18` (stays `Running` — `stash [TASK_IDS]...` only stashes `Queued`, `Running` rejected); `EDITOR=cat pueue edit 18 Running` → `You can only edit a queued/stashed task`; `pueue pause 18 → Paused` then `EDITOR=cat pueue edit 18` → same `You can only edit a queued/stashed task` — `Paused` also rejected. So a running task **cannot** be converted to `Stashed` to edit it; LLM fix for running typo is `kill` + `add` / `restart -i` (`single r` Already covered), not `stash→edit`. This is why `edit`/`switch` need the task to *start* stashed — no retroactive hold.
>
> Verdict on `--priority` (already SHIPPED `task-label.ts:parsePriority`/`priorityArgs 0-100` per `Pueue feature coverage Already covered`): **retain — do not remove**. `~5 LoC` wire, zero runtime cost when `Queued==0` (stored `Prio` column, dequeues only on contention), no new persistence/state machine, no `withGroupMutationLock`/`GC` debt. `switch`/`edit` would be the `priority`-free reorder alternative — parked there already. Removing `priority` churns `bg_task` schema for zero gain and would re-add `Queued` reordering later anyway. Keep idle until `Queued` contention proves it (stay `Already covered`, not a `Next` build).

| Candidate (from audit #) | pueue CLI | Why research-worthy | Validation before build |
|---|---|---|---|
| `edit` #18 — `skip→research` (parked — gate on `stashed`) | `pueue edit <ids>` | High→Low at `PARALLEL=16` — `Queued` only when `running>=16` or `chain:after:`/`delay` gate (window ~seconds). `edit: Only stashed or queued` + `$EDITOR` temp-file only, no `--command` CLI, `Running`/`Paused` rejected (`edit --help`); `pueue stash <Running>` → `The command failed for tasks: 18` (live `edit-probe`). `remove+add` already preserves `chainId`/`chain:after` stateless, `Running` fix is `kill`/`restart -i`. | Live `edit-probe`: prove `Running`/`Paused` rejected (`You can only edit a queued/stashed task`), no CLI flag (`EDITOR=sed` hack), label preserved — **gate on shipping `add --stashed`/`enqueue` first**; without `Stashed` start-window near-zero ROI at 16 and `Running` cannot be retro-stashed. |
| `switch` #19 — `skip→research` (parked — gate on `stashed`) | `pueue switch <id1> <id2>` | Med→Low at `PARALLEL=16` — `Only works on queued and stashed commands` (`switch --help`); `Queued` only when `running>=16` or gate (`chain:after:`/`delay`), depth typically 0-2 at 16 so nothing to reorder vs shipped `priority`/`task-label.ts:parsePriority 0-100`. `Running` cannot be stashed either (`pueue stash <Running>` fails). | Live `edit-probe`: prove `Queued`/`Stashed` only, no `Running`/`Paused` effect — **gate on `Stashed`/proven `Queued` backlog**; otherwise churn for zero backlog. |
| `env` #20 — `skip→research` | `pueue env set/unset` | Med / Low — injects secrets without leaking into `command`/`label`; pairs with `varlock`. | Test env survives `restart -i` + `chain:` walk; no log leak. |
| `follow` #14 — SHIPPED 2026-09-26 | `pueue follow -l` | Med / Low — opt-in `f` on expanded `running` Details (`pueue-process.ts:followArgs`/`spawnFollow`, `inspector:startFollow/stopFollow`): single stream, `boundedText 4k`, re-render every 10th chunk, killed on selection/esc/kill/restart/clean/dispose; errors + stashed/done exit fall back to poll. Live: `FOLLOW_LINE_1..8` streamed, stashed `follow` no-output `exit 0`, missing id `doesn't exist`. Polling stays default (all states, no child). |
| `send` stall-probe #15 | `pueue send <id> \n` + `log` delta | Low-Med / Low — passive stall today only flags `queued >15m` at `start` time, misses `running`-stuck `apt`/`sudo`. | Prove `send \n` to non-interactive `bash` is noop; `log` before/after delta distinguishes. |
| `bulk chain restart` #R — `collectDescendants` | `pueue restart -i` × N (topo) | Med / Low-Med — `single r` + hint exists; `R` bulk saves N round-trips on diamond `A→B,C→D` (`A Failed` → 3× `FailedDependency`). | Prove `100% stateless` loop: `1× status --json` → `collectDescendants` scan `chainAfter∋id` (mirror of `collectAncestors`) → Kahn topo `upstream-first` (else B `Queued(--after)` → instant `FailedDependency`) → `N× restart -i` + `resetForRestart` + `1× stampDaemonCreatedAt` batch; probes: diamond, `B before A` fails, `/reload at k=2/4 → retry`. |

| stale-session #S — `SHIPPED 2026-10-02` as age-TTL group expiry (`3e0e165`; detail: `Stale session cleanup` section below) | `pueue clean --group` / `group remove` | Red-team #1 measured live: 79 groups, 78 zero-row, growing ~2/day; the pid-liveness janitor was researched and **dropped** (pi writes no "closed" fact + resume reuses the session id under a new pid). Shipped rule: close a group with **zero active tasks** once every row is **> TTL days** old (default 3). | Probes paid: TTL boundary, preserve-set union, refusal/race tolerance, abort points, and a live end-to-end proof on an isolated daemon. Two-tier success-vs-failure TTL deliberately not built (decided flat). Row-less logs (~150 MB) remain a separate track. | 
Keep parked (= `DEFERRED` per the Status index — each has its gate in the table above): `stash`/`enqueue --delay` (manual `pueue enqueue` suffices — live: `Running`/`Paused` cannot be retro-stashed, `Queued 19 → Stashed` ok but `Running 18 → stash` fails), `pause`/`start` (parallel queue throttles), `status` query DSL (client filter suffices), `parallel`/`group` manual, `reset`/`shutdown` (destructive per Boundaries). `priority` stays `Already covered` (retain, idle). No `bg_task --stashed` until a concrete draft-queue (`prepare 5 → review → edit/switch → enqueue`) demand appears — at `PARALLEL=16` LLM wants `Running` now, not hold. |`

## Stale session cleanup — pid janitor DROPPED 2026-10-02; replaced by age-TTL group expiry (SHIPPED `3e0e165`)

> Status 2026-10-02: research closed and the decision shipped as `3e0e165`. This section
> records why the pid-liveness janitor was dropped and what replaced it, plus the
> evidence bar it was built against.

### Why the pid-liveness janitor was dropped (the crux: "how do we know a pi session is closed?")

**Answer: pi cannot tell you, and nothing durable survives SIGKILL.** Verified against cloned `main` (commit `7fbbd5f`, version 1.0.0 = installed) plus the local bundle:

| Candidate signal | Verdict | Evidence |
|---|---|---|
| A "closed" record / terminal entry | **Does not exist.** Entry-type union is exhaustive and contains none; `dispose()` writes nothing; files just stop mid-conversation | `session-manager.ts:57-197`, `docs/session-format.md` |
| Lock / owner / pid file | **Does not exist.** Sessions are unlocked append-only JSONL (`openSync(w)` + `appendFileSync`). On this host: 317 sessions, **1** `.lock`, 0 bytes, 55 days stale | `session-manager.ts:1125-1180` |
| `session_shutdown` as the gate | Fires on `quit`/`reload`/`new`/`resume`/`fork` + SIGTERM + SIGHUP. **Not** on crash; **cannot** on SIGKILL; print/RPC register only SIGTERM+SIGHUP so **SIGINT skips it** | `types.ts:791`, `print-mode.ts:47-76` |
| Session file existence / mtime | **Useless** — a dead session's file is identical to an idle live one's; files persist forever | `SessionManager.list` sorts by mtime, no liveness field |
| `/proc` argv scan for the session id | **Weak** — `--continue`/picker resumes put no id in argv; absence proves nothing | `main.ts` resume path |
| RPC to a running pi | Confirms *alive* only; dead sessions never answer | `docs/rpc.md` |

The only kernel-truth proxy is process liveness, and it has an unfixable hole: **`--continue`/`--resume`/`--session` resurrect the SAME session id in a NEW process** (`sessionStartEvent:{type:"session_start",reason:"resume",previousSessionFile}`; a fresh `--continue` even reports `reason:"startup"`). A resumed session is alive, but its old tasks carry a dead pid, so any foreign pid sweep reads a **live** session as dead and can destroy undelivered results. `/reload` is a second trap: shutdown+start with the **same pid and same session id**. `/proc` start-time hardening does not help — it proves pid identity, not session liveness.

Two advisors (`bansos/muse-spark-1.3-contributor-free`) disagreed on the surface: the worth-it advisor recommended dropping the pid janitor outright; the detection advisor ranked pid+`kill -0`+start-time #1 (kernel truth, survives SIGKILL) but did not model resume. The resume evidence above settles it. **Both advisors' load-bearing claims were re-checked by hand; where sources conflict, local install + v4.0.4 source win.**

### Measurements (live, 2026-10-02)

| Signal | Value | Consequence |
|---|---|---|
| Groups / zero-row | 79 / **78** (~+2/day) | the growth to bound |
| `pueued` threads / RSS | **6 / 5.6 MB** | empty groups are nearly free in daemon resources |
| `task_logs/` | 198 files / **150 MB**; 50 logs > 1 MB (subagent `--mode json` streams, 4.5-15 MB) ≈ **125 MB** | log bytes, not group count, is what a TTL must bound |
| Logs with **no task row** | **195** | a TTL sweep would **not** reclaim the 150 MB; likely a historical `pueue reset` (drops rows without `clean_log_handles`). TTL bounds *future* accrual only |
| Orphan RUNNING tasks | ~2/day, each a live leaked process (e.g. a `lavish-axi poll`) | real cost — but unsafe to auto-kill (see below) |

### DECISION — age-TTL group expiry

Sweep at `session_start`, inside `withGroupMutationLock`, behind `BG_TASKS_JANITOR=0`:

1. **Eligibility predicate** — group name matches the `pi-` session prefix; **not** in the preserve set; and either
   - **zero task rows of any state** → eligible immediately (the ~2/day growth), **or**
   - **zero ACTIVE tasks** *and* every row's `end` older than the TTL (default **3 days**, `BG_TASKS_JANITOR_TTL_DAYS`). "Active" = `running`/`paused`/`queued`/`stashed`, gated **explicitly** rather than by relying on those rows lacking an `end` timestamp.
2. **Action** — `pueue clean --group <g>` then `pueue group remove <g>`. The daemon refuses `group remove` on any non-empty group (`group.rs:62-63`, probed), so the safety invariant is enforced by pueue, not by us; keep the existing post-clean emptiness verify (`task-ops.ts:68-71`).
3. **Preserve set** — the current session's preferred **and** legacy groups (`resolveSessionGroups` unioned with `preferredSessionGroup` + `legacySessionGroup`), and the `session_start` caller guards on `if (sessionId)` — so the janitor cannot run with an empty preserve set.
4. **Races** — tolerate refusal and "already gone" as outcomes, never as errors; hold the cross-process group lock so a concurrent dispatch cannot slip a task in between.
5. **Cost** — one machine-wide `pueue status --json` (already returns each task's `group` + `end`), age computed locally. ~40-60 LoC. No label codec, no `/proc` reads, no new state, no claim file.

**Deliberately NOT in scope:** pid stamping, auto-`kill` of orphan RUNNING tasks, the blob gate, the 30 s claim file. Probe V-A from the 2026-10-01 round is **closed YES** — `session_start` is emitted mode-independently (`sessionStartEvent ?? {type:"session_start",reason:"startup"}` → `extendResourcesFromExtensions`), so subagent children (`pi -p --no-session`) do fire it; the claim file only ever damped a sweep storm the reduced scope no longer causes at this volume.

**Why orphans get a hint, not a kill** — considered and **not proposed**: dead-session *detection* is unreliable, and this design has no trustworthy signal for it. A hint can be wrong for free, but only if there is something to warn *about*; the value would have to come from a detection heuristic that does not exist. If one is ever added (see the OPEN section), this is where the copy would live: "N tasks running in groups whose owner looks gone — `bg_task action=cleanup`?"

### OPEN (evidence-blocked, no build proposed)

1. **Two-tier TTL? — DECIDED 2026-10-02: flat.** One `pueue clean --group` removes successes and failures together on the same 3-day clock. The two-tier variant (keep failure logs longer) is recorded as a possible later refinement, not built.
2. **OPEN QUESTION — the 195 row-less logs / 150 MB** are unreachable by `clean` (no rows). Separate track; needs its own safety analysis of deleting files with no state row. Not folded into this spec, and not yet a row in the background-management backlog table.
3. **OPEN QUESTION — hint copy for orphan RUNNING tasks.** Not implemented, and not proposed: dead-session detection is exactly what cannot be trusted, so there is no heuristic for the hint to warn on.

### SHIPPED 2026-10-02 — flat age-TTL sweep (built after the probe, noted honestly)

`group-expiry.ts` (pure predicate) + `expireStaleGroups` in `task-ops.ts` (lock + clean + remove) + a fire-and-forget call at `session_start`; the manual path's clean/remove mechanics were extracted into a shared `closeSessionGroup` rather than duplicated, with its behavior unchanged. Env: `BG_TASKS_JANITOR=0` kill-switch, `BG_TASKS_JANITOR_TTL_DAYS` (default 3).

- **Tests:** `group-expiry.test.ts` 13/13 (empty group, newest-wins TTL, exclusive boundary at exactly TTL, all four active states block, flat failure expiry, preserve set, foreign groups, undated/bad `end` → never, per-group attribution) + `task-ops.test.ts` 10/10 (cap exactness, `maxGroups: 0` unbounded, abort before/between candidates, close-reported-abort, throwing close collected vs cancellation aborting, row-count pass-through). Full suite **543 pass / 0 fail**; `tsc --noEmit` clean.
- **Review rounds:** six findings from `ocr review` + CodeRabbit, all fixed — empty dep range in `package.json`, lock held across three CLI calls per group, missing `paused`/`stashed` fixtures, session-change TOCTOU (then refined: guard at each destructive step), preserve-set incompleteness when `resolveSessionGroups` degrades to the preferred name, and a fail-open path where a missing `tasks` map would have closed every group. Probes 2–4 added specifically to cover the abort, cap, preserve-union and fail-closed paths; all run on isolated daemons and cleaned up.
- **Live probe** (plan gate) on an **isolated** daemon (`PUEUE_CONFIG_PATH=/tmp/janitor-probe`, shut down and deleted after; default profile verified untouched, no probe groups, only the original `pueued` running): **13/13** — empty group removed on the first real-clock pass; fresh/running/own groups kept; with the clock injected +10d, the aged group closed, its task log deleted (`pueue log` → `{}`), the running and preserved groups survived even when ancient, `default` untouched, zero errors. Age is driven through the injected `nowMs` seam because a pueue row cannot be backdated from the CLI.
- **NOT validated:** `bun run gate` and `bun run watch-sdk` both fail on **pre-existing, unrelated** version skew — the 12:00 `pi update` moved the global install and `node_modules` to 1.0.0 while this session's pi process still runs 0.99.2 (`running pi 0.99.2 / node_modules 1.0.0`). Neither tool typechecks the SDK surface when the versions disagree, so Tier 1/2 counts were not produced for this change. **Re-run both after restarting the session** (or pin node_modules to the running version) before trusting a push.
- Ordering note: the probe ran *after* the LoC, not before it — the recorded plan gate asked for probe-first. The probe passed, but the gate was not honored in sequence.

### Validation (paid) — sketch above, probes run after the build

TTL boundary (±1 min around the cutoff), preserve-set with both group names, refusal/race tolerance, and one live end-to-end proof on a scratch group. **All done** — see SHIPPED below.

### Corrections to earlier records

- **`PUEUE_PROFILE` is not a daemon boundary.** pueue 4.0.4 has zero references to it (profiles are config sections via `-p`, which `runPueue` never passes); our code only *hashes* it into group names (`session-groups.ts:42`, `delivery.ts:126/191/264`). The real boundary is `PUEUE_CONFIG_PATH`.
- The `<ISO>_<uuid>/` directories under `~/.pi/agent/sessions/` containing `session/` + `subagent-artifacts/` are **herdr** artifacts, not pi sessions — pi sessions are flat `<timestamp>_<id>.jsonl` files. An earlier research prompt asserted otherwise; corrected here.
- Research residue on the default profile: one benign Done row (`pueue:19`, a probe-daemon launch in its own group) + its log; no probe groups remain.

## Next (background-management only, 2026-09-26): follow → bulk → edit/switch (parked, gate on stashed) (subagent Phase 2 parked)

> Decision 2026-09-26: background-management ROI — ignore subagent. `single r` + hint (`Dependents still failed: pueue:43 — restart downstream topo`) closes 80% of chain UX. Bulk saves N round-trips only on diamond `A→B,C→D` (`A Failed` → 3× `FailedDependency`) — rare, and `Deferred cascade` gate `R must never auto-cascade without explicit user confirm` + hazards `partial store.save / N*daemonCreatedAt N× / N*log` aren’t proven yet (`single r` just shipped, no live diamond data). `100% stateless A` resume is already `R` again (`k` done, `N-k` stays `Failed` → re-invoke `R` re-derives `~0 LoC`).

| Rank | Candidate | Why | Effort |
|---|---|---|---|
| 1 — SHIPPED 2026-09-26 | `follow` #14 `pueue follow -l` | Opt-in `f` watch mode, polling stays default (see Research row). | ~140 LoC |
| 2 — SHIPPED 2026-09-26 explicit opt-in | `bulk chain restart` #R `collectDescendants` | `chain-graph.ts:collectDescendants` + `index.ts:restartClosure` + `bulk:true` param + overlay `R`: forward BFS topo max 10, upstream-first, failed-only, single path per id, 1× createdAt batch, re-invoke resume. Default stays single `r`. Probes: diamond 18→19,20→21 failed correctly; B-before-A re-dies DependencyFailed (order required); shell upstream-first on red root re-dies too (pueue semantic, not extension bug); `collectDescendants(18)→[19,20,21] DESCENDANTS_OK` in-process. LIVE 2026-09-26: `restart id=pueue:23 bulk:true` → `+ downstream pueue:25 (upstream-first)`, green 22/24 skipped, both re-settled red-correct. Open: green-root diamond + `/reload at k` retry before default-on. | ~170 LoC |
| 3 — SHIPPED 2026-09-26 | chain-sequence row prefix | `overlay-layout.ts:chainDepths`/`chainSiblingLast`/`chainRowPrefix`/`fitChainRow` + inspector wiring: depth from `chainAfter` walk (cycle-safe, cap 3), sibling `├─`/`└─`, first-dep status glyph (`✓`/`✗`/`●`/`◷`/`■`/`?`), fan-in `+N`, prefix never clips (command truncates first), non-chain rows unchanged. Replaces flat `· after #id` suffix. Tests: depth/fan-in/cycle. | ~150 LoC |
| 4 — SHIPPED 2026-09-26 | `Chains` overlay section + downstream nav + WASD | `overlay-layout.ts:chainGroups`/`downstreamIds` + inspector `chainPartition`/`orderedTasks`/`stepChain`: members MOVE out (chainId/chainAfter/ancestor-root), topo depth-then-id, `chain <8hex> · N links` subheader when >1, splice-first render, `tab` cycles 3. Details `Needed by #ids` under `Waits on`. Expanded `a`/`d` chain-walk (`→` next downstream, `←` first upstream, fallback visual). `w`/`a`/`s`/`d` mirror arrows; stop `s`→`k` clean cut (confirm `k`/`y`/`x`/`esc`). Hints updated (`wasd/…`, `k stop`, `a/d walk chain`). Tests: cross-type grouping + downstream scan. `104 pass`. LIVE 2026-09-26: mixed `bash 18 → subagent 19 → bash 20 → subagent tail 21` all Success (prompt-prefix carried context); 9-task cleanup via single `clean --successful-only`. Follow-up: list hint now advertises `R bulk` on chain rows (`3920411`). | ~260 LoC |
| 5 — SHIPPED 2026-09-26 | green re-run bulk + `b` key (no Shift) | SHIPPED (`ba953bc`, 106 pass): extend bulk to success chains + drop `R` as bulk: red root offer stays (`Restart #22 + failed downstream?`); green root gains `Re-run #18 + downstream (N links, logs overwritten)?`. `restartClosure` mode `failed` vs `all` (topo, skips, 1× createdAt unchanged); tool `bulk:true` stays failed-only, overlay `b` picks mode by offer. Keys: `r`/`R` arm same modal, modal `r`/`R`/`y` = single, `b`/`B` = bulk (`b` mnemonic bulk/below, single-key like `k/y vs x` stop modal; `R`-twice stops doing bulk but key never dead). Copy: `r/y = single · b = + downstream`. ~25 LoC: `wantBulkKey = b/B`, offer scan `hasFailedDownstream` + `hasSuccessDownstream`, modal copy. | ~25 LoC |
| 7 — SHIPPED 2026-09-27 | delivery-sender + host gateway (reload-survival is a requirement) | SHIPPED (`93092ce` + `7804b0c` through-path + `f2b57ea` sendNotify split, 115 pass): `delivery-sender.ts` `ReceiptLedger` (ring last 50, trace-only) + `HostGateway` (Pi adapter + test fake, no backend port) + `restartClosure` calls `supersede(session, id, "restarted")` before `resetForRestart` + flush marks queued→sent→confirmed/dropped + `bg_task list` `receipts:` line + bind/clear on session start/shutdown. Through-path: `deliverImmediate` + `sendVanishNote` share the receipt trace; `sendSupersededNote` emits one coalesced `superseded` note on restart-with-queued-note; settled flush goes through the bound gateway (`sendFollowUpBody` seam, direct-`extensionPi` fallback pre-session). §2b implemented: `HostGateway.sendNotify` (no turn) + single `wakeFor(kind)` — `followUp` turns, `immediate`/`vanish`/manual-stop do not; 4 call sites deleted inline `triggerTurn` logic. **Reload rules (requirement):** file-backed truth only (`pending-<hash>.json` + `settled-<hash>.json`); receipts in-memory trace; gateway stateless; no new timers. Known gap unchanged: reload-during-`readLog`-capture keeps notify, loses output (M3/M4) — closed 2026-10-19, see *Reload-loss output drop*. Report: `.lavish/delivery-trace-20260927.html` §§1–5 + decision form. | ~210 LoC |
| 6 — SHIPPED 2026-09-27 | pre-start log short-circuit + honest pending copy | SHIPPED (`470153e`, 108 pass): skip `pueue log` for queued/stashed/paused Details (`preStartReason` in `loadLogForSelected` + `refresh` + `toggleDetails`, `pendingReason` copy); render `(pending — not started yet)` with reason (waiting for slot / delay-enqueue / paused) instead of ambiguous `No output yet`. `done` empty keeps `No output yet`; `running` empty keeps poll. Inspector-only, no daemon/Delivery change. | ~40 LoC |
| park — gate on `stashed` (Running cannot be retro-stashed) | `edit` #18 `pueue edit` / `switch` #19 `pueue switch` | High→Low / Med→Low at `PARALLEL=16` — `edit: Only stashed or queued` + `$EDITOR` temp-file only, no `--command` (`edit --help`, live `You can only edit a queued/stashed task` for `Running`/`Paused`); `switch: Only works on queued and stashed` (`switch --help`); `pueue stash <Running>` → `The command failed for tasks: 18` (live `edit-probe`). `Queued` only when `running>=16` or `chain:after:`/`delay` gate (window ~`POLL_MS 3s`); no `bg_task --stashed` today (`add --stashed` not exposed). `remove+add` preserves `chainId`/`chain:after` stateless already, `Running` fix is `kill`/`restart -i`. **Gate: ship `add --stashed`/`enqueue` first** or prove `Queued` backlog >2 at 16. | ~10 LoC each |
| park | `env` #20, `send` stall-probe #15 | `env` pairs with `varlock` but `command` already carries env at `add`; `send` needs `prove \n noop` research (non-interactive `bash` noop, `log` before/after delta). | — |
| keep parked | `stash`/`enqueue --delay`, `pause`/`start`, `status` DSL, `parallel`/`group`, `reset`/`shutdown` | Manual `pueue enqueue` / `BG_TASKS_PARALLEL` / client filter suffices; destructive per Boundaries. | — |

Verdict: `follow SHIPPED → bulk SHIPPED opt-in → prefix SHIPPED → Chains SHIPPED → row 5 SHIPPED (green re-run + b) → row 6 SHIPPED (pre-start short-circuit) → row 7 SHIPPED (delivery-sender + gateway, reload-safe) → edit/switch(parked)` — `bulk` fires at `Done` without `Queued` backlog; `edit`/`switch` are `Queued`/`Stashed`-only and near-zero ROI at 16 until `add --stashed` lands. No new `cascade-*.json` at `bgTasksTmpDir()` (`Single tmp root, no migration` exception + `0700` + GC + `withGroupMutationLock` debt that `A` avoids). Keep `edit`/`switch` in `Research backlog` parked, promote `#R` to `Next` only after 3 `collectDescendants` probes pass. `priority` stays `Already covered` (retain, idle — see backlog verdict). Agent catalog Phase 2 (`.md via JSON`, `~40 LoC`) is parked for this track — re-enter via subagent track, not here.

#### Row 4 detail — Chains section layout + WASD keymap (recorded 2026-09-26; SHIPPED 2026-09-26 — kept as the design rationale)

Keep labels, add third section on top. Flattening rejected: `sortTasks`
(active→failed→recency) interleaves members with burst rows, so labels-off
still needs chain-aware sorting — same logic, hidden. Cross-type split
breaks contiguity today (root in Background, tail in Agents); the prefix
lookup is already global, grouping makes it contiguous.

```
│ Chains (2)                                                   │
│  chain 952172f8 · 4 links                                    │
│  ❯ ◦ #18  ✓ Completed  11m  echo GREEN_ROOT_OK               │
│    ├─✓ #18  ✓ Completed  11m  echo GREEN_B_OK                │
│    └─✓ #18  ✓ Completed  11m  echo GREEN_C_OK                │
│      └─✓ #19+1  ✓ Completed  11m  echo GREEN_D_OK            │
│  chain 16ab5dc0 · 5 links                                    │
│    ◦ #40  ✓ Completed  9m  echo FETCH_OK                     │
│    ├─✓ #40  ● Running  4m  subagent analyst · opus           │
│    ├─✓ #40  ✓ Completed  6m  echo PARSE_OK                   │
│      └─✗ #41+1  ◷ Queued  2m  subagent writer                │
│ Agents (1) / Background tasks (21, paginated maxRows 10)     │
```

- Membership: `chainId`, else `chainAfter` non-empty, else
  ancestor-of-member (root stays with its chain). Pure `taskMetadata`
  scan (`chainGroups()` in `overlay-layout.ts`), no daemon call.
- Inside chain: topo root-first (depth-then-id). Subheader
  `chain <8hex> · N links` only when >1 chain; single chain renders
  rows directly under `Chains (1)`.
- Members MOVE out of Agents/Background (no duplicates); counts shrink.
- Windowing `maxRows 10` per section unchanged; chains pinned at top so
  the actionable rows never scroll away in a 30-burst.

WASD keymap (adopt `w`/`a`/`d`, `s` freed by `s`→`k` rename):

| Key | Today | After | Note |
|---|---|---|---|
| `w` | free | ↑ | adopt |
| `a` | free | ← (`→` chain-walk in Details) | adopt |
| `s` | stop confirm | ↓ | freed by rename |
| `d` | free | → (`←` chain-walk in Details) | adopt |
| `k` | dead (legacy comment, no handler) | arm stop confirm | clean cut, no `s` alias (two keys on destructive = mispress); confirm `y`/`x`/`esc` unchanged |
| `r`/`R` `f` `c` `tab`/`[`/`]` `Enter` `esc` | — | unchanged | `y` never collides (no nav role) |

Caution: bind raw `w`/`a`/`s`/`d` alongside `matchesKey(arrows)` — one
keypress yields one `data` string (no double-fire), same pattern as
`tab` + `[`/`]` today. `←→`/`a`/`d` in expanded Details walk the chain
(`→` next downstream via in-memory `chainAfter` reverse scan, `←` first
upstream); non-chain rows fall back to visual move. Details gains
`Needed by #ids` line under `Waits on` (same scan).

## Next (proposed 2026-09-25): --delay + minimal agent catalog

Status 2026-09-26: SHIPPED — `--delay` wired (Approach B, piggyback on idle flush, ~15 LoC: `task-label.ts` + `delivery.ts:PendingEntry.delay` + `index.ts`/`subagent.ts` dispatch + `delivery.test.ts:104` + `task-label.test.ts:121`); `--stashed`/`enqueue` remain deferred (separate feature, manual path via shell). No `stashed`/`enqueue` params or action. Waiter spawns unconditionally at both dispatch sites for non-delayed tasks; delayed tasks skip waiter and rely on `agent_settled` flush. Hold-seam sweep CLOSED 2026-09-25 (0 LoC). OPEN manual-only: wake-seam interactive verify (see Open live verifications V1), `/tasks` Chain-inputs eyeball (see Open live verifications V2), `pueue send` stall-probe research (see Deferred section), named-pipe child→parent bridge research (see Needs further research). Next build after --delay: agent catalog Phase 2 (.md via JSON) below (~40 LoC delta on Phase 1); then `pueue restart` single-only below.

## Next: pueue restart — single-only, in-place (2026-09-26)

Closes Tier 1 gap (`Not exposed → no agent recovery except manual pueue restart in shell`; `Failure convention docs` `pueue restart --in-place` unactionable). SHIPPED 2026-09-26 single + bulk + green re-run + stopped (`a4ac879`), stateless, no DAG engine (`Explicitly not next`), no new `PendingEntry` fields, no timers, reload-proof via the `start` path (one pending blob + `reconcile()` `active→spawnWaiters`, proven `pueue:173` `sleep 30` in Next §2).

### Scope — any `done` is restartable (REVISED 2026-09-27: stopped included)

`pueue restart` = `Restart finished task(s)` — any `done` incl. stopped (`killed/removed/cancelled`: the daemon accepts `restart -i` on all done, proven live `restart -i 26` on Killed → Running with label preserved; `a4ac879`). `stashed` (`--stashed` / pre-enqueue `--delay`), `queued` (`--after` gated), `running`/`paused` are `isActiveTask()` — daemon rejects restart and the extension must reject early with an actionable error (same guard as `kill`):

```ts
if (isActiveTask(task)) return errorResult(`pueue:${id} is ${state} — only done tasks can be restarted`);
if (taskState(task).state !== "done") return errorResult(`pueue:${id} is ${state} — only done tasks can be restarted`);
// No isStoppedResult guard: stopped re-runs via the same `-i` path (modal: `Re-run stopped #N?`).
```

Lifecycle: `Stashed (--delay) → Queued (--after) → Running → Done` — only restartable after `Done`. No new state machine, no `stashed`/`queued` restart.

### Tool — `bg_task action=restart`

```
bg_task action=restart id=pueue:N [inPlace=true]
```

- Session-scoped like `status`/`kill` (`scopedTasks` `session` + `taskId()` parse; `WorkingDirectory` not used for lookup). Unknown `id` → `Unknown task id: pueue:N. Use action=list to see tasks.`
- `inPlace=true` default only — `pueue restart -i <id>` reuses same `id`, overwrites `pueue log`, preserves `label` (`chainid`/`tail`/`chain:after` + `group`/`priority`/`working-directory`). New-id mode (`restart` without `-i`, `-s` stashed copy) deferred — it breaks `after:pueue:old` graph (downstream `chain:` edges would need remapping + `mintChainId` churn).
- Forbidden params on this action: `onCompletion`/`chain`/`after`/`completionInstruction` — label is preserved from the original `pueue add`; mutating it would fork the chain identity.
- Daemon call: `runPueue(["restart", "-i", String(numericId)])` inside `withGroupMutationLock` if needed; `code !== 0` → `cliError` + `isError` (daemon already validates `done`-only).
- Delivery reset (same atomic file as `start`): `deliveryHost().isDelivered` → clear `notified`/`observed` for `finishedKey(sessionId,numericId)` + `removeBlob(numericId)` → `noteDispatch(sessionId,numericId,{group,onCompletion,command: original_command.slice(0,200), queuedAt: Date.now(), chainAfter, chainId, isTail, completionInstruction})` → `void stampDaemonCreatedAt(group,numericId)` (else `delivery.ts:checkVanish` `daemonCreatedAt` mismatch → false `vanished`) → `spawnCompletionWaiter(sessionId,numericId)` → `refreshFooter()`. Single `filePendingStore save([...filter(id), newEntry])` — `writeFileSync` JSON, no partial `N`-write hazard.
- Reload-proof for single: one pending blob survives `session_start → reconcile()` (`Delivery.reconcile` `pending+active → spawnWaiters`, `pending+terminal-undelivered → observeOne("running"→terminal)` edge) and `checkVanish` grace (`VANISH_MIN_AGE_MS 30s` + `VANISH_MISSES 2` + `deliveredAt`/`notified` cleared, so retry does not suppress re-notify; `isDelivered()=notified.has||blob.deliveredAt` must be cleared).
- Tool result: `Restarted background task pueue:N [queued] (in-place, group: pi-bg-tasks-s-...). Use bg_task action=status id=pueue:N to check on it.` + dependents hint when chain: `Dependents still failed: pueue:43, pueue:44 — restart them downstream in topo order (upstream first, else --after gate fails).` Derived via `chainGraphReaders` forward scan limited to `sessionId` (no new `collectDescendants` needed for hint — single `Waits on` already in `normalizeTask`).
- Log loss note: `-i` overwrites `pueue log` (previous failure lost). Optional pre-restart `captureTaskOutput(numericId)` for diagnostics, best-effort.

### Overlay — `r` on finished rows (REVISED 2026-09-27: stopped included)

- Visible when `taskState(task).state === "done"` — failed, success, AND stopped (`Re-run stopped #N?`). `running`/`queued`/`stashed`/`paused` show no `r` hint.
- `r` arms single-entry modal: `Restart #42?` for `Failed` (+ `+ failed downstream` + `b` choice when failed downstream exists); `Re-run successful #42?` for `Success` (+ `+ downstream (N links)` + `b` choice when restartable downstream exists); `Re-run stopped #42?` for killed/removed/cancelled. Modal keys: `r`/`R`/`y` = single, `b`/`B` = bulk in offered mode, `esc` cancels. Header shows `r restart` only (no `R`).
- Help line when chain member (`chainAfter`/`chainId` present): modal names the downstream offer; non-chain rows stay single-option.
- Failed vs success vs stopped behavior is identical mechanically; only the confirm copy differs. Do not block `success`/stopped restart — re-run is legitimate (retry, re-verify, recover a killed root).

### Deferred cascade — not in this scope (research: stateless A vs descriptor B — verdict: ship A, keep B parked)

`cascade:true` + `collectDescendants(sessionId,numericId)` (forward mirror of `chain-graph.ts:collectAncestors`, same `readLabel`/`readPending`/`readSnapshot` session-scoped readers, `max 10` + `truncated` marker) + `R` (shift+r) bulk `pueue restart -i <closure topo-sorted>` upstream-first (queued `--after` blocks if reversed) + bulk `filePendingStore save(N)` — ~40 LoC extra. Hazards that justify deferral: partial `store.save` on `/reload` leaves `B/C` as `FailedDependency`, `N*daemonCreatedAt` races with `poll` `checkVanish` (window `N`×), `N*log` overwrites. Keep deferred; single `r` plus hint is the correct MVP. `R` must never auto-cascade without explicit user confirm.

#### Bulk architecture — researched 2026-09-26 (see Research backlog `bulk chain restart` row)

|  | A: 100% stateless loop (verdict: ship) | B: + cascade descriptor at `bgTasksTmpDir()` (verdict: park) |
|---|---|---|
| Source | `allStatusSnapshot` + `taskMetadata(chainAfter/chainId)` at call time → `collectDescendants(root)` forward BFS mirror of `collectAncestors` (daemon labels are truth) | A + file `cascade-<chainId\|root>.json {closure[], done[], cursor}` in `task-state.ts:bgTasksTmpDir()` |
| Per task | `delivery.ts:resetForRestart + noteDispatch + stampDaemonCreatedAt + spawnCompletionWaiter` (existing single `r`) — already writes `filePendingStore pending-<hash>.json` + `fileSettledOutbox` | same + descriptor update per `id` |
| N atomicity | `N` sequential `writeFileSync` JSON or `N× runPueue(restart -i)` loop. `/reload` mid-loop → `k` done, `N-k` stays `Failed/FailedDependency` → re-invoke `R` idempotently re-derives remainder | one batched `save(N)` or `N` descriptor writes. Needs GC + stale lock + migration |
| `daemonCreatedAt` | `1× statusSnapshot --group` after loop, patch `N` blobs → closes `delivery.ts:625` id-reuse + `checkVanish VANISH_MISSES 2 / VANISH_MIN_AGE 30s` `N×` window | same, but descriptor widens window if batched |

Why B loses (C3 seam): (1) split-brain — daemon `label` is truth for `chainAfter/tail`; descriptor duplicates it; after `pueue clean/remove` descriptor says `B` should restart but daemon has nothing → must reconcile via same `Delivery.reconcile(pending+active→spawnWaiters, pueue:173)` A already uses free; (2) new lifecycle — `bgTasksTmpDir()` already owns `pending-*.json` + `settled-*.json` + `group-*.lock` with `0700` + symlink-reject (`task-state.ts:38`); new `cascade-*.json` needs `load/save/GC` + `/tmp` reaping + `Single tmp root, no migration` exception + tests (`~15-20 LoC` with no new capability — `A` resume is `R` again `~0 LoC`); (3) lock debt — descriptor wants `session-groups.ts:withGroupMutationLock` around whole cascade to avoid `descriptor vs store.save` torn write; `A` needs no global lock — each `restart -i` is individually `label`-preserving and crash-consistent; (4) lost invariant — `Explicitly not next` is `stateless single-file subagent.ts, no DAG engine`; `B` is the first DAG job tracker toward `cron/recurring` rejected at `plan.md:360`.

B wins only for durable multi-hour jobs with `progress/signal` across `shutdown` or cross-session `scope=all`. Bulk restart is `N<=graphMaxTasks 10` (`chain-graph.ts`), `O(N)` scan `<< POLL_MS 3s`, completes in `N× CLI_TIMEOUT 15s` — re-derive cheaper than persist.

Architecture: `scan status --json where chainAfter∋id` (filtered `taskSessionIdOf`) → BFS topo `max 10+truncated` → filter `state:done && (isFailedTask\|\|FailedDependency)` → Kahn `upstream-first` (else `B Queued(--after)` → instant `FailedDependency`) → `for id in topo: runPueue([restart -i id]) + resetForRestart` → `1× stampDaemonCreatedAt` batch. `~40 LoC` (`chain-graph.ts` + `index.ts R` + overlay `shift+r`), same `delivery.ts` truth, `30 LoC` cheaper than `B` and zero new file. Gate: diamond `A→B,C→D` live probe + `B before A → FailedDependency` probe + `/reload at k=2/4 → R retry` before `Next`.

Scope: keep `bg-tasks/subagent.ts` minimal, stateless, single-file. No `.claude`/`.codex`/`.opencode` compat.
Learned from `codeaashu/claude-code` `src/tools/AgentTool/loadAgentsDir.ts` + `src/utils/markdownConfigLoader.ts` but trimmed to `.pi`.
Inverted per review: **Phase 1 JSON first, Phase 2 .md via JSON** — single validation gate; `.md` cannot diverge from JSON.

### Why JSON first (defer .md scan)

- Mental model in `plan.md` Next was `*.md -> JSON input for subagent` internally — make it literal: `InlineAgent` JSON is canonical, `.md` frontmatter+body maps into it, then one validator runs (`createAgentFromJson`). Verifies `model`/`description`/`name` once, testable without `fs`.
- Matches `codeaashu/claude-code`: `parseAgentFromJson(name, obj)` + `parseAgentFromMarkdown(file, fm, body)` both converge to `BaseAgentDefinition{agentType, whenToUse, getSystemPrompt, tools, model}` in `getAgentDefinitionsWithOverrides()` (last-wins `builtIn→plugin→user→project→flag→managed`). Pi has no `policy/flag` JSON store yet — ephemeral `agentInline` covers the same ad-hoc case without a file write (`write /tmp/x.md` + `agent="/tmp/x.md"` hack goes away).
- Still minimal if JSON is `pi-minimal` (5 fields), not Claude's full `AgentJsonSchema` (`description, tools, disallowedTools, prompt, model, effort, permissionMode, mcpServers, hooks, maxTurns, skills, initialPrompt, memory, background, isolation` — ~400 LoC parity, rejected).

### InlineAgent — pi-minimal TypeBox (shared by JSON + .md)

```ts
// bg-tasks/subagent.ts — single source of truth, reused by both paths
import { Type } from "typebox";
export const InlineAgent = Type.Object({
  name:        Type.String({ minLength: 1, description: "agent id, unique within source" }),
  description: Type.String({ minLength: 1, description: "whenToUse — shown in prompt() list for LLM discovery" }),
  prompt:      Type.String({ minLength: 1, description: "systemPrompt = .md body" }),
  tools:       Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  model:       Type.Optional(Type.String({ minLength: 1, description: "provider/model; validated by resolveSubagentModel()" })),
});
export type InlineAgent = Static<typeof InlineAgent>;
// Discard: disallowedTools/skills/mcpServers/hooks/memory/isolation/background/maxTurns/color/effort
// No isLLMInvoked/llmOnly/userOnly gating — whenToUse + agentScope user/project/both + confirmProjectAgents suffices.
```

- `prompt` = `.md` body (trimmed). `description` = `whenToUse`. `tools` = `parseToolList(frontmatter.tools)`; `model` = `frontmatter.model`.
- Validation: `TypeBox` + existing `resolveSubagentModel()` (20s `pi --list-models`, fail-open, candidates on error). `createAgentFromJson()` returns `AgentConfig | {error: string}` with field-specific message.

### Phase 1: InlineAgent JSON (no file scan) — ~40 LoC — SHIPPED 2026-09-25 (suite 81/81)

- Pure `agent-inline.ts` (zero pi/typebox imports — `subagent.ts` is unimportable under plain `bun`, proven IMPORT FAIL): `InlineAgent` type + `validateInlineAgent` (field-specific errors) + `inlineAgentToConfig` (pure mapping, `<inline:NAME>` filePath) + sync `createAgentFromJson` (validate+map, no `source` param yet — only `"inline"` exists). Model canonicalization stays async at dispatch via the existing `resolveSubagentModel` (fail-open preserved) — intermediation `/tmp/*.md` hack goes away without a second network path.
- `subagent.ts` dispatch wiring only: `agentInline?` TypeBox shape (two fields, not a union), `AgentConfig.source` + `SingleResult.agentSource` gain `"inline"` (never `"project"`, confirm clamp unaffected), ephemeral config prepended so both run paths resolve by name unchanged (inline wins on collision), `params.agent` optional when `agentInline` present, `params.model` overrides inline JSON model else inline model else inherit.
- Tests: `agent-inline.test.ts` 4 pass (minimal accept, tools/model mapping + array copy, field-specific rejects without `fs`, filePath marker). LIVE-VERIFIED 2026-09-25 through the pi runtime: `subagent agentInline={name:inline-verify,...}` background `sleep`-free dispatch → `INLINE_OK FIG7` as a real assistant turn (ephemeral config, no filesystem, `<inline:NAME>` filePath); resolveSubagentModel fail-open untouched.

1. **Schema** — `SubagentParams`: keep `agent: Type.String({description:"Name of the agent to invoke"})` as name only; add `agentInline?: InlineAgent`. Do NOT use `Type.Union([Type.String(), InlineAgent])` — polymorphism confuses UI/tool schema; two fields is explicit.
2. **`createAgentFromJson(obj, source: "inline"|"builtin") -> AgentConfig | {error}`** — validate `InlineAgent`, call `resolveSubagentModel()` if `model` present, return `{name, description, tools, model, systemPrompt: prompt, source, filePath: source==="inline"?"<inline:NAME>":...}`. Reuses `writePromptToTempFilePersistent()` path already used by `runSingleAgentBackground`.
3. **Dispatch** (`subagent.ts` `execute` + `runSingleAgentBackground`): if `params.agentInline` present → ephemeral `AgentConfig` via `createAgentFromJson()` (no filesystem, no discovery), then same `--append-system-prompt` flow; else `discoverAgents(cwd, scope)` lookup by `params.agent` name. `isError` on bad field (`Unknown model "…". Did you mean…?` etc). `agentScope`/`confirmProjectAgents` clamp unchanged.
4. **No directory scan, no `prompt()` list change yet.** Keeps `bg-tasks/subagent.ts` minimal and independently testable (`createAgentFromJson({name:"x", description:"y", prompt:"z", model:"bad"})` → error without `fs`).
- Implementation note 2026-09-25 (recorded before build): pure `agent-inline.ts` (zero pi/typebox imports — `subagent.ts` is unimportable under plain `bun`: `@earendil-works/pi-ai` unresolvable, proven IMPORT FAIL) holds the `InlineAgent` type + `validateInlineAgent` + `inlineAgentToConfig` + combined sync `createAgentFromJson(obj)`; `subagent.ts` keeps only the TypeBox tool-schema shape + dispatch wiring (field list duplicates 5 fields — the validator here is the single gate). `createAgentFromJson` stays sync (validation + mapping; malformed model values error without `fs`); model canonicalization stays async at dispatch via the existing `resolveSubagentModel` (fail-open preserved) — no `source` param yet (only `"inline"` exists; `filePath` always `<inline:NAME>`; Phase 2 adds the `.md`/builtin source). `AgentConfig.source` + `SingleResult.agentSource` gain `"inline"` (never `"project"`, so the confirm clamp is unaffected); the ephemeral config is prepended to the agents list so `runSingleAgentBackground`/`runSingleAgent` resolve by name unchanged (inline wins on collision); `params.agent` becomes optional when `agentInline` is present (`params.model` overrides inline JSON model).

### Phase 2: .md via JSON (file scan + prompt() list) — ~40 LoC delta on Phase 1

1. **`loadAgentsFromDir(dir, source)` now maps through JSON** — `parseFrontmatter<AgentFrontmatter>(content)` → build `InlineAgent {name: fm.name, description: fm.description, prompt: body.trim(), tools: parseToolList(fm.tools), model: fm.model}` → `createAgentFromJson()` — single validator, field errors per-file to `failedFiles` (like Claude's `failedFiles?: {path, error}[]`). No separate `loadAgentsFromDir` validator.
2. **Walk > nearest** — replace `findNearestProjectAgentsDir()` with `getProjectDirsUpToHome(cwd→gitRoot)` (`while(dirname)` ~15 LoC, monorepo fix), `statSync` existence check suffices (<50 files).
3. **Ephemeral `agent="path/to.md"` removed** — superseded by `agentInline`; if kept as compat, implement as `readFile(path) -> Phase-2 mapper -> createAgentFromJson({source:"file"})`, not a separate loader. Do not add `auto-scan skills/*/references/agents/` — file path already covers it via inline.
4. **Simple last-wins `Map`** — `builtins→user→projects` = active. `prompt()` appends `Available: - name: whenToUse (Tools: …)` like Claude's `formatAgentLine()` for verbal `use planner` resolve. This is the kept discovery surface (was step 5).
- Precedence contract (RECORDED 2026-09-25 — `discoverAgents` is source of truth): same-name collisions resolve last-wins `builtin → user (~/.pi/agent/agents/*.md) → project (.pi/agents/*.md)` as FULL replacement (prompt+tools+model, not merge); `agentScope` gates which layers load at all (`"user"` never sees project files — a `scout.md` that "doesn't work" needs `agentScope:"both"`); ephemeral `agentInline` prepends ahead of all three (inline wins on collision, never `project`, confirm clamp unaffected). Phase 2 prompt() list must preserve this order.
- REMOVED 2026-09-27: `--list-agents` as a `--list-models` CLI clone (was step 3) — false parity: (1) `pi --list-models` is core-native, global catalog, print-and-exit; extensions only get generic `registerFlag`, so a clone is hand-rolled flag + print + exit plumbing, not free; (2) category error — agent catalog is `ctx.cwd` + `agentScope`-dependent (`discoverAgents(cwd,scope)`), flag-parse time has no session context; (3) redundant — discovery already exists in-process at 0 LoC (`Missing agent/task. Available agents:` + `Unknown agent … Available agents` + `prompt()` list); models need the subprocess because core owns the catalog, agents are owned in-process. If an explicit query surface is ever demanded, the pi-native shape is `pi.registerCommand("agents",…)` like `/tasks`, not a CLI flag; shell-side humans use `ls ~/.pi/agent/agents/*.md .pi/agents/*.md`.
5. **Deferred gating** — do NOT expose `isLLMInvoked`/`llmOnly`/`userOnly`/`permissionMode`/`background` gating; `whenToUse` description + `tools` is enough for LLM via `prompt()` list.

### Discard (Claude complexity, stays rejected)

- `plugin/policy/flag/local/managed` sources, `isSettingSourceEnabled()`, `loadPluginAgents()`.
- `inode dev:ino` dedup, `realpath` cycle, worktree fallback, `memoize(subdir:cwd)`.
- `AGENT_SOURCE_GROUPS` grouped UI, `resolveAgentOverrides()->overriddenBy`, `AgentsMenu.tsx` TUI.
- `agent_listing_delta` cache, `ripgrep --follow` vs `findMarkdownFilesNative`.
- Rich frontmatter `mcpServers/hooks/memory/isolation/background/skills/maxTurns/color/effort`, `disallowedTools/skills`.
- Auto-scan `skills/*/references/agents/` as source.

### Outcome

- ~80 LoC total (40 Phase 1 + 40 Phase 2) vs ~60 naive `.md`-first; saves ~400 LoC of Claude parity. Templates stay `skills/*/references/agents/*.md` as portable `name/description` + body; `discoverAgents` + `agentInline` share one `InlineAgent` gate so `.md` correctness is verified via the JSON path. Still stateless single-file `subagent.ts`, `pueue` group `pi-bg-tasks-s-*` shared, no new persistence.

### Alignment policy — RECORDED 2026-09-25 (Layer 1 align, Layer 2 pi-native)

- Two layers, decided separately. Layer 1 = agent *definition* (`.md` frontmatter ↔ JSON: the template-portability surface). Layer 2 = tool *invocation* params (the `subagent` tool call: the runtime surface). Template compat lives in Layer 1 only — no `.md` file ever contains invocation keys, so renaming Layer 2 buys zero portability and churns every caller.
- Authority: `codeaashu/claude-code` is a community mirror, not the spec. Authoritative upstream for subagent definitions is `anthropics/claude-code`; `agentskills.io` is a *different* standard (Agent Skills `SKILL.md`, not subagent definitions — skills vs subagents must not be conflated; skill-dir mapping `~/.pi/agent/skills` ↔ `~/.agents/skills`, `.pi/skills/` ↔ `.agents/skills/` belongs to a skills track, not this catalog). Research below pins Layer 1/2 field-by-field against the mirror + authoritative sources.
- Standing verdict (pending research confirmation): Layer 1 aligns (`name/description/prompt/tools/model` already match; Phase 2 maps frontmatter → InlineAgent → single gate; record the one mapping — their JSON outer key = our inner `name`). Layer 2 stays pi-native (`agent/task/background`, `provider/model` routing, background-default-true, `isError` on unknown instead of silent-default to `general-purpose`); no renames, read-path aliases only if cross-harness prompts ever demand it. No required `description` invocation param (our `taskPreview` label covers it).
- Research tasks (dispatched 2026-09-25, results feed the monitor table): R1 exhaustive Layer 1 params (AgentJsonSchema + frontmatter + builtin definitions, mirror + authoritative); R2 exhaustive Layer 2 params (AgentTool input schema + `call()` defaults + team/send-message companions); R3 skills-standard separation (agentskills.io SKILL.md spec + dir layout, why it does not govern subagents).
- Research results 2026-09-25 — R1 LANDED (ground truth `/tmp/loadAgentsDir.ts` byte-identical to mirror `main`; `anthropics/claude-code` has no `src/` so byte-parity uncheckable there, but official docs at `code.claude.com/docs/en/sub-agents` confirm the full frontmatter set — not mirror-specific; mirror-only artifacts: `bun:bundle` `feature()`, GrowthBook `tengu_*` flags, `USER_TYPE==='ant'` gating, analytics events). R2 LANDED (full invocation table + Claude→pi mapping: `subagent_type→agent`, `prompt→task`, `description→description`, `run_in_background→background` inverted default, `model` enum vs `provider/model`, `name/team_name/mode/isolation/cwd` no pi equivalent; known bugs #54448 silent-inoperative override + #57718 env clamp NOT reproduced by pi). R3 LANDED (agentskills.io constrains zero subagent-catalog fields; SKILL.md body = procedure in same context vs agent `prompt` = isolated child prompt; only `name`/`description` collide with divergent constraints; dir mapping real — `~/.pi/agent/skills/` 53 vs `~/.agents/skills/` 45, mirror incomplete; first skills-track task = complete/document the mirror + validate SKILL.md against skill rules, not agent rules).
- No open subagent standard 2026-09-25 (researched): subagents have NO `agentskills.io` equivalent — no versioned, semver, conformance-tested spec. What exists: (1) de-facto Claude `.claude/agents` format (frontmatter `name`+`description`, body = prompt; JSON twin `AgentJsonSchema`) — vendor convention, no version/conformance, closest by adoption not charter; (2) adjacent specs at other layers — `prime-vector/open-agent-spec` OA 1.5.0 (task-contract YAML, `spec:`+`task:` delegation with cycle detection), OAP RFC-0004 (runtime delegation: JWT tokens, receipts, cost attribution, depth ≤5), `ctxr-dev/kit` `subagent.dispatch.v1` (cross-harness dispatch envelope `role/prompt/effort/model/response_schema/tools/outputs_path` — WATCH-ONLY, adopting it now adds `role/effort/outputs_path` machinery for zero demand), framework-local SPIs (Spring AI, pydantic-ai). Even skills have two incompatible specs (`agentskills.io` vs `MauricioPerera/agent-skills` SPEC.md with `id/version/title/use_when/command_template`). Implication: Layer 1 aligns to the Claude de-facto definition format (only portable surface); nothing else constrains it; Layer 2 stays pi-native; `dispatch.v1` is watch-only per minimal.

## Deferred: scheduling (stashed/enqueue) — RE-EVALUATED 2026-09-26

- `add --stashed` is deferred (moved from "Need further research"). `--delay` moved to Next 2026-09-26. Cron stays rejected — inherently stateful, breaks the stateless single-file invariant.
- The original blocker (`pueue wait -q <stashed>` blocks forever, rc=124) is real but fixable. Two approaches identified, would ship together if re-entered:
  - **Approach A — defer the waiter**: skip `pueue wait` at dispatch for stashed tasks; attach the waiter only after the daemon transitions the task to `Queued` (detected by a lightweight poll every 30s or by piggybacking on `agent_settled` flush). Cost: ~40-60 LoC new delivery logic.
  - **Approach B — piggyback on idle flush**: don't spawn a waiter at all for stashed tasks. The existing `agent_settled` flush (same mechanism that already catches reload-orphan tasks, plan Next §2) picks up terminal-state transitions naturally. Stashed tasks wake on next idle flush (~1-5s late). Cost: ~15 LoC, same pattern as reload-orphan adoption.
- Both approaches are thin passthrough (daemon-owned, reload-safe, already visible via `isActiveTask` stashed/queued). No new persistence, no new daemon state.
- Verdict deferred: Approach B is minimal-enough to ship when there's concrete demand for manual queue control. `ce-ideate` scheduling run 2026-09-25 DISCARDED with the feature (artifact `docs/ideation/2026-09-25-bg-tasks-scheduling-ideation.html` deleted, `docs/ideation/` empty; checkpoints survive only in OS tmpdir) — 14 ranked ideas recorded in session history only.
- Note: `--delay` uses Approach B and ships independently; `--stashed`/`enqueue` is a separate feature requiring manual lifecycle management.

## Deferred: `pueue send` action — stall probe + interactive-stdin

- `pueue send <id> <input>` writes bytes into a task's stdin. Verified via `pueue send --help`. Daemon has no notion of "parent agent" — it only knows task ID, group, state. No bidirectional channel exists.
- **Use case A: stall probe for bash tasks.** Send `\n` to a running bash task and observe whether output changes via `pueue log` before/after. If the task is interactive (apt, sudo, editor), the send may unblock it or change the output signature. If the task is a normal long-running command, the send is absorbed and output continues unchanged. Distinguishing these patterns could surface stuck-interactive tasks that the passive queued-only stall detection misses — passive stall currently only flags queued tasks at dispatch time, not running tasks that get stuck mid-execution.
  - Open question: does sending `\n` to a non-interactive running bash task cause any observable side effect? If not, the probe only works for genuinely interactive tasks — which is still useful (detects `apt`/`sudo` stuck in background).
  - Would need to combine with `pueue log` before+after to observe the delta.
- **Use case B: interactive-stdin.** The original justification — feeding `y\n` to apt/sudo in background. Rejected by agent-autonomy principle (agents should not dispatch commands that stall waiting for input). May resurface if the stall-probe path proves valuable.
- Verdict: defer. Ship `pueue send` as a thin action (~15 LoC) only when the stall-probe use case has concrete evidence it solves a real problem. Do not build it for its own sake.

## Needs further research: named-pipe child-to-parent message bridge

- `pueue send` is write-only (parent → child stdin). Not useful for child → parent directly.
- **Feasible path (outside pueue)**: create a named pipe (`mkfifo /tmp/pi-bg-<id>-pipe`) before dispatch, pass the pipe path to the child via env var (`PI_BG_PIPE=/tmp/pi-bg-<id>-pipe`). Child writes `#PI_MSG:\n<decision text>\n` when it needs parent attention. Parent agent reads from the pipe on wake (between turns). Pipes block on write if no reader — the child can choose to write asynchronously (non-blocking flag) or just let it block until the parent reads.
- Research needed:
  1. Does a named pipe survive across the child's full lifetime (dispatch → daemon → subagent process)? Verify: `mkfifo` before `pueue add`, child reads path from env, writes to it — does data arrive at the parent's end when the parent later opens it for read?
  2. Can we make the read non-blocking so the parent doesn't hang if the pipe is empty on wake? (`O_NONBLOCK` in bash, or `select`/`poll` in TypeScript)
  3. Is the pipe path safe to embed in the label/blob? (no sensitive data, predictable path under `/tmp/pi-bg-<sessionHash>-*`)
  4. What does the parent agent see — a tool result notification, a follow-up message, or an inline prompt? Need to decide the surface.
- If feasible, scope is ~60-100 LoC new file (`bg-pipe.ts` or similar), zero pueue changes. If the pipe approach proves fragile (race between child write and parent open), fallback to the simpler file-based signal: child writes to `/tmp/pi-bg-<id>-signal`, parent scans on wake. Lower bandwidth, higher reliability.

## Deferred: duplicate-running-command warning — DECIDED 2026-09-25 (tool-result only; SHIPPED both halves)

- Decision: the agent gets the warning as the BLOCKED tool call's result, not as a separate async message. The block reason already lands in the agent's current context — no separate UI notification, no extra turn. Terminal-UI warning only if the human independently needs alerting; it never replaces the tool result.
- SHIPPED 2026-09-25 (`index.ts` `tool_call` bg_task branch): live daemon check before the memory map (`sessionTasks` + `syncBackgroundPolicy`, daemon-down falls back to memory), block reason now names the id (`already running as pueue:<id>. Inspect it with bg_task action=status id=pueue:<id>...` via the existing `ExecutionConflict.taskId`). Proven gap it closes: the daemon happily duplicates same text (199/200 `DUP_BG_PROBE` both ran) — memory-only policy could miss or false-block.
- SHIPPED 2026-09-25 (`index.ts` `handleAction start`): same live `sessionTasks` + `syncBackgroundPolicy` check now runs inside `ensureGroupAndRun` atomically with `pueue add` — closes the hook→add race. Refuses with the shared `duplicateBackgroundReason` (names `pueue:<id>`). Keep `normalizeExecutionCommand` matching, both-running scope (`isActiveTask` filter in `syncBackgroundPolicy` — finished same-text is a legitimate retry), silent/cross-session/stale exclusions.
- Original idea (superseded): when a `bg_task start` is submitted with exact same-text content as an already-running background command (both running), notify the terminal coding agent as follow-up; if one side has completed and the other is running, do NOT trigger.
- Why good: exact-text duplicates in `running` state are almost always an LLM mistake (re-dispatch after losing track, retry without kill) — the second run doubles cost/compute and the two writers can clobber each other's outputs. A prompt follow-up names both ids so the agent can kill one. Completed-vs-running is excluded because re-running a finished command is legitimate (retry, re-verify). Matching reuses `normalizeExecutionCommand` (line-ending/whitespace only, no shell parsing) so `sleep 60` vs `sleep  60` still collide but `make build` vs `make build --release` never do.
- Current implementation already blocks bg_task-vs-bg_task duplicates (`findBackground` → `block:true`) and foreground-vs-background conflicts. The open question is whether that block is visible enough, not whether to permit duplicates. Preserve normalized exact-command matching, both-running checks against daemon state, and exclusion of completed-vs-running, silent, cross-session, and stale/cleaned tasks if improving the warning UX.
- If built: first verify what the current `tool_call` block displays. Prefer a user-visible UI warning with both task IDs and a recovery hint, without an asynchronous agent message; retain the block even if UI notification is unavailable. Revisit agent-context delivery only with a concrete need and explicit wake/settle semantics.

## Deferred: worktree management (separate `worktree.ts`, not in `subagent.ts`)

- Deferred as a hard, separate management feature; keep out of the current scheduling/delivery work until scoped independently.

- `subagent` stays stateless / no-worktree default (`pi --no-session` one-shot,
  session `cwd`). No identity, no lifetime beyond the pueue task.
- New `bg-tasks/worktree.ts` owns: `create/ps/rm` + `worktree:<selector>` targeting
  for both bash and subagent, sharing pueue groups (`pi-bg-tasks-s-*`, survive
  `/reload`, stop on `/new`+shutdown), `/tasks` overlay, footer.
- Phase 1: run into existing path only. Phase 2: ephemeral
  `git worktree add --detach` (`pi-agent-<pueueId>`), rescue rule: no changes →
  remove; changes → commit `pi-agent-<id>` + `Merge with: git merge <branch>`
  note; hook rejects → retry once `--no-verify` + note; cleanup fails → leave in
  place + warn, never auto-reuse; creation fails → fail loudly, never run
  unisolated. Phase 3: swap to `orca worktree create --json` /
  `orca terminal create --worktree ...` with no `subagent` schema churn.
- Non-goals: task completion ≠ worktree removal; `worktree rm --force` stays
  human-confirmed, out of LLM params; no supervisor semantics (restart/healthcheck)
  in v1; shared ignored dirs (`node_modules`/`.env`, Orca `sharedDirectories` /
  `.worktreeinclude`) deferred until worker builds need them.
- Refs: `gotgenes/pi-subagents-worktrees` (ADR-0002 minimal core + workspace seam,
  opt-in `worktreeAgents`, rescue never loses work); Orca worktree-native
  (`worktree ps/create/current/set/rm`, persistent per-feature workspaces,
  background create, per-task branch).
- Ordering DECIDED 2026-09-27: subagent Phase 2 before worktree. Location is
  already the shared seam (`task-dispatch.ts:65` + `--working-directory` at
  `:131`) — `worktree:<selector>` is selector→string into that param, so no
  Phase 2 simplification. Worktree-first also pays the monorepo discovery fix
  (`discoverAgents(ctx.cwd)`, `subagent.ts:885`) inside the stateful track.
  Exception: parallel `cwd` clobbering live → ship path-only Phase 1, not manager.
- Worktrunk spike (research-only, parallel with Phase 2): R1 what it adds over
  `git worktree add --detach` + orca Phase 3; R2 binary/lazy-resolve/`nono --allow`;
  R3 GC/stale-lock truth; R4 second-adapter per ADR-0001. Promote only on live
  `create→run→rescue→rm` probe + ~30 LoC sketch, else parked.

### Researched 2026-09-27: claude-code worktree mechanics + rescue-semantics spike (Phase 2 ground truth)

Source: `codeaashu/claude-code` mirror (full `src/` tree), plus a live spike on a scratch
clone of this repo (2026-09-27; `/tmp/wt-spike*.sh`).

**Premise correction: CC worktrees are NOT subagent-only.** Three layers, all raw
`git worktree` in `src/utils/worktree.ts` (~1500 LoC, no external CLI):
1. **Session** — `--worktree [slug]` CLI + `EnterWorktree`/`ExitWorktree` tools:
   main session chdirs into `.claude/worktrees/<slug>` (branch `worktree-<slug>`),
   state persisted for `--resume`; exit prompts keep/cleanup; `remove` requires
   explicit `discard_changes:true` when uncommitted/unmerged
   (`tools/ExitWorktreeTool/ExitWorktreeTool.ts`) — their destructiveness gate.
2. **Subagent** — `AgentTool isolation:'worktree'` → `createAgentWorktree("agent-<id8>")`
   (`tools/AgentTool/AgentTool.tsx`): no session state, anchored to
   `findCanonicalGitRoot` (agent worktrees land in the MAIN repo's dir even when
   spawned from inside a worktree — otherwise nested + cleanup scan misses them).
   Terminal: `hasWorktreeChanges` fail-closed (dirty OR new commits since
   `headCommit` OR git error → keep + report path/branch; clean → `remove` +
   `branch -D`; hook-based always kept). Mutually exclusive with `cwd`.
3. **Team/swarm** — teammates carry optional **per-member** `worktreePath`
   (`utils/swarm/teamHelpers.ts` `TeamFile`; destroyed at team dismiss).
   The team itself owns NO worktree — even CC's most group-like construct keeps
   worktree ownership at member level (independent corroboration of per-task).

**CC mechanic worth stealing (refs are mirror `src/`):**
- `getOrCreateWorktree`: resume-aware; reads `.git/worktrees/<name>/HEAD` metafile
  directly (no subprocess); skips `git fetch` when `origin/<default>` resolves
  locally; `GIT_TERMINAL_PROMPT=0`/`GIT_ASKPASS=''` + ignored stdin (credential
  hangs); `-B` resets orphan branches on resume.
- Slug safety: per-segment `[a-zA-Z0-9._-]`, ≤64 chars, nested `/`→`+` flatten
  (prevents git ref D/F conflicts + nested worktree dirs).
- Post-creation setup: copy `settings.local.json`, shared `core.hooksPath` (husky
  resets it — fragility documented), opt-in heavy-dir symlinks, `.worktreeinclude`
  (collapsed `git ls-files --others --ignored --directory` + scoped expansion),
  optional sparse-checkout with teardown-on-failure.
- `cleanupStaleAgentWorktrees`: 30-day sweep, ephemeral slug patterns ONLY (never
  user-named), fail-closed skip when dirty (`-uno`, tracked-only) or commits
  unpushed to any remote, `--no-optional-locks`, then `git worktree prune`.
- `WorktreeCreate`/`WorktreeRemove` hooks = non-git VCS escape hatch.

**Live spike (scratch clone; markers in `/tmp/wt-spike.sh` output):**
- `add --detach`: worktree-root `.git` pointer → `gitdir: <repo>/.git/worktrees/<basename>`;
  meta HEAD file holds the **bare SHA** → subprocess-free resume read works
  (CC's mechanism confirmed).
- Change detection: `status --porcelain` is CLEAN after new commits on detached
  HEAD; `rev-list --count BASE..HEAD` catches them → rescue predicate MUST
  combine status + rev-list (CC's `hasWorktreeChanges` confirmed correct).
- Rescue verified: `git branch pi-agent-<id>` from detached HEAD makes commits
  reachable; `worktree remove` **without** `--force` then succeeds (clean tree).
- `worktree remove --force` is still REFUSED on a `locked` worktree (force
  bypasses dirty, not lock) → GC must respect the lock flag and skip locked.
- Crash residue: manual `rm -rf` leaves metadata; re-add on the same path
  **fails** without `prune`/`add -f` → getOrCreate must detect dir-gone+
  metadata-present and `git worktree prune` first; fast-resume must verify the
  DIRECTORY exists before trusting the meta HEAD file.
- Stale `index.lock` (crash mid-task): blocks index WRITES (`git add` →
  "File exists"), does NOT block `status` → safe to delete
  `<meta>/index.lock` only when pueue reports the owning task dead.
- One branch ↔ one worktree: second worktree on the same branch is REFUSED
  ("already used by worktree at …") → each named worktree needs its own branch
  (CC's per-slug `worktree-<slug>`); two tasks referencing the same named
  worktree share ONE directory, not two.
- `worktree remove` given a mixed valid/invalid path list is all-or-nothing
  (nothing removed) → cleanup one path at a time.
- Refinement over plan Phase 2 `--detach`: use `-B pi-agent-<id>` AT ADD time
  (branch exists from start, commits land on it directly, no rescue-branch step;
  `-B` also resets orphan branches on resume — CC's trick). `--detach` +
  post-hoc branching is more moving parts for no benefit.

**Selector grammar (proposed; resolves into `workingDirectory`, `task-dispatch.ts:131`):**
- Omitted → session cwd (today's behavior, zero churn).
- `worktree:<name>` → persistent named worktree, create-or-resume
  (`prune`-then-getOrCreate), own branch `worktree-<slug>`; NEVER auto-removed
  (`worktree rm` stays human-confirmed, existing non-goal).
- `worktree:ephemeral` → per-task, `-B pi-agent-<pueueId>`; terminal rescue per
  existing plan rule (clean → `remove` + `branch -D`; changes/commits → keep +
  `Merge with: git merge pi-agent-<id>` note appended to the terminal
  notification; creation fails → fail loudly, never run unisolated).
- Non-git repo / creation failure → task fails loudly (plan rule).

**Per-task vs per-chain — DECISION PROPOSAL: per-task ownership, NO chain-level restriction.**
1. Chain middle links run IN PARALLEL (fan-in); a chain-scoped worktree would
   reintroduce concurrent write-clobbering — the exact hazard isolation exists
   to prevent. Per-task is safe by construction.
2. Failure coupling: a chain-owned worktree makes one creation failure block the
   whole chain; chain semantics are per-link ("dep failure fails it") and
   restart/kill/reconcile operate per-task.
3. Read-only/light links (test/lint/research) don't need a worktree; forcing one
   costs disk + fetch.
4. "All links in one worktree" is ALREADY expressible: links reference the same
   NAMED selector; `after:` makes sharing links sequential. No new primitive.
   Add `worktree:chain:<id>` sugar later ONLY if iterative-agent workflows
   (implement→review→fix in one tree) become the dominant pattern — that sugar
   carries hard GC semantics (tail-done ≠ cleanup) we don't want to design first.
   Corroborated by CC: even team-level (parallel peers) keeps per-member
   worktrees; the team owns nothing.

**Destructive-surface analysis: risk is concentrated in removal, not creation.**
- Create: new dir + branch, fail-loud → non-destructive.
- Removal: `remove --force` on a dirty tree discards work → fail-closed
  change-detection (status + rev-list, spike-verified) + rescue commit/branch +
  merge note; human `rm --force` stays out of LLM params (existing non-goal,
  CC's `discard_changes` pattern for the human path).
- GC: ephemeral patterns only + dirty/unpushed fail-closed skip + respect lock
  flag (spike) + one-path-at-a-time removes.
- Parallel sharing of a named worktree = single-directory clobbering → document
  "shared worktree ⇒ sequential links only" (git enforces one-branch-per-
  worktree, so sharing means one directory).
- Symlinked shared dirs (`node_modules`) stay deferred (existing plan note);
  v1 no symlinks.
- Stale `index.lock` on a crashed task's worktree (spike: blocks writes, not
  reads) → cleanup only when pueue reports the owning task dead.

**Worktrunk DECISION: reference only, NOT a runtime dependency.**
- CC proves the whole lifecycle (create/resume/rescue/GC/VCS-hook escape) is
  achievable on raw git; worktrunk adds workflow glue (hooks, commit-msg
  generation, config), not lifecycle primitives.
- Dependency cost: binary resolution + `nono --allow` + second source of truth
  competing with pueue-owned group lifecycle.
- Spike answered plan R3 (GC/stale-lock truth): lock flag + `index.lock`
  semantics are a few lines of handling each — nothing that justifies an
  external CLI. R1–R4 gate unchanged: promote only on live
  `create→run→rescue→rm` probe + ~30 LoC sketch, else parked.
- `worktree.ts` keeps the adapter seam per ADR-0001 (worktrunk/orca slot in
  later with zero schema churn — the Phase 3 pattern already decided for orca).

**Team vs chain (user question, settled): NOT similar.** CC team = persistent
parallel peers (long-lived tmux/in-process sessions, mailbox +
`SendMessage({to:name})`, lead agent, per-member permission mode) — a social
model. Our chain = one-shot dependency DAG with fail-fast and NO inter-task
communication (handoff = logs pasted into LLM context at re-dispatch). The
worktree consequence: CC keeps worktrees per-member even at team level; chains
need no group-level worktree primitive.

**Worktree-native strategy DECISION (2026-09-27, user: worktrees must apply to
background bash commands too, not just subagents/chains; team/swarm upgrade
possible later):**
- Worktree = resource layer owned by `worktree.ts`, not a task-type feature.
  Registry with owner classes: `task:<pueueId>` (ephemeral, rescue at terminal),
  `human:<name>` (persistent, never auto-swept, human `worktree rm`), and
  `team:<name>` **only if team mode lands** (lifetime = team dismiss, one
  per-team sweep — mirrors CC team teardown).
- Team upgrade composes out of the task level: peers get independent worktrees
  (CC team-layer evidence), team owns nothing; members coordinate through git
  (per-unit branches are mergeable/pushable). Zero new worktree architecture
  needed later — one owner class + terminal hook + `worktree:team:<name>`
  selector form, all additive. Nothing shipped today goes away.
- Uniform application: one selector → one directory → `workingDirectory` seam
  (`task-dispatch.ts:131`); identical mechanics for bash, subagent, chain
  links — no per-type code. Chains get NO special semantics (N tasks; sharing
  = same named selector; `after:` makes sharers sequential).
- **Native ≠ default-on**: no auto-worktree per task (disk + fetch cost;
  most commands read-only). Default = session cwd; worktree is opt-in param.
  "Worktree-native" = the manager models worktrees as first-class resources:
  registry, `ps` in overlay, GC, orphan detection tied to pueue group
  lifecycle (survive `/reload`, sweep on `/new`).
- Guardrail: registry tracks concurrent holders of a named worktree; dispatch
  of a second CONCURRENT holder gets a soft warning (sequential reuse is
  legitimate; parallel sharing of one directory is not). Soft, not blocking —
  counter is trivial from pueue active-task state.

**Grill Round 1 rulings (2026-09-27, user — all four followed the recommendation):**
- Q1 build order: Phase 1 (validated path) first, then the lifecycle manager.
- Q2 Phase 2 order: named-first (getOrCreate + prune + slug, no delivery wiring).
- Q3 team namespace: reserve `team:` + `worktree:team:<name>` form now as a documented no-op (~5 LoC).
- Q4 holder policy: hard BLOCK on a second concurrent holder of a named tree (scope: running tasks; sequential reuse via `after:` stays allowed).
**Grill Round 2 rulings (2026-09-27, user — all three followed the recommendation):**
- Q5 Phase 2a shape: REVISED post-eyeball (user: a standing Worktrees section reads awkward — places are not processes). No section, no footer counter. Visibility = Details line (`Worktree: <path> (<branch>)`, only for tasks inside a registered tree) + `bg_task list`/`status` worktrees block on demand + rescue merge-notes naming path+branch. Registry, GC, locks unchanged — only the surface moved. `ps` row model (`worktreePsRows`) stays as the tested projection behind Details/list output.
- Q6 create timing: ephemeral trees created at dispatch; active-owner GC exemption does the protective work (`--delay` cap explicitly rejected — would narrow an unrelated feature for one consumer).
- Q7 queued scope: holder block is running-only; queued reservations do not block.
Grilling frontier is EMPTY — all 7 questions settled.

**Phase 1 + 2 scoping (informed by spike, revised by reviews + grill R1):**
- Phase 1 (path-only, SHIPS FIRST per grill Q1):
  `worktree:<absolute-path>` selector = raw directory string into
  `workingDirectory`; no lifecycle; verify `pueue add --working-directory`
  inside groups + subagent `pi -p` cwd (`subagent.ts:995`).

**Red-team review 2026-09-27 (lifecycle-red-team subagent, muse-spark-1.3; claims
spot-checked against source: all load-bearing hits verified) — verdict: git
mechanics + per-task ownership survive; lifecycle wiring has 6 breaks to fix
before Phase 2 is safe:**
1. **Orphan signal doesn't exist (HIGH):** groups never die — shutdown kills
   *tasks* then `forgetSessionGroup` clears only the in-memory Map; `/reload`
   re-resolves the identical group; `/new` leaves a zero-task group
   (`index.ts:1424-1443`, `session-groups.ts:146`). "Tied to pueue group
   lifecycle" is therefore a non-signal. Fix: **file-backed registry** (like
   pending/outbox blobs, `delivery.ts:filePendingStore`) with owner-join
   `task.path == registry dir` (canonicalized, cf `task-state.ts:327`);
   id-recycling hazard (`pueue reset`/`clean`) — the same reason delivery has
   its own id-reuse guard — applies to the registry too.
2. **Session-death-before-delivery strands dirty worktrees (HIGH):**
   `reconcile`/`checkVanish` skip `pending.sessionId !== sessionId`
   (`delivery.ts:654/788/850`) — a non-reload shutdown kills tasks and the
   NEXT session never adopts the old session's blobs; `session_shutdown`
   disables delivery BEFORE `stopSessionTasks` (`index.ts:1424-1444`); silent
   links produce no delivery effect; vanish notes carry no result. Fix: rescue
   defined **per effect-kind** (followUp / immediate / silent / vanish) + an
   explicit session-death path; pick sync-vs-async rescue deliberately (rescue
   I/O on the latency-sensitive flush path races session death either way).
3. **nono sandbox: zero allowlist analysis (HIGH in sandboxed sessions):** the
   raw-git path writes to the canonical repo root — a path never checked
   against sandbox write allowlists; if outside, every dispatch = "creation
   fails → fail loudly" = 100% failure. Daemon children (`pueued`) may run
   under a different profile than the host. Fix: allowlist probe of the chosen
   worktree root BEFORE Phase 2 ships (the plan already defers `.env`/shared
   dirs — fold this in as a pre-gate, not an afterthought).
4. **GC vs long-lived tasks (HIGH):** `Stashed`/`Paused`/`Queued` all count
   as active (`task-state.ts:isActiveState`); far-future `--delay` tasks own
   a *clean, not-yet-started* worktree at day 30 → CC's fail-closed
   dirty/unpushed checks don't save it. Fix: **GC must exempt any worktree
   whose owner task is active in ANY state** (the owner-join from #1 does
   double duty); far-future delayed + ephemeral is itself a smell — consider
   creating the ephemeral worktree at RUN time, not dispatch time.
5. **Stale `index.lock` cleanup overclaimed (MED-HIGH):** "pueue reports dead"
   is underdetermined (Done vs Killed vs vanished; id recycling; poll
   granularity; detached `setsid`/`tmux` orphans outlive pueue kill; hooks or
   a second concurrent holder may own the lock). Fix: demote to the plan's own
   safer rule — leave lock in place + warn (fail-closed), never auto-delete
   except inside an unambiguous same-process terminal path we own.
6. **Concurrent-holder warning stubbed where it matters (MED):** the subagent
   path injects `listSessionTasks: async () => []` + `findDuplicate: undefined`
   (`subagent.ts:797` — verified), so the warning can't fire for background
   subagents (the path that most needs it); holder scope is session+group so
   cross-session sharing is invisible; `Stashed` holders produce false
   warnings; path equality needs `canonicalPath`. Fix: restore real live
   listing on the subagent path (existing C3 gap, now load-bearing) +
   canonicalized holder-set + exclude not-yet-running reservations.

All six fixes are **wiring, not strategy**: the per-task ownership decision,
selector grammar, and CC git mechanics stand. Add to Phase 2 scope:
file-backed registry w/ owner-join, per-effect-kind rescue + session-death
path, nono allowlist pre-gate, active-owner GC exemption, fail-closed
lock-leave-and-warn, real subagent live-listing + canonicalized holders.

**Plan-reviewer review 2026-09-27 (strategy-logic, muse-spark-1.3; verdict:
ADOPT-WITH-CHANGES)** — confirmed the seam, spike claims, predicate,
prune behavior, and opt-in scoping. Five changes, one live-verified:
- **LIVE (spike 2): double `--force` REMOVES a locked worktree** (single
  `-f` refused). Invariant: cap force at ONE `-f` ever; re-read `locked`
  state from `worktree list --porcelain` immediately before each remove;
  never retry with added force; add a locked+`-f`-refused test. (Supersedes
  the red-team #5 lock note: the real invariant is force-capping, not just
  "respect the flag.")
- **`-B` → `-b` at create** (objection): create with `-b pi-agent-<id>`
  (fails if the branch exists — safe under pueue-id recycling); reserve `-B`
  for explicit operator-confirmed reset; store creation-time `headCommit`;
  resume mismatch → fail closed; scope pre-prune to dir-gone entries only.
- **Phase 1 validation moves up** (objection): canonical-root anchoring,
  exists/is-dir, symlink/`..`-escape rejection, non-git fail-loud — all
  Phase 1, not Phase 2 (a raw unvalidated path into `--working-directory`
  is a traversal/sandbox hole).
- **Qualify "safe by construction"**: per-task isolates the working
  directory, NOT the shared object store, disk quota, branch namespace, or
  GC/prune races. Keep "shared named worktree ⇒ sequential links" as a
  stated invariant; wire the holder check inside the group lock
  (check-then-dispatch race) — or block instead of warn.
- **Downgrade team claim**: `team:` is "plausibly additive; dismiss
  lifecycle TBD" (no team mode/dismiss hook/mapping exists yet). Reserve
  the `team:` namespace + `worktree:team:<name>` form now; no semantics.
- **Uncovered risks → Phase 2 scope**: registry durability (file-backed,
  atomic writes, `/reload` adoption, `/new` sweep, double-rescue-after-
  reload guard); BASE pinning (creation SHA; unpushed = rev-list vs
  remotes); `pueue restart --in-place`/chain retry after the worktree was
  removed (cwd deleted from under the task → recreate or fail loud);
  hook-reject → `--no-verify` retry policy (explicit allowlist/confirmation
  rule); `index.lock` holder liveness (pueue-dead ≠ git-holder-dead —
  agrees with red-team #5); human `rm --force` confirmation flag spec;
  bare/submodule/sparse repos = out of scope, fail loud.

**Phase 2 (lifecycle in new `worktree.ts`):** owner-class registry (`task:` /
  `human:`, per the worktree-native DECISION above; `team:` later is additive),
  slug validation (CC allowlist), `worktree:ephemeral` + `worktree:<name>`
  selectors, prune-then-getOrCreate, canonical-root anchoring,
  `-B pi-agent-<id>` add (replaces plan's `--detach`), terminal rescue wired
  at delivery (keep + merge note in notification), lock-flag respect,
  one-path-at-a-time removal, concurrent-holder BLOCK (grill Q4; running-tasks scope)
  inside the group lock, `ps` of
  worktrees in the overlay; GC sweep (30-day, patterns only) behind the same
  fail-closed checks. Non-goals unchanged: completion ≠ removal for named
  worktrees, human-confirmed force-remove, no supervisor semantics, no shared
  ignored dirs in v1.

## CUT 2026-09-29: named/GC/ps worktree surface removed (ephemeral-only scope)

Decision (user, minimal-extension rule): no `worktree create/ps/rm/gc` commands, no second tool, no schema growth. The only shipped value is the ephemeral lifecycle (dispatch → run → rescue → restart-recreate, all live-probed pueue:163–167) + holder block + Details line — that stays. Everything below is historical record of removed code, kept for the reasoning (rescue predicate, fail-closed rules, slug safety) but NOT for the API shapes.

- CUT: `ensureNamedWorktree` / `removeNamedWorktree` (named path) → replaced by `removeEphemeralWorktree` (record path+branch, single `-f`, lock re-read). Named selectors still resolve to a dir for planning; no command ever creates them.
- CUT: `worktreePsRows` / `formatWorktreeAge` (U3 R7 row model) → Details `Worktree:` line (registry lookup by daemon path) is the only surface.
- CUT: `gcDecide` / `gcSweep` / `GC_EPHEMERAL_PATTERNS` / `GC_MAX_AGE_MS` (U7 R8), `sweepUnownedRecords`, `adoptRegistryRecords` (U5 helpers with no prod callers) → no GC trigger is wired; rescue-at-terminal is the only reaper.
- CUT: `sandboxPreGate` (U7 R9) → nono allowlist stays a manual operator check, not code.
- CUT: `isLockedWorktree` as a standalone export → folded into `removeEphemeralWorktree`.
- KEPT: slug validation + flatten + branch naming, `defaultWorktreePaths`, file/memory registry stores, claim/create/removeEphemeral/settle, `hasWorktreeChanges` + merge note, `findCanonicalGitRoot`, `runGit`, `runningHoldersIn`, recreate hook.
- Commits carrying the removed code (history, do not re-apply without re-scoping): `db29ff9` (U2), `439506d` (U3 ps rows), `4e832f6` (U5 registry), `616a863` (U4 rescue), `25e5629` (U7 GC+sandbox), `0b839c8` (U6 holder — the primitive + wiring STAYS, only the dead-subagent-stub context is gone), `fe4321a`–`1ce82ef` (U3 inspector wiring — Details line stays).

## N1 named create-or-resume — SHIPPED 2026-09-29 (uncommitted at write time)

`worktree:<name>` dispatches ride the stashed-shape lifecycle with the
STABLE slug (no `pi-agent-<id>` rename): claim adopts the existing row
(resume) instead of denying; create refreshes BASE over a live tree;
settle upserts under the name; holder block keys on the claimed dir
(plan-time dir is `""` — unknown until claimed); named KEEPS the block
(ephemeral skips — pending claim is its control). Terminal rule unchanged
(clean → remove by record + drop row; dirty → keep + merge note), so
persistence = dirty trees survive across sessions. `restart -i` re-adds
named trees by basename convention (same hook as ephemeral). Plan-time
`resolveWorktreeSelector` tolerates a missing named dir when lifecycle
runners are present (the tree is created at dispatch, like ephemeral).
Probed via direct `dispatchTask` harness (extension host loads stale code
until reload, so live `bg_task` probes can't test uncommitted changes):
create (`smoke-named-n1` added + settled under stable slug) + resume
(second dispatch adopted the row, `existed:true`, no re-add) — both PASS.

## Location rule: `.pi/worktrees` only (DECIDED 2026-09-29, user)

Both ephemeral and named trees hardcode `<root>/.pi/worktrees/<slug>`.

1. One ignored root — `.pi/` already holds blobs, prompts, registry, trees.
2. Every root assumption is hardcoded (`repoRootFor` splits on
   `.pi/worktrees`; `defaultWorktreePaths` joins it; recreate gates on the
   basename) — a configurable root threads a param through all three +
   tests for a preference nobody expressed.
3. Sandbox points inward — the nono gate checks the repo root; sibling/`~`
   dirs escape it and need their own allowlisting.
4. CC does the same (`.claude/worktrees/` fixed; custom placement only via
   the `WorktreeCreate` hook hatch = leaving the managed path). Our hatch:
   `worktree:/absolute/path` runs anywhere, zero management.

Config stance (user): location preference, if one ever appears, belongs in
env (`BG_TASKS_*`, the existing pattern — GROUP/PARALLEL/STALL_* all read
env at import), NEVER an LLM-fillable param and NEVER `settings.json`.
Rationale: `settings.json` is pi-core's file (model/theme/packages —
user+agent shared surface); bg-tasks owns no key there today and adding
one couples the extension to core's config schema, reload semantics, and
per-project override story for a single path string. Env is process-scoped
(no cross-session bleed), zero-parse (no JSON read/validate/watch),
consistent with all 9 existing knobs, and trivially documented in the
header comment. Bar for ANY new knob (env or otherwise): a real user asks
+ the default is wrong for them + no escape hatch covers it. The worktree
root clears none of the three — hardcoded until then.

OPEN RESEARCH (not decided): extension config surface. Env works for the
9 scalar knobs today, but unanswered: where should non-scalar config live
(paths, allowlists, per-project overrides)? Is `settings.json` (core-owned
schema — coupling cost?) vs a dedicated `~/.pi/agent/bg-tasks.json` vs env
(always stringly, no structure) the right home? How do per-project overrides
compose, and who reloads what on change? Parked until the first knob that
doesn't fit env forces the question — do not design it speculatively.

## Decided: `bg_task action=status` log tail — Option A (logLines param) — SHIPPED 2026-10-01

- **Decision: APPROVE Option A, DEFER Option B.** Default `15` unchanged, `logLines="all"|n` bounded `~50KB` via existing cap. B (`status` state-only + `logs` + `fullOutputPath`) stays deferred — cleaner but breaking; re-enter as additive if A proves insufficient.
- Gate to ship: `status id=pueue:N logLines=all` returns `>15` bounded + truncation note, live probe on `>15`-line task. **MET 2026-10-01** (evidence in the SHIPPED block below).
- **SHIPPED 2026-10-01** — Q-A/Q-B answered via the Lavish decision form on
  `.lavish/bg-tasks-plan-status-20261001.html` (build A · Q-A=200 · Q-B=terminal only):
  - Pure module `status-log.ts` — `parseLogLines` / `logLinesArg` / `countTailLines` /
    `composeStatusTail` / `statusTruncationNote`, `DEEP_READ_LINES=200` — plus
    `status-log.test.ts` (15 tests). This is the reopened section's own requirement:
    read + note composition live where a test can reach them, despite `handleAction`'s
    positional params.
  - `index.ts`: schema `logLines: "all" | integer ≥1`; 17th `handleAction` param
    (`parseLogLines` at the execute boundary, fail-open like `parsePriority`); status
    branch resolves the cap, composes tail + note; TOOL_DESCRIPTION + env header note
    the param.
  - Required guidance edits (the reopened section's circularity fix): `notification-format.ts`
    footer → "…last 15 log lines (logLines param for deeper tails)"; `subagent-output.ts`
    recent-output note → "default last 15 lines; logLines for deeper tails". Both
    byte-pinned tests updated in the same change.
  - Validation: `bun test` **518/0** (+15); `bun run validate` → typecheck 0, gate Tier 1
    0 / Tier 2 0→0, watch-sdk PASS (29 symbols; notes sdk 0.99.1→0.99.2, no contract drift).
  - Ship-gate probes (real daemon, sessions cleaned after): pueue:10 (40 lines) + pueue:11
    (250 lines) — default → 15-line tail + "Deeper read: logLines=200 or logLines=all" note;
    `logLines=all` on 250 → **200 lines + "showing the last 200 lines" note** (the gate);
    `logLines=all` on 40 → 40 lines, no note; `logLines=50` → 50 + deeper-read note.
  - Full tool-path e2e in a fresh process (host session runs pre-reload code): nested
    `pi -p -t bg_task` → start `seq 1 250` → `status logLines=all` returned >15 consecutive
    lines (223…250 visible) + the cap-200 note verbatim — schema → execute → handleAction →
    pueue → composition all live.
  - Residual: the current session's own `bg_task` tool shows the old schema until `/reload`
    (stale-load behavior, not a defect).
  - **Offset/paging: DECIDED NOT TO ADD (post-ship review 2026-10-01, user + agent).**
    Node-side simulation (fetch `--lines offset+count`, slice locally) was re-evaluated
    after shipping and rejected: pueue 4.0.4 has no daemon-side offset, so every page
    pays the full-prefix fetch (O(offset) bytes), `--full` stays forbidden (daemon RAM),
    and deep slices collide with the 100k model-visible cap. `logLines` deeper-tail is
    the sanctioned answer to "show me more". **Re-entry trigger:** a concrete demand for
    *line-window* reads ("lines 100–150 of a finished log") that a deeper tail cannot
    answer cheaply — then add optional `offset` as one fetch + slice in `status-log.ts`,
    never a paging loop.

Researched 2026-09-27 against two reference implementations:

**pi-background-tasks (ismailsaleekh):** Separates status from logs entirely.
- `bg_status` → state only (`taskId` param, no log content). Returns
  `running/completed/failed/killed` with metadata, delivery flags, telemetry.
- `bg_logs` → bounded log read (`taskId` + optional `maxBytes`, capped at
  50 KiB model-visible). On truncation, includes the full on-disk output path.
- Slash command: `/logs [maxBytes]` for the same.

**claude-code + pueue integration (terrylica/cc-skills):**
- `pueue log "$TASK_ID"` → tail (default lines).
- `pueue log "$TASK_ID" --full` → complete log on demand.
- No tool-level parameter; the agent decides which to call.

**Current bg_task:** `status` mixes state + a 15-line tail (from
`BG_TASKS_LOG_LINES`, default 15). No way to request more.

Two design paths:

### Option A — add `logLines` param (minimal change)

```ts
logLines: Type.Optional(Type.Union({
  all: Type.Literal("all"),
  n: Type.Integer({ minimum: 1 }),
}, { description: "Lines to include in status output. Default: 15. Use 'all' for the full log (bounded to ~50KB)." }))
```

`status` stays as-is but with more output when requested. Same "mixed"
design, just configurable.

### Option B — split into `status` (state) + `logs` (bounded output), mirroring pi-background-tasks

```ts
// status: state only, no log content
action="status" id=pueue:4  →  { state, result, exitCode, age }
// logs: bounded read with full output path on truncation
action="logs" id=pueue:4     →  bounded text + { fullOutputPath, truncation } details
action="logs" id=pueue:4 logLines="all"  →  full log, bounded by existing cap
```

Cleaner separation, but a breaking change to the current `status` contract
(the tail disappears from status unless you keep it as a convenience).

### Verdict: Option A

The current `status` tail is already useful (agent sees recent output without
a second call). Adding `logLines` lets it scale when needed. Option B is
cleaner architecturally but changes existing behavior. If built, keep the
default at 15 so nothing breaks, and document that `logLines="all"` is for
explicit diagnostic use.

### Why A over B now

- Non-breaking. `index.ts:1533` `["log","--json","--lines",LOG_LINES]` default 15 (`pueue-process.ts:19` `BG_TASKS_LOG_LINES`). A keeps default 15, adds `Type.Optional(logLines: "all"|1..)` → plug `n` into `--lines` or omit for `--full`, still `boundedText` → `BG_TASKS_MAX_OUTPUT_CHARS=100k`. ~10 LoC, no new action/state/timers — keeps stateless single-file invariant (`docs/extensions.md: session_start is lifetime`). B removes tail from `status` (breaks `state+tail` contract `index.ts:1548` `--- tail (15 lines) ---`) or needs compat shim + new `logs` action + `fullOutputPath` resolution (pueue log path not stable API).
- ROI. 80% of `status` is `fail→tail→restart`; `all` is rare deep diagnose. Chain graph already separate cap `15/link` `chain-graph.ts:51`/`graphMaxLines` + `10` blocks `graphMaxTasks` — B's separation doesn't help tail.
- Reversible. B can be added additively on top of A later (`logLines` moves to `logs` param); choosing A now doesn't foreclose B. Choosing B now forecloses incremental path.

### Reopened 2026-10-01 (same day) — shape questioned, verdict UNCHANGED, zero LoC

Verdict still **Option A**; shipped 2026-10-01 (see the SHIPPED block at the top of this section — the two open questions below were the last blockers and are answered). What follows is evidence recorded *after* the 2026-09-27 research that bears on the **shape**, not the goal; the corrections below (no offset in pueue, `tail` name taken, no test seam, `--full` forbidden) all shaped the shipped code. Doc-only amendment made while another agent works this tree; no source file was touched.

1. **No offset exists in pueue.** `pueue log` (verified against 4.0.4 on this host) exposes only `-l/--lines`, `-f/--full`, `-g/--group`, `-a/--all`, `-j/--json` — no `--from`/`--since`/`--head`. The 2026-09-27 research never probed this, so a paging variant was implicitly assumed available. Offset would have to be simulated by fetching a large log and slicing locally: full fetch cost per call, plus a multi-round-trip read loop that the tool copy explicitly suppresses. Do not build paging in either shape.
2. **`tail` is already taken.** The `bg_task` schema defines `tail` as the chain-tail marker (`index.ts:1543`). The natural "more lines" param name is therefore unavailable, and a `"all" | n` union beside an existing boolean `tail` is a schema smell. This is the strongest new argument for B's shape (separate `logs` action) over growing `status` again.
3. **No test seam on the tool body.** `handleAction` takes 16 positional params with no unit-test entry point (`index.ts:1092`) — which is why the recorded ship gate is a manual live probe rather than a test. Whichever shape ships should put its read + note composition in a pure module so that gate becomes executable.
4. **Two strings would become self-referential.** `notification-format.ts:73` and `subagent-output.ts:53` both point at `status` as the destination for "more log". Any truncation note added to `status` makes those circular; they are a required edit in either shape and appear in neither the recorded plan nor the `Research backlog`.

**Corrected — `all` must not map to `--full`.** The recorded design maps `all` → omit `--lines` and use `pueue log --full`. pueue's own long help warns against that: *"the json cannot be streamed! If your logs are really huge, using --full can use all of your machine's RAM."* Use a large `--lines` value plus the existing `boundedText` cap instead: same practical result, bounded daemon-side allocation.

**Drifted line refs in "Why A over B now"** (recorded against 2026-09-27 code; left as-written there so the original reasoning stays readable, corrected here): the log call cited as `index.ts:1533` is now `index.ts:1294`; the `--- tail (15 lines) ---` contract cited as `:1548` is now `:1309`.

**Questions — ANSWERED 2026-10-01 (Lavish decision form; blocks cleared):**

- **Q-A. Default `lines` for the deep read: 200 or 500?** → **200** (user-confirmed). Stays inside the 100k char cap on typical logs; 500 saves one round trip on very chatty tasks at similar token cost.
- **Q-B. Does the truncation note fire on running tasks, or terminal only?** → **terminal only** (user-confirmed). A running task showing 15 lines is a live tail, not a truncation, and prompting there invites exactly the polling `index.ts:1519` forbids. The firing gate can only be "returned tail length === cap", the sole signal pueue exposes; accept the false positive on an exactly-15-line log (cost: one wasted call) rather than spend ~10 tokens on every `status` call.

## Lavish report drift (SUPERSEDED 2026-09-27 — kept as drift log + grill Q&A only)

Do not redraw: `plan.md` is the source of truth. What `.lavish/bg-queue-review.html` gets wrong today (all stale at architecture level):

- §1 dispatch diagram: shows `POLL → NOTIFY`; missing waiter,
  `agent_settled` flush, pending file, vanish path.
- §2 chain rule "links silent/notify except tail" → now "hold/silent".
- §3 wake diagram: missing `hold`, `held-timeout`, `vanished`.
- §4b/§8 reference `pause_on_failure` — verified nonexistent; we ship
  `restart --in-place` only.
- Q1/Q4/Q5 settled by evidence above; Q2/Q6 still open.

## C3 split — DONE 2026-09-24 (suite 35/35; post-fix suite 37/37)

- Deleted `pueue-adapter.ts` (compat re-export shim) + `delivery-shim.ts`
  (Delivery-name bridge). Zero importers remain; no re-export shim needed.
- `task-label.ts` owns `sessionLabel` + `taskMetadata` (thin over
  encode/decode); `delivery.ts` + `chain-graph.ts` import from
  `task-state.ts` / `task-label.ts` directly.
- `session-groups.ts` owns the readiness guard (`markReadinessSeen` /
  `wasReadinessSeen`); `task-ops.ts` reads it — the session-groups ↔
  task-ops import cycle is gone.
- `pueue-process.ts` re-exports `PueueState` / `PueueTask` from
  `task-state.ts` (duplicate record removed).
- Footer refresh fan-in is a direct `requestFooterRefresh()` in `index.ts`
  (shim callback registry removed); overlay takes an injected `isHeld`
  predicate wired to `deliveryHost().isHeld` (footer + overlay share one
  predicate, no import cycle).
- `index.ts` drops the dead `isActiveState` import; `subagent.ts` dispatch
  calls `index.ts` `markTaskQueued` / `requestFooterRefresh` directly.
- Report: `.lavish/architecture-review-20260923-1537.html` C3 card +
  step-3 row marked shipped.
- C2/C4 shipped per R2Q4 (Delivery-first) with all round-1+2 verdicts:
  split ship (`delivery.ts` 575 + `delivery.test.ts` 9 pass, suite 23/23;
  chain `145→146→147` live; `chain-graph.ts` 199 + `chain-graph.test.ts`
  6 pass, suite 29/29; R2Q2 tail-time sync log reads removed) ·
  pending store internal · dormant knobs/fields deleted · injected
  `waitFor(id)` runner · returns-effects (`observe → effects`, host
  performs) · Delivery-owned capture+stamping, graph reads stamped blobs ·
  three injected graph readers · Delivery-first order (C1 `task-label.ts`
  113 + 5 pass, suite 35/35, `chainid:` reserved for chain-first).
- Post-C3 tail-output fix (this session): claimed-successful hold stamp at
  delivery + ancestor-blob retention + chainAfter attach; delivery.test.ts
  +2 hold-park cases; suite 37/37.

## C1/C2/C3 deepening — SHIPPED 2026-09-27 (suite 140/140)

Architecture review 2026-09-27 (delivery + overlay sweeps, `pueue:3` /
`pueue:4`; report `/tmp/architecture-review-1790476385.html`; grill
`.lavish/architecture-grill-20260927.html` Q1–Q9 all settled;
`fallow` + `fallow-review` pre-checks). Verdict: no broad pi-SDK
abstraction — formalize the narrow seams (recorded as
`docs/adr/ADR-0001-no-broad-pi-sdk-abstraction.md`; extends the
2026-09-24 "Generic `BackgroundManager` — REJECTED" note).

- **C1 Sender** (`delivery-sender.ts` 96→179): one `Sender.send(kind,…)`
  behind the host seam — bodies, `wakeFor`, receipts, unbound fallback
  (`DirectSender`) inside; `HostGateway` cut to
  `{sendFollowUp, sendNotify}` (Q2 narrow cut). `index.ts` deleted
  `piSend`/`extensionPi`/`hostGateway`/local `wakeFor`/local
  `emptyObserveResult` (now imported)/`sendNotifyNote`/inline receipt
  blocks + shims (`observeTaskTransitions`, `deliverTerminal`,
  `notifyTerminal`, `noteVanishedPending`, `claimHoldPredecessors`,
  chain-graph shims, `result.parked` loop). `delivery.ts` deleted
  `claimHolds`/`isClaimed`/`isHeld`, `ObserveResult.parked`.
  `sleep()` dup folded (`pueue-process.ts` export, `session-groups.ts`
  copy deleted). 5 new `Sender` tests; wake test pins real `wakeFor`.
- **C3 dispatch** (new `task-dispatch.ts` 221 + `chain-inputs.ts` 177 +
  `host-shims.ts` 93): `planDispatch` (pure label grammar) +
  `dispatchTask` (duplicate close → add → post-add sequence) with
  injected runners — both dispatch paths converge; `index.ts` start
  branch ~90 lines → one call. `chainInputSummaries`/`collectChainInput`
  moved to `chain-inputs.ts` behind `ChainInputsBackend`; `index.ts`
  keeps thin wrappers, `subagent.ts` crosses directly (file store
  load-only + `pueue log`). `host-shims.ts` bound once by `index.ts`;
  `subagent.ts` imports statically — **0 import cycles** (was
  `index.ts ↔ subagent.ts`). Fixed latent double-mint (pre-plan mint
  discarded, documented). 9 dispatch + 5 chain-inputs tests.
- **C2 backend** (new `task-backend.ts` 342): full 7-op `TaskBackend`
  (`list/log/kill/restart/bulkRestart/clean/chainInputs`) + `PiTaskBackend`
  + `FakeTaskBackend` + shared `restartLinks` (tool + overlay converge).
  Inspector constructor break `(theme, done, backend, requestRender)`;
  deleted `IsHeldPredicate` + 7 `TaskOverlay*` types. Dup collapses
  (fallow-confirmed, zero inspector clones): `renderRow`, `runOp`,
  `loadLogInto`, `resetSelection`, `stepTo`. 6 backend tests.
- Net: `index.ts` 1882→1489, inspector 1140→1077; diff +538/−866.
  `bun test` 140/140 (was 115). `fallow --circular-deps` 0 cycles.
  Deferred: C4 chain-topology owner, C5 notification-renderer +
  Delivery 22→4 facade.

## `<recent-output>` 5-line shell tail in follow-up notifications (shipped: c170b38 on `feat/recent-output-5`; guidance wording updated with the formatOutput seam below)

> Status 2026-09-27: row drafted before code (contract change — the tool
> description promises "without embedding logs"). Live observation:
> metadata-only notifications get skipped (no fetch); a 5-line preview
> lets the model triage without the `status` round-trip.

- **Trigger:** shell-command follow-ups only (`!meta.subagentAgent`),
  in `sendFollowUpBody` from the already-captured bounded tail
  (`capturedOutput` — no new daemon read). Last 5 non-empty lines,
  each ≤160 chars, XML-escaped; block omitted entirely when empty.
  Shape: `<recent-output lines="5" truncated="true">` + untrusted-tail
  note + `<text>`, distinct from per-link `<output>` in `<task-N>`
  chain blocks. Two-tier `Use bg_task action=status …` instruction stays
  below it (shell: "to see its last 15 log lines"; subagent tasks carry
  no block, so: "to check its state").
- **Non-goals:** no subagent raw tail (shaped `<subagent-result>` +
  trust note stays the ceiling — raw would double-deliver the JSON
  stream and bypass "treat as data"); no change to `status` tail (15
  lines), chain blocks, or capture path. ANSI left as-is (status does
  the same).
- **Tests:** shaping unit (blanks stripped, per-line truncation,
  escape, empty → omitted) + body assembly (shell gets block,
  subagent does not — rows in `notification-format.test.ts`).
- **Validation:** `bun test` + `LOAD_OK` (`pi -p`) + one live shell
  task proving the 5-line block arrives in the notification.

## Shipped: `formatOutput` notification seam + honest guidance wording (2026-09-27)

Settled over three grilling rounds (HTML report with the full Q1–R3
record). Supersedes the "C5 notification-renderer" deferral above.

- **Seam:** `notification-format.ts` — `formatOutput(kind, data)` owns
  the five body shapes (`followUp · immediate · manualStop · superseded ·
  vanished`), field order, conditional omission, escaping, and the
  shell/subagent output-block gate (raw `capturedOutput` in, block out).
  The five inline body assemblies in `index.ts` are gone; callers pass
  raw data. One optional-field data bag; the per-kind matrix lives in
  the module, not in types.
- **Renderer:** one exported `renderTaskBlock` + `truncatedBlock` in
  `chain-graph.ts` feeds both `<task-N>` surfaces (tail push and
  dispatch-time prompt prefix via `chain-inputs`) — tag drift impossible,
  no new dependency edge.
- **Footer honesty:** `action=status` returns a `LOG_LINES` tail by default
  (15; deep read via the `logLines` param, Option A SHIPPED 2026-10-01 — still
  no full-log path, `--full` is never used), so the
  footer says "to see its last 15 log lines (logLines param for deeper tails)" for shell tasks; subagent
  bodies (no `<recent-output>`) say "to check its state". The
  `<recent-output>` note reads "more via bg_task action=status (default last
  15 lines; logLines for deeper tails)".
- **Tests:** `notification-format.test.ts` table (5 kinds × optional
  presence, byte-pinned bodies) + full suite: `bun test` 170/170.
- **Rename:** the static guidance tag `<instruction>` → `<directive>`
  (extension-authored protocol vs the user-authored
  `<completion-instruction>`, which stays — 1:1 with the
  completionInstruction param). Zero test assertions on the old tag;
  payload-contract row above updated.

## Security audit 2026-09-27 — validated findings (all TRUE except L2 PARTIAL)

Scope: focused static pass over production TypeScript (~10.5k LOC) + one
bounded pure-function harness of the real `isDangerousCommand()`
(sandboxed, empty env, no target I/O, nothing destructive executed).
Trust model: model tool inputs, task stdout, pueue labels, repo content,
and on-disk records are lower-trust; the user terminal, model context,
and peer Pi sessions are the affected principals.

- **M1 (TRUE, code gap verified / terminal effect static-only):**
  `escapeXml` (notification-format.ts:56-63, duplicated index.ts:252,
  chain-graph.ts:59) is 5-entity replace only — ESC/C0/C1/OSC/CSI pass
  through to `pi.sendMessage({display:true})` (index.ts:736-752) and the
  overlay (`wrapTextWithAnsi`, background-task-inspector.ts:1038,1061).
  Fix: `stripTerminalEscapes()` before `escapeXml` + inspector fields.
  Residual: live OSC-8 repro deferred (emulator-dependent, outside repo).
- **M2 (TRUE, harness-confirmed):** `r''m -rf`, `git 'push'`,
  `find -delete`, `shred`, `chown` all return false (allowed).
  Fix: quote-normalize before matching; extend DANGER
  (find -delete, shred, chown); guidance → best-effort.
- **M3 (TRUE, same-uid):** ownership is bare
  `decode(label).sessionId` compare (task-state.ts:270-280,343;
  task-backend.ts:286,295); no blob↔label agreement (delivery.ts:642
  label wins); forged `note:` renders trusted + `triggerTurn:true`.
  Fix: require dispatch-blob agreement for followUp wake; mismatch →
  no-turn untrusted note. Document the same-uid ceiling (0700 blob
  store stops other-uid only; full fix needs per-session daemon
  isolation — blob check raises `pueue-add-only` to
  `must-also-write-blob-store`). Residual: restart/chain-graph
  label-only attribution paths stay label-based (documented, not gated).
- **M4 (TRUE in-repo / pi-core hinge unverified):** `subagent.ts:942`
  `ctx.hasUI &&` fails open headless; inline path (:956-959) fails
  closed. Fix: drop the conjunct for the isProject branch → reject
  headless like the inline path. Residual: whether pi core gates
  headless project agents independently (outside repo).
- **L1 (TRUE):** `chain-graph.ts:279` line-cap only; `stampBlob`
  persists raw. Flood rides graph `<task-N><output>`, not
  `<recent-output>` (bounded 5×160). Fix: `boundedText` on the push
  path (same 4000 budget as `CHAIN_BLOCK_MAX_CHARS`).
- **L2 (PARTIAL — vector TRUE, fail-open FALSE):** `subagent.ts:414`
  bare positional allows flag-parse of dash-leading model, but the
  result is `{error}` (fail-closed, blocks dispatch), not `{}`
  (`{}` is spawn/timeout only). Fix the one-liner anyway:
  `["--list-models","--",query]`.

## Residual / deferred verification (not fix-blockers)

- M1 live OSC-8 repro via a bg task + `/tasks` inspection.
- M4 pi-core headless gate question.
- Pueue task env-inheritance semantics.
- Full-coverage pass (focused mode: single pass, no coverage ledger;
  tests, docs, and pi-core interactions outside scope).

## Per-run-once delivery + dupe instrumentation — SHIPPED 2026-09-28 (suite 195/195)

Invariant locked: each (sessionId, numericId, run) notifies at most once.
A pueue id may legitimately produce TWO notes across runs — `restart -i`
re-runs the same id, and a vanish note may precede the real terminal
Success — so truth keys include a run generation (`PendingEntry.runSeq`,
bumped on every noteDispatch incl. restart re-dispatch, floored off the
vanish tombstone so post-vanish re-dispatch advances past it).

- **Step 2 instrumentation (trace-only, no semantics change):**
  `delivery-sender.ts` `contentHash()` (sha256/12 of the body) rides
  every receipt; `Sender.dupeSummary()` classifies per-id confirmed
  pairs — same hash twice = `resend-suspect` (one run sent twice),
  different hashes = `multi-run` (restart / vanish→Success, allowed).
  `bg_task list` `receipts:` line shows `#hash` per receipt + the
  summary. Unconfirmed sends never flag. 3 new tests.
- **Option A kept (at-least-once):** `send→confirm` + `waiter-wins`
  retry unchanged — B (mark-before-send) trades rare dupe for silent
  loss; C (exactly-once) needs a Pi-core receiver dedupe the extension
  cannot build alone.
- **H3 tombstone (file-backed, closes the deferred gap):**
  `vanished-<hash>.json` in `bgTasksTmpDir()` maps
  (sessionId, numericId) → tombstoned runSeq; rehydrated on construct
  alongside pending/outbox. `confirmVanish` tombstones the vanished
  generation; `reconcile` adopts only blobs with `runSeq > tombstoned`
  (same-generation stays quiet), and the record-only pass exempts
  tombstoned ids so `vanish→reload→Success` re-notifies instead of
  being suppressed. 2 new tests (runSeq bump, reload H3).
- **Restart re-run = new run (allowed to notify again):**
  `resetForRestart` already cleared truth; runSeq makes it explicit —
  the re-dispatch is generation N+1, not a duplicate of generation N.
- Wild-dupe verdict from code read (no live probe yet): waiter+poll+
  catchup+reconcile collapse on the `settled` map key + `isDelivered`
  gate, so outside the crash-between-send-and-confirm window and the
  two by-design multi-run cases, no resend path exists. If the
  receipts line ever shows `resend-suspect`, that is the crash window
  (or a new bug) — report it, do not relax the gate.

## U4b live-probe findings — pueue:161 (2026-09-28, delegated bgtest agent)

Suite green (271/0); live ephemeral `pueue:161` done/success but left an
orphan. Three pre-existing defects on this branch, not introduced by the test:

1. **Stale branch label:** registry + Details claim `worktree-pi-agent-161`,
   but the real git branch is `worktree-ephemeral-pending-mullcnuk`
   (`git worktree list` confirms; `git branch --list worktree-pi-agent-161`
   → none). Cause: `dispatchTask` calls `createEphemeral` with
   `worktreeBranchName(pendingSlug)` (`task-dispatch.ts:535`) while settle
   stamps `worktreeBranchName("pi-agent-<id>")` (`:553`). The suite pins the
   misleading label (`task-dispatch.test.ts` asserts
   `branch === "worktree-pi-agent-41"`).
2. **Terminal rescue can't remove settled ephemeral trees:** on keep-false,
   `rescueWorktreeIfOwned` → `removeNamedWorktree({slug: "pi-agent-161"})`
   (`index.ts:523`) derives the path as `.pi/worktrees/pi-agent-161`
   (`worktree.ts:177`), which doesn't exist → `git worktree remove` fails →
   tree/branch/registry row all left behind (fail-closed). Delivery of the
   `pueue:161` follow-up confirms the hook ran and the orphan remains.
   `branch -D` would also be a no-op (wrong name from #1).
3. **Orphan residue:** tree + branch + registry row for `pueue:161` persist
   post-completion (left for inspection).

Fix DECIDED (minimal, no dir renames — dirs are never moved):
- Settle carries the REAL `path+branch` into the record: caller passes
  `worktreeBranchName(pendingSlug)` (the branch `create` actually made),
  not `worktreeBranchName(pi-agent-<id>)`. Record stays truthful; slug
  remains `pi-agent-<id>` (+ taskId stamp).
- Rescue deletes by RECORD `path+branch`, not slug-derived path:
  `removeNamedWorktree` gains optional `path`/`branch` overrides; the
  rescue call site passes `record.path`/`record.branch`. Same for the
  rollback `removeEphemeralTree` branch delete (explicit branch, still
  best-effort).
- Tests updated to pin truthful branch + record-path removal; then
  re-live-probe `worktree:ephemeral` → clean tree actually removed,
  registry row dropped.

## U4b re-live-probe verification — pueue:163 (2026-09-29, PASS)

`pwd` with `worktree:ephemeral` on the fixed code. All decisive checks pass:

- Dir `.pi/worktrees/ephemeral-pending-mum7nf31` removed (only the two
  pre-existing orphans remained).
- Branch `worktree-ephemeral-pending-mum7nf31` deleted
  (`git branch --list` empty).
- Registry `/tmp/pi-bg-tasks/worktrees-registry.json` = `[]` (was absent
  pre-probe — confirms `bgTasksTmpDir()` = `/tmp/pi-bg-tasks` and the
  settled row was dropped, not left behind).
- Clean-tree rescue removed, not kept (`hasWorktreeChanges` → keep=false
  → record-path remove path exercised end to end).
- Task ran in the real tree
  (`pwd` = `.../.pi/worktrees/ephemeral-pending-mum7nf31`).

Two handoff sub-checks could not be confirmed as written:

- Details `Worktree:` line does not exist in code (zero hits in `*.ts`;
  plan deferred it as Phase 2a surface) — nothing to verify.
- `subagent worktree:ephemeral` not live-probed (no agents installed);
  subagent path (`subagent.ts:823-845`) shares `dispatchTask` +
  settle/rescue with the probed `bg_task` path — coverage by code-share.

Orphan cleanup (pueue:161 + pi-agent-153 trees/branches) BLOCKED at
commit time: the environment denies it — `git branch -D` is refused by
a `core.git:branch-force-delete` guard and `git worktree remove` by
`strict_git:worktree-remove`. Left for the user to run by hand:
`git worktree remove --force` + `git branch -D` for both
`ephemeral-pending-mullcnuk` and `pi-agent-153`. Both verified
`git status`-clean (no unique work) before the attempt.

## Git invocation hardening (`runGit`) — LAYER 2 SHIPPED 2026-10-01, LAYERS 1+3 DEFERRED

Reviewed against openai/codex (`worktree/src/git.rs`) and worktrunk
(`shell_exec.rs`) after an explicit cost/benefit pass. Context that demoted this
from security work to hygiene work: this repo is `private`, 0 stars, 0 forks,
no licence, "not a distributable pi-package" — blast radius of the whole subsystem is
one person. Full scorecard + measurements: `.lavish/git-invocation-hardening.html`.

All three layers do the same kind of thing — stop git from running something its
config asked for. They differ only in where the instruction came from:

| Layer | Instruction comes from | Technique |
|---|---|---|
| 1 | environment (`GIT_DIR`, …) | delete the vars from the child process |
| 2 | machine config (hooks, fsmonitor) | `-c` overrides on the command line |
| 3 | the repo's own `.git/config` (`filter.*`) | read it, blank each filter found |

### LAYER 2 — SHIPPED 2026-10-01 (bug fix, not just hardening)

`worktree.ts`: `GIT_HARDENING_FLAGS = ["core.hooksPath=/dev/null", "core.fsmonitor="]`,
prepended to every spawn in `runGit` (20 LoC, 8 of them code).

- **The bug it closes (measured):** a `post-checkout` hook that exits 1 makes
  `git worktree add` return non-zero **even though the worktree was created**
  (exit=1, tree still registered). `createEphemeralTree` (worktree.ts:463-465)
  treats non-zero as failure → **rollback of a healthy tree**.
- **Honest scope correction (added on self-review):** this needs a `post-checkout`
  hook, *not* `pre-commit`/`pre-push`. This repo's 3 active hooks are
  `pre-commit`/`pre-push`, which `git worktree add` never triggers, and no
  `post-checkout` exists in any repo checked on this machine. So this is a
  **latent** defect, not a live one — it bites only when a session runs in a repo
  that defines `post-checkout` (husky-style projects, repos that rebuild
  artifacts on checkout). An earlier draft of this entry said "not hypothetical"
  off the raw hook count; that was wrong.
- **Same conditionality applies to the 8s→0s gain** — a *slow* hook is also a
  slow `post-checkout`.
- **Scope safety:** `runGit`'s only callers are worktree-lifecycle ops (`rev-parse`,
  `status`, `rev-list`, `worktree add/remove`, `branch -D`, `prune`) — none trigger
  `pre-commit`/`pre-push`, so this repo's lefthook config is unaffected. Verified
  before shipping, not assumed.
- **Interacts with the planned `--no-verify` retry** (see the worktree deferred
  block above: "hook rejects → retry once `--no-verify` + note"). No `git commit`
  exists in bg-tasks yet, so nothing regressed. When that path lands, layer 2 makes
  the retry unnecessary — hooks simply never run in an ephemeral tree. Decide then
  whether agent-side commits *should* get pre-commit validation; today they would not.
- **Deliberately NOT shipped:** `attr.tree`, `core.attributesFile`,
  `GIT_LFS_SKIP_SMUDGE`. All three are filter-adjacent (= layer 3) and the LFS one
  changes file content semantics. Matches the layer 3 deferral below.
- **Test:** `worktree.test.ts` → "runGit hardening (layer 2: hooks)". Real git, with
  a **control step** asserting unhardened `git worktree add` throws, so it cannot
  pass vacuously. Verified red: removing `GIT_HARDENING_ARGS` fails it at
  `expect(res.ok).toBe(true)`.
- **Validation:** `bun run validate` → typecheck 0, gate PASS (Tier 1 0 / Tier 2
  0→0), watch-sdk PASS (29 symbols, 5 modules), `bun test` 495/0.
- No new dependency (`git` was already listed), so no `DEPENDENCIES.md` row.

### LAYER 1 — DEFERRED (genuinely deferred, not rejected)

- **Measured real:** a stray `GIT_DIR` produces a **three-way split**, not a clean
  redirect — git-dir from one repo, toplevel from another, index from a third.
  `GIT_INDEX_FILE` provably stages repoA's `marker.txt` into repoB's index.
- **Why deferred:** nothing in our stack exports `GIT_*`, so there is no current
  trigger. Correctness nicety, no user-visible benefit.
- Already solved as routine issue-numbered hygiene elsewhere: worktrunk
  `scrub_git_discovery_env_vars` (`shell_exec.rs:684`, issue #3373, 5 vars),
  codex `base_git_command` (16 vars). Not novel, not urgent.
- **Re-entry trigger:** any wrapper/harness that exports `GIT_*` around pi (running
  pi inside another git tool, a container entrypoint, a CI shim). ~12 LoC to add.

### LAYER 3 — DEFERRED (closer to rejected than layer 1)

- **Mechanism verified working:** probe + blank does stop a hostile `filter.evil`
  on checkout (marker file absent when hardened, present when not).
- **Why deferred:** the smudge/hook trap **fires at `git clone` time**. By the time
  we run `git worktree add`, the repo has already been cloned and that config has
  already executed once. Re-firing it on an already-accepted repo buys ≈ zero
  marginal security, for ~95 LoC of probe/parsing/escaping, plus trust-boundary
  logic that can misfire, plus **breaking LFS**.
- **Re-entry triggers:** (a) bg-tasks routinely dispatching into third-party clones,
  or (b) this repo becoming distributable to users other than its author.

# bg-tasks plan (subagent + background tasks)

> Status 2026-09-24: minimal feature set DONE and live-verified. This file is
> the source of truth; `.lavish/bg-queue-review.html` predates most patches
> (its §1–§4 diagrams miss waiter/settled-flush/pending/hold/vanish — see
> "Lavish report drift" below) and is kept for the grill questions only.
> `.lavish/architecture-review-20260923-1537.html` (r3) is the current review
> and is NOT drifted: Steps 0–3 DONE (136→137→138 graph, delivery.ts 575+9
> tests suite 23/23 with 145→147 live, chain-graph.ts 199+6 tests suite 29/29,
> C1 task-label.ts 113+5 tests + C3 adapter+shim deleted suite 35/35).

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
6. **Reload-proof pending + vanish-loud** (`PendingEntry` file in tmpdir)
   - Written pre-waiter on every dispatch; removed on delivery/vanish/claim.
     Reload adopts same-session pending (active → fresh waiter,
     terminal-undelivered → immediate deliver); other-session untouched.
     Pending id absent + undelivered → one `vanished` note, then forgotten.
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

## Next (MVP first: chain context inheritance, then orphan-adoption)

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
     after tail's own fields, before `<instruction>`):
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
3. **Wake-seam known issue** (r3 Step 1, PARTIALLY VERIFIED 2026-09-25 — plain-bun unverifiable, pi-runtime verified for the content path): follow-ups
   arrive as notifications, never as turns, even with the idle re-arm fix — the
   queue drains only via settle flushes. This is about whether Pi resumes the
   agent to reply to a delivered follow-up, not whether the notification/content
   arrives. Chain-graph content verified; wake path still needs interactive
   verification after reload. LIVE-VERIFIED 2026-09-25 (pi runtime, no reload): `bg_task start "sleep 5; echo WAKE_SEAM_OK"` follow-up → content arrived intact (`WAKE_SEAM_OK` in `pueue log`, `bg_task status` Done/Success, blob cleaned via `pueue clean`); the follow-up itself surfaced as a terminal notification, not a resumed turn — the wake half (notification vs turn) stays OPEN (see `Open live verifications` below for the human-eyes protocol; herdr sibling delegation rejected 2026-09-25 — different sessionId/group, lifecycle states don't distinguish notification vs turn, /reload kills the observed agent). Chain-graph content verified; wake path half-open.
3. **Lavish HTML refresh** (optional): §1–§4 diagrams + §8 table predate
   waiter/settled/pending/hold/vanish; either redraw or mark superseded.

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
   - SHIPPED 2026-09-25: `TaskInspector` takes `loadChainInputs?: TaskOverlayChainLoader` (`background-task-inspector.ts:154`, blob-only summary lines), `/tasks` overlay passes `(task) => chainInputSummaries(task, sessionId)` (`index.ts`). Unit tests cover `collectAncestors` walk only — loader wiring OPEN (see `Open live verifications` below for the human-eyes `/tasks` protocol; TUI-driven, flaky via herdr pane reads — the walk underneath is already unit-tested).
   - CODERABBIT FIXES 2026-09-25: same shaping as Next §1 (trim-safe
     first-line, `pending` default, non-terminal honest) — the overlay
     row shares the contract, not the code path.

## Open live verifications — human-eyes only (0 LoC, opportunistic, no delegation)

- Status 2026-09-25: two items stay OPEN, both verifiable only by a human driving a live interactive session. No code to write, no herdr sibling delegation (rejected 2026-09-25: a sibling agent gets a different sessionId/group so it replicates the mechanism elsewhere instead of verifying this session; herdr `unknown`/`idle`/`done` states don't distinguish notification vs turn; the `/reload` step kills the observed agent; TUI overlay reads via `pane read` are flaky and prove the tool path, not the render).
- V1 wake-seam turn half (§3): protocol — `bg_task start "sleep 30; echo RELOAD_TURN_OK"` (follow-up) → `/reload` mid-sleep → observe whether the follow-up resumes as a turn or lands as a terminal notification; then `bg_task status` + `pueue log` for content intactness, `pueue clean --successful-only` for hygiene. Pass = turn resumes with output intact; note the outcome here, keep the content-path verdict unchanged on failure.
- V2 Chain-inputs overlay (§5): protocol — dispatch a short chain (`after:` + `chain:"new"` tail), open `/tasks` Details on a middle and the tail link: members show the `Chain inputs` row (topo-order upstream summaries + instruction, still-running shows `output pending`); non-chain tasks show no row. Pass = row present/absent exactly so; failure reorders Phase 2 work, never scheduling.
- Hygiene: one probe at a time, same-session group only, `pueue clean` after; record pass/fail inline in §3/§5 and close this section when both pass.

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

## Explicitly not next

DAG engine, daemon-side output piping, dynamic mid-run enqueue,
array-command chains, timeout params, `onFailure`/`onManualStop` params.
C5 AgentCatalog + C6 SubagentReport: PARKED until delivery lands (r3 Step 4).
Worktree management: separate `worktree.ts` track, out of scope here.
Generic `BackgroundManager` abstraction over pueue — REJECTED 2026-09-24: keep `pueue-*` naming. C3 already isolates swap surface to 4 files (`pueue-process`/`session-groups`/`task-state`/`task-ops` + `delivery` `waitFor` injection). No second backend = wrong abstraction; extract `TaskBackend` only when 2nd impl exists. See r3 C3.

## Next (proposed 2026-09-25): minimal agent catalog — JSON-first, .md as sugar (REPLACES 2026-09-24 lean slice)

Status 2026-09-25: DECIDED — stash/enqueue will NOT be wired (discard confirmed 2026-09-25: no `delay`/`stashed`/`enqueue` params on either schema, no `--stashed`/`--delay` in either `addArgs` (`subagent.ts:750`, `index.ts:1161`), no `enqueue` action, waiter spawns unconditionally at both dispatch sites; params alone (~10 LoC) unshippable — proven `wait -q <stashed>` rc124 hang forces waiter-suppression + release action (~70-100 LoC Tier 1, ~150+ Tier 2 with shutdown-guard/parking-lights/ stuck-tail guard). Keep the 2026-09-25 probe notes below as docs; raw `pueue add --stashed/--delay` + `pueue enqueue` from shell remains the manual path). Hold-seam sweep CLOSED 2026-09-25 (0 LoC). OPEN manual-only: wake-seam interactive verify (§3), `/tasks` Chain-inputs eyeball (§5). Next build: agent catalog Phase 1 below (~40 LoC, fits minimal).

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

### Phase 2: .md via JSON (file scan + listing) — ~40 LoC delta on Phase 1

1. **`loadAgentsFromDir(dir, source)` now maps through JSON** — `parseFrontmatter<AgentFrontmatter>(content)` → build `InlineAgent {name: fm.name, description: fm.description, prompt: body.trim(), tools: parseToolList(fm.tools), model: fm.model}` → `createAgentFromJson()` — single validator, field errors per-file to `failedFiles` (like Claude's `failedFiles?: {path, error}[]`). No separate `loadAgentsFromDir` validator.
2. **Walk > nearest** — replace `findNearestProjectAgentsDir()` with `getProjectDirsUpToHome(cwd→gitRoot)` (`while(dirname)` ~15 LoC, monorepo fix), `statSync` existence check suffices (<50 files).
3. **`--list-agents [query]` = `--list-models` clone** — flat table `name | source | description | filePath` from `discoverAgents()+formatAgentList(maxItems)` for LLM discovery.
4. **Ephemeral `agent="path/to.md"` removed** — superseded by `agentInline`; if kept as compat, implement as `readFile(path) -> Phase-2 mapper -> createAgentFromJson({source:"file"})`, not a separate loader. Do not add `auto-scan skills/*/references/agents/` — file path already covers it via inline.
5. **Simple last-wins `Map`** — `builtins→user→projects` = active. `prompt()` appends `Available: - name: whenToUse (Tools: …)` like Claude's `formatAgentLine()` for verbal `use planner` resolve.
- Precedence contract (RECORDED 2026-09-25 — `discoverAgents` is source of truth): same-name collisions resolve last-wins `builtin → user (~/.pi/agent/agents/*.md) → project (.pi/agents/*.md)` as FULL replacement (prompt+tools+model, not merge); `agentScope` gates which layers load at all (`"user"` never sees project files — a `scout.md` that "doesn't work" needs `agentScope:"both"`); ephemeral `agentInline` prepends ahead of all three (inline wins on collision, never `project`, confirm clamp unaffected). Phase 2 + `--list-agents` must preserve this order.
6. **Deferred gating** — do NOT expose `isLLMInvoked`/`llmOnly`/`userOnly`/`permissionMode`/`background` gating; `whenToUse` description + `tools` is enough for LLM via `prompt()` list.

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

## Need further research: scheduling (delay/stashed/enqueue) + cron — PROBED 2026-09-25

- Pueue 4.0.4 native, verified via `pueue add --help` / `pueue enqueue --help` (web research failed on TLS clock skew, local CLI is ground truth): `add -s/--stashed` + `enqueue [ids]`, one-shot `add -d/--delay <expr>` / `enqueue -d`, `--after` (already used), groups/parallel/pause. No repeat/cron.
- Thin passthrough only (daemon-owned, reload-safe, already visible via `isActiveTask` stashed/queued) — unlike the rejected client-side create/append/start queue. Feasibility research must cover `delay` + `stashed` params on both dispatch paths, an `enqueue` action, and orphan policy for delayed tasks (they outlive the turn by design).
- PROBED 2026-09-25 (default group, live daemon):
  - `add --stashed` → status `Stashed` (enqueue_at null); `add --delay "10 seconds"` → also `Stashed` with enqueue_at set. `taskState` lowercases to `stashed` — already `isActiveTask`, footer counts as queued, `stopTask` removes (no running process). No code change needed for state handling.
  - `pueue wait -q <stashed>` BLOCKS FOREVER (rc=124 under 5s timeout) — a waiter spawned on a stashed/delayed task never resolves until enqueued. Dispatch of stashed tasks must NOT spawn the completion waiter (or must defer it to enqueue time).
  - Stashed chains work: `E1(stashed) → E2(stashed, after:E1)`; `enqueue E1` runs E1, E2 stays Stashed; `enqueue E2` runs it after E1 succeeds. Failed-head propagates: F1 `exit 1` → F1 `Failed:1`, F2 `DependencyFailed` (daemon-native, matches the all-must-succeed rule).
  - Chain-aware edit verdict: NARROW — `remove` on a STASHED MIDDLE link FAILS (`The command failed for tasks: 200`, link stays Stashed, deps `[199]` intact). Safe review = remove TAIL-only (or remove whole chain); replace = remove tail + re-add with same `after:` + same `chainid:`. Pueue `edit` opens `$EDITOR` (not agent-safe) — no plan-editor. Approval enqueues only the reviewed chain via `enqueue <ids...>` (selective, per-id).
  - Stuck-tail hazard: `enqueue G1 G3` while middle G2 still Stashed → G3 sits `Queued` behind G2 until `enqueue G2` releases it. Review UI must show the full ancestry (the Chain-inputs overlay row, plan Next §5) so the human sees the un-enqueued middle.
- Also research whether a stashed chain can be reviewed and safely edited: removing/replacing a member can affect downstream `--after` dependencies and chain metadata; Pueue's task-level edit/remove commands do not provide a chain-aware plan editor. Determine safe supported operations and how approval enqueues only the reviewed chain.
- Cron without patching pueue: only the self-rearming hack (a task re-adds itself with `--delay`, or the extension re-dispatches on completion). Fragile: dies on kill/fail/clean/reset, drifts, sprawls labels; extension-side re-arm needs the host alive plus persisted schedule (expr, next fire, catch-up policy) — recurrence is inherently stateful, so it cannot stay stateless by offloading to the queue; pueue stores one-shot delays, not recurrence. True cron belongs in system cron/systemd or a pueue fork, not this extension.
- Verdict: one-shot delay/stash stays thin and daemon-owned; do not offer cron. `ce-ideate` scheduling run 2026-09-25 DISCARDED with the feature (artifact `docs/ideation/2026-09-25-bg-tasks-scheduling-ideation.html` deleted, `docs/ideation/` empty; checkpoints survive only in OS tmpdir) — 14 ranked ideas recorded in session history only. Scheduling Tier 1 (~70-100 LoC) + Tier 2 (~150+ LoC) both violate minimal; re-enter only on recurring review-before-run / deferred-execution demand, as one atomic unit (params + suppression + `enqueue` together, never params alone).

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

## Lavish report drift (what `.lavish/bg-queue-review.html` gets wrong today)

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

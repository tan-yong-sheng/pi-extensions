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
   - Input side (successor *receives* context) deferred: MVP is tail-push
     only. Subagent prompt-prefix vs shell env/stdin decided at build.
2. **Reload-orphan adoption test — PROVEN LIVE 2026-09-24 (pueue:173)**: `sleep 30` + `/reload` at ~26s (mid-sleep) → task finished post-reload, no wake until the next `agent_settled` (wake-seam behavior, not a bug in adoption — delivery sat queued with `deliveredAt=false`), then exactly one `ORPHAN_OK` follow-up with no `<output>`-less dupe; pending blob cleaned (173 absent), suite 48/48. Probes 139/141/143 confirmed non-counts (waiter-path deliveries). Reconcile-adopt + settle-flush path CLOSED live.
3. **Wake-seam known issue** (r3 Step 1, open, content-path separate): follow-ups
   arrive as notifications, never as turns, even with the idle re-arm fix — the
   queue drains only via settle flushes. Chain-graph content verified; wake path
   still open.
3. **Lavish HTML refresh** (optional): §1–§4 diagrams + §8 table predate
   waiter/settled/pending/hold/vanish; either redraw or mark superseded.

4. **Chain-first declaration (hold-removal successor — SHIPPED 2026-09-24, plan `plans/2026-09-24-2002-feat-chain-first-hold-removal-plan.md`)**
   Forward-declared chains; chain-first as a logical `chainid` in `--label`, not a pueue group.
   - SHIPPED: U1 codec (`chainId`/`isTail` + `mintChainId`/`parseChainParam`), U2 dispatch enforcement on both tools (non-tail forces silent, stated in result), U3 Delivery classify (non-tail stamps + silences; tails follow-up), U4 graph collects by `chainid:` + `chain:` edges, U5 `hold` deleted from dispatch/schemas/UI (decode-only legacy), U6 migration (old `hold` → silent-with-output), U7 docs/help/plan.
   - LIVE-VERIFIED 2026-09-24: forward chain 167→168→169 (`chain d775b98ddc44`): non-tail links dispatched silent (forced, stated), tail follow-up; all three Success with labels `chainid:d775b98ddc44` (+`tail:1` on 169); blobs for 167/168 stamped (`CHAIN_A_OK`/`CHAIN_B_OK`, `deliveredAt` set) for the tail walk. Suite 48/48. Tail notification arrived as exactly one wake for pueue:169 carrying both ancestor blocks (`<task-168>` + `<task-167>`, each with `<output>`, instructions, `<after>pueue:167</after>` on 168) — no early wake from either non-tail link.
   - Remaining per plan verification contract: text-search sweep for hold seam (only decode-compat + history + no-op shim remain). Mid-chain reload probe CLOSED (see below).
   - The race: `after:` declares the edge backwards (B→A) after A already chose its wake mode. `A = start(echo fast, follow-up)` finishes in ~3s → idle flush (~2s) delivers a turn and removes the blob; `B = start(..., after:pueue:A)` arrives too late to silence/inherit. Nothing retroactive can unsend A's turn. Fast tasks outrun chain declaration every time.
   - Why not a pueue group: groups are parallelism pools (slots, pause/start affect scheduling). One group per chain fragments the pool, needs create/cleanup lifecycle, and still carries no "silent except tail" semantics — the mapping would be re-implemented anyway. Wrong tool.
   - Minimal stateless version (no registry, no new daemon state — same statelessness as `chain:<ids>` today):
     - Chain creation = client-side id (`chain:new` → returns `chain:<uid>`). No server object, nothing persisted.
     - Every link carries `chainid:<uid>` in the label; only the tail carries the tail flag (`onCompletion:follow-up` + explicit tail marker). Dispatch enforces: non-tail links force `silent` regardless of requested `onCompletion`, stated in the result text. The LLM can't forget, and a 3s A can never notify because it was never allowed a wake mode.
     - Tail graph walk collects by `chainid:` + `chain:` edges instead of BFS from one tail dep — same rendering, no new store.
   - MID-CHAIN RELOAD PROBE CLOSED 2026-09-24: forward chain 170→171→172 (`chain 183c2b388e1c`, slow middle `sleep 45`), `/reload` while 171 ran. Exactly one tail wake for pueue:172 carrying both ancestor blocks (`<task-171>` with `<output>RELOAD_B_OK</output>` + `<after>pueue:170</after>`, `<task-170>` with `<output>RELOAD_A_OK</output>`) — no early wake from 170/171, no duplicate after reload, tail intact. Post-reload suite 48/48; pending shows 170/171 retained with stamped outputs + `deliveredAt`, 172 blob cleaned after delivery.
   - HOUSEKEEPING 2026-09-24: `pueue clean --successful-only` on the session group removed finished probes 167–173 (group empty); a `checkVanish([], SID)` pass removed the delivered ancestor blobs (167/168/170/171) as designed — delivered blobs are removed, never noted. Pending holds only other-session 154/163. Suite still 48/48.
   - Backstop for the old `after:`-only path: when B arrives with `after:A` and A is still undelivered (in `settledNotifyQueue`, un-notified), retroactively suppress A's send (drop from queue, mark silent). Covers "A dispatched follow-up 1s ago, B declared now". If A already delivered, B's result text says so + includes A's output inline — honest instead of silent.

## Deferred: stall management (hold reminders + running-quiet) — REMOVED 2026-09-24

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
- Re-entry criteria: reminder clock guaranteed by the blob (not the blob's
  absence), single-flight send, dedupe verified by log before re-enabling.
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

## Explicitly not next

DAG engine, daemon-side output piping, dynamic mid-run enqueue,
array-command chains, timeout params, `onFailure`/`onManualStop` params.
C5 AgentCatalog + C6 SubagentReport: PARKED until delivery lands (r3 Step 4).
Worktree management: separate `worktree.ts` track, out of scope here.
Generic `BackgroundManager` abstraction over pueue — REJECTED 2026-09-24: keep `pueue-*` naming. C3 already isolates swap surface to 4 files (`pueue-process`/`session-groups`/`task-state`/`task-ops` + `delivery` `waitFor` injection). No second backend = wrong abstraction; extract `TaskBackend` only when 2nd impl exists. See r3 C3.

## Next (proposed 2026-09-24): minimal agent catalog — `.pi` only, lean slice

Scope: keep `bg-tasks/subagent.ts` minimal. No `.claude`/`.codex`/`.opencode` compat.
Learned from `codeaashu/claude-code` `src/tools/AgentTool/loadAgentsDir.ts` +
`prompt.ts` + `src/utils/markdownConfigLoader.ts` but trimmed to `.pi`.

### Retain (high value, ≤20 LoC each)

1. **3 sources only** — `builtin` + `user(~/.pi/agent/agents/*.md)` + `project(.pi/agents/*.md)` via existing `loadAgentsFromDir()` + `parseFrontmatter(name+description)`. Covers 90%.
2. **Walk > nearest** — replace `findNearestProjectAgentsDir()` with `getProjectDirsUpToHome(cwd→gitRoot)` (~15-line `while(dirname)` loop). Monorepo fix, trivial.
3. **`--list-agents [query]` = `--list-models` clone** — flat table `name | source | description | filePath` from `discoverAgents()+formatAgentList()`. LLM discovery.
4. **Ephemeral `agent="path/to.md"`** — if `agent` contains `/`+`.md` and `fs.existsSync`, `parseAgentFromMarkdown()->{source:"file"}` without install. Covers `skills/ce-plan/references/agents/*.md` with zero auto-scan.
5. **Simple last-wins map** — `new Map(); builtins→user→projects` = active. No `overriddenBy` annotation.
6. **Verbal resolve via prompt injection** — `subagent` `prompt()` appends `Available: - name: whenToUse (Tools: ...)` like Claude's `formatAgentLine()`. Lets LLM `use planner` verbally.

### Discard (Claude complexity, not minimal)

- `plugin/policy/flag/local/managed` sources, `isSettingSourceEnabled()`, `loadPluginAgents()`.
- `inode dev:ino` dedup, `realpath` cycle, worktree fallback, `memoize(subdir:cwd)` — `statSync` loop suffices (<50 files).
- `AGENT_SOURCE_GROUPS` grouped UI, `resolveAgentOverrides()->overriddenBy`, `AgentsMenu.tsx` TUI.
- `agent_listing_delta` attachment cache optimization `shouldInjectAgentListInMessages()`.
- Rich frontmatter `mcpServers/hooks/memory/isolation/background/skills/maxTurns/color/effort` — keep `tools/model` only.
- `ripgrep --follow` vs `findMarkdownFilesNative`, `loadMarkdownFiles()` abstraction.
- Auto-scan `skills/*/references/agents/` as source — `file` path already covers it.
- Full fuzzy `resolveSubagentModel()` copy — keep exact `name===query` + `includes()` suggest, not ambiguity engine.

### Outcome

~60 LoC delta: walk loop + `list-agents` handler + `if(isFile) loadAsFile` branch + `prompt()` list. Saves ~400 LoC of Claude parity. Templates stay in `skills/*/references/agents/*.md` as portable `name/description` + body; no native discovery needed.

## Deferred: scheduling (delay/stashed/enqueue) + cron — ce-ideate candidate (recorded 2026-09-24)

- Pueue 4.0.4 native, verified via `pueue add --help` / `pueue enqueue --help` (web research failed on TLS clock skew, local CLI is ground truth): `add -s/--stashed` + `enqueue [ids]`, one-shot `add -d/--delay <expr>` / `enqueue -d`, `--after` (already used), groups/parallel/pause. No repeat/cron.
- Thin passthrough only (daemon-owned, reload-safe, already visible via `isActiveTask` stashed/queued) — unlike the rejected client-side create/append/start queue. If built: `delay` + `stashed` params on both dispatch paths + an `enqueue` action; orphan policy for delayed tasks (they outlive the turn by design) decided at review, not ad-hoc.
- Cron without patching pueue: only the self-rearming hack (a task re-adds itself with `--delay`, or the extension re-dispatches on completion). Fragile: dies on kill/fail/clean/reset, drifts, sprawls labels; extension-side re-arm needs the host alive plus persisted schedule (expr, next fire, catch-up policy) — recurrence is inherently stateful, so it cannot stay stateless by offloading to the queue; pueue stores one-shot delays, not recurrence. True cron belongs in system cron/systemd or a pueue fork, not this extension.
- Verdict: one-shot delay/stash may stay thin and daemon-owned; do not offer cron. Next step when wanted: `ce-ideate` on bg-tasks scheduling (delay/stash/enqueue UX, orphan list/cleanup, waiter/footer for delayed tasks, cron explicitly out or via system scheduler).

## Deferred: duplicate-running-command follow-up (recorded 2026-09-24)

- Idea: when a `bg_task start` is submitted with exact same-text content as an already-running background command (both running), notify the terminal coding agent as follow-up (mid-session, not deferred to `agent_settled`); if one side has completed and the other is running, do NOT trigger.
- Why good: exact-text duplicates in `running` state are almost always an LLM mistake (re-dispatch after losing track, retry without kill) — the second run doubles cost/compute and the two writers can clobber each other's outputs. A prompt follow-up names both ids so the agent can kill one. Completed-vs-running is excluded because re-running a finished command is legitimate (retry, re-verify). Matching reuses `normalizeExecutionCommand` (line-ending/whitespace only, no shell parsing) so `sleep 60` vs `sleep  60` still collide but `make build` vs `make build --release` never do.
- Why not blocking: today's `tool_call` hook already hard-blocks bg_task-vs-bg_task duplicates (`findBackground` → `block:true`) and foreground-vs-background conflicts — so a same-text second submit never reaches the daemon; this proposal only upgrades that silent block into a visible follow-up with both ids. Cheaper alternative: keep the block and improve its reason text. Decide at review.
- If built: hook into the existing `tool_call` bg_task branch (both-running check via `executionPolicy.findBackground` + `isActiveTask` on the daemon snapshot, not the policy map alone — the map is only as fresh as the last `syncBackgroundPolicy`); send via the immediate notify path (notify-only, never `agent_settled`-queued, so it lands mid-session); exclude `silent` tasks and cross-session ids; terminal/cleaned ids must not trigger (check daemon state, not just the map — `forgetBackground` is never called today, so stale entries would false-positive).

## Deferred: worktree management (separate `worktree.ts`, not in `subagent.ts`)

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

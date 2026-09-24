---
title: Chain-first declaration (hold-removal successor) - Plan
type: feat
date: 2026-09-24
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

## Goal Capsule

- **Objective:** Chained background tasks deliver exactly one wake — the tail's — with full ancestry context, and no chain link can notify early by construction rather than by the caller remembering the right wake mode.
- **Means:** Forward-declared chains via a logical `chainid` in the task label, with dispatch enforcing tail-only wake (KTD1).
- **Authority:** r3 architecture review hold-removal section (`.lavish/architecture-review-20260923-1537.html` `#hold-removal`) > this plan > `plan.md` Next section 4 (source of the chain-first design, updated by this plan on landing).
- **Stop conditions:** Suite green, live hold-hold-follow-up equivalent verified with outputs, single `/reload` mid-chain verified, `plan.md` updated, deprecated hold shims removed or re-marked.
- **Execution profile:** `ce-work` in session. No goal-mode needed.
- **Finishes and ships:** The implementing agent finishes all units and ships per repo conventions.

## Product Contract

### Summary

Forward chain declaration replaces the backward `after:` edge as the way multi-step background work is declared. A chain is named up front, every link carries the name, only the tail may wake the agent, and the tail notification keeps the proven flat-graph ancestry payload. The `hold` wake mode and its park/claim machinery are deleted.

### Problem Frame

The `after:` edge is declared backwards: link B names A after A already chose its wake mode. A fast A (finishing in seconds) delivers its own turn and removes its blob before B is even dispatched, so nothing retroactive can silence it or inherit its output. `hold` was the workaround — park A until B claims it — but every hard bug since has been hold-only machinery: the pueue:119 reminder spam (removed, stall layer excised), the park/notify ambiguity, the held-output gap fixed twice (deliverTerminal stamp, then the post-C3 claim-at-dispatch race fixed by ancestor-blob retention plus `deliveredAt`), and the reload duplicate-note regression that retention itself introduced. `silent` has none of this machinery. Forward declaration removes the race by construction: a link that was never allowed a wake mode can never notify early.

### Requirements

Chain declaration and identity:

- R1. A chain is declared before or with its first link and yields a stable chain identifier the caller passes to every link.
- R2. Every link in a chain carries the chain identifier in its task label alongside the existing `chain:` edge list, which continues to drive pueue `--after` gating and graph edges.
- R3. Chain identifiers are unguessable enough that two concurrently declared chains never collide, and stale identifiers from cleaned tasks never resurrect.

Wake and delivery:

- R4. Only the tail link of a chain may wake the agent (follow-up or notify); every non-tail link is wake-suppressed regardless of the requested wake mode, and the dispatch result states the suppression.
- R5. The tail notification carries the same flat-graph ancestry payload as today (one block per task in topo order, `<after>` edges, per-link output bound, truncation marker, silent/failed exclusion).
- R6. Chain links participate in reload-orphan adoption and vanish-loud exactly like unchained tasks; a mid-chain reload delivers nothing early and loses nothing.

Removal and compatibility:

- R7. The `hold` wake mode, hold park path, hold claims, held footer count, and Hold overlay rows are deleted, not deprecated.
- R8. In-flight `after:`-only chains and retained ancestor blobs from before the change degrade honestly: no silent stranding, no duplicate notes across reload.

### Key Decisions

- **Forward declaration over backward edges:** chains are named up front (`chain:new` yields an id) rather than inferred from `after:` at tail time. Governs R1, R2, R4.
- **Tail-only wake enforced at dispatch, not by convention:** the dispatcher suppresses non-tail wake modes instead of trusting the caller to pass `hold`/`silent`. Governs R4.
- **Graph walk reused unchanged:** Delivery effects plus the ChainGraph walk keep their shape; only the link-selection predicate changes (chain identifier plus `chain:` edges instead of `chain:` BFS from one tail dep). Governs R5.
- **Deletion, not deprecation, for hold:** the hold machinery leaves in one change with migration for in-flight chains, rather than a compat period with two paths. Governs R7, R8.

### Scope Boundaries

- Successor-receives-context (how a worker consumes ancestry beyond the tail-push payload) stays deferred as today; this plan does not change the tail-push-only rule.
- AgentCatalog and SubagentReport stay parked; the worktree track stays separate.
- Out of scope: DAG engine, daemon-side output piping, dynamic mid-run enqueue, array-command chains, timeout params, `onFailure`/`onManualStop` params, cron.

### Success Criteria

- A three-link chain declared forward delivers exactly one wake with all three outputs present, including across one mid-chain reload.
- No test or live probe can produce an early wake from a non-tail link.
- The suite passes with zero `hold` references outside historical notes.

## Planning Contract

### Key Technical Decisions

- KTD1. Forward declaration is a client-side identifier carried in the label (`chainid:<uid>`), not a pueue group and not daemon state. Groups are parallelism pools; a group per chain would fragment scheduling and still carry no silent-except-tail semantics. The identifier rides the existing TaskLabel codec next to `chain:` (session-settled: user-directed — chosen over pueue-group-per-chain: groups cannot express wake suppression).
- KTD2. Dispatch enforces tail-only wake by forcing non-tail links silent and stating it in the result text. Rejection (erroring instead of forcing) reintroduces the forget-to-mark failure the design exists to remove (session-settled: user-directed — chosen over reject-and-ask: race-proof beats loud).
- KTD3. Chain creation is an explicit step (`chain:new` returns the identifier) rather than first-link-implicit. Explicit is harder to forget and gives the identifier a single mint; implicit saves one call but hides whether a chain exists (session-settled: user-directed — chosen over implicit: explicitness is the point of forward declaration).
- KTD4. The graph walk collects by chain identifier plus `chain:` edges with the same rendering (topo order, fan-in dedup, caps, stamped-blob outputs, silent/failed exclusion). Delivery owns capture and stamping as today; the graph keeps reading stamped blobs only.
- KTD5. The old `after:`-only path without a chain identifier keeps working with today's semantics (per-link wake modes, claimed-hold behavior removed with hold) and its result text says when a predecessor already delivered, including that output inline. Retro-suppression of an undelivered predecessor stays a backstop, not the primary path.
- KTD6. Removal deletes the hold park path, `isHeld` predicate, hold claims, footer held count, Hold overlay rows, and `hold` from the wake-mode grammar in one change; in-flight hold chains and retained ancestor blobs (including `deliveredAt`-marked ones) are treated as silent links with kept output so tails started before the change still render.

### High-Level Technical Design

Declaration precedes execution, enforcement happens at dispatch, and delivery reuses the existing path:

```mermaid
flowchart TB
  C["chain:new --> chainid:uid"] --> A["link A: chainid:uid, non-tail --> forced silent"]
  A --> B["link B: chainid:uid, chain:A, non-tail --> forced silent"]
  B --> T["tail: chainid:uid, chain:B, tail flag --> follow-up"]
  T --> G["tail notify: buildGraph by chainid + chain edges, stamped blobs"]
```

Non-tail links can never enter the follow-up queue or the immediate path with a wake; they stamp output and keep blobs for the tail walk exactly like today's retained ancestors. The tail is the only link that classifies to follow-up. Reload reconcile treats non-tail links as adopted-silent (fresh waiters while active, stamped blobs while terminal, never a send).

### Assumptions

- Pueue `--after` gating stays the execution gate; chain-first changes declaration and wake, not scheduling.
- Label byte budget fits `chainid:<uid>` alongside existing segments; the codec caps still apply.
- One chain identifier per task is enough; a task in two chains is rejected at dispatch.
- The tail flag is a label marker plus `onCompletion: follow-up`; a chain whose tail never dispatches delivers nothing (same as an unclaimed hold today, minus the footer count).

### Sequencing

Codec first (identifier grammar, parse/encode, wake-mode grammar without `hold`), then dispatch enforcement on both paths, then Delivery classification plus graph collection, then UI removal (footer, overlay, list/status text), then migration plus doc updates. Tests ride each unit; live verification after the Delivery unit.

## Implementation Units

### U1. Chain identifier in the label codec

- **Goal:** The label carries a forward chain identifier with round-trip guarantees.
- **Requirements:** R1, R2, R3.
- **Dependencies:** None.
- **Files:** `task-label.ts`, `task-label.test.ts`.
- **Approach:** Extend the typed record with the identifier field, encode/decode it beside `chain:`, reserve the creation verb the dispatch layer will mint. Keep malformed-identifier degradation identical to today's malformed-label rule.
- **Patterns to follow:** Existing codec ownership (one writer, one reader, sanitize plus caps); compat notes for grammar quirks.
- **Test scenarios:**
  - Round-trip: identifier survives encode/decode alongside session, wake, note, and `chain:` edges.
  - Malformed: corrupt identifier degrades to follow-up-equivalent decoding without throwing.
  - Collision: two minted identifiers differ; a stale identifier from a cleaned task parses but matches no live chain.
  - Caps: overlong identifier fields truncate per codec rules.
- **Verification:** Codec tests green; decode of old labels without the field unchanged.

### U2. Chain creation and dispatch enforcement on both tools

- **Goal:** Callers declare a chain once and cannot accidentally give a non-tail link a wake mode.
- **Requirements:** R1, R4.
- **Dependencies:** U1.
- **Files:** `index.ts`, `subagent.ts`, plus their dispatch tests where they exist.
- **Approach:** Add the creation step returning the identifier; both dispatch paths accept the identifier plus a tail marker, force non-tail links silent regardless of requested wake mode, and state the suppression in the result text. Reject a task naming two chains.
- **Execution note:** Prefer live-probe verification over unit coverage for the enforcement wording; the wording is the contract callers read.
- **Patterns to follow:** Current dispatch shape (label build, pueue add, claim, persist, waiter, catch-up) with enforcement inserted before persist.
- **Test scenarios:**
  - Non-tail with requested follow-up dispatches as silent and the result text states the suppression.
  - Tail with follow-up keeps its wake mode and tail marker.
  - Two-chain task rejected with an actionable error.
  - Creation returns distinct identifiers on consecutive calls.
- **Verification:** Enforcement probes pass on both tools; suppressed links never appear in flushable or immediate effects.

### U3. Delivery classification for chain links

- **Goal:** Non-tail links never notify; tails classify to follow-up; reload and vanish behave.
- **Requirements:** R4, R6.
- **Dependencies:** U1, U2.
- **Files:** `delivery.ts`, `delivery.test.ts`.
- **Approach:** Classify by chain identifier plus tail marker: non-tail terminal links stamp output, keep ancestor blobs while referenced, and confirm silent with persistent delivery truth; tails take the follow-up path. Reconcile adopts mid-chain links without early delivery; vanish handling unchanged.
- **Patterns to follow:** Existing Delivery interface (classify returns effects, host performs; persistent `deliveredAt` truth for retained blobs).
- **Test scenarios:**
  - Non-tail success stamps output and never appears in follow-up or immediate effects.
  - Tail success appears exactly once in follow-up effects.
  - Reload with retained non-tail blobs delivers nothing for them and still adopts the active link.
  - Vanished non-tail blob surfaces once via the existing vanish note path.
- **Verification:** Delivery tests green including reload no-re-deliver coverage for chain links.

### U4. Graph collection by chain identifier

- **Goal:** Tail notifications render full ancestry for forward-declared chains.
- **Requirements:** R2, R5.
- **Dependencies:** U1, U3.
- **Files:** `chain-graph.ts`, `chain-graph.test.ts`, plus the notifier wiring in `index.ts`.
- **Approach:** Collect links by chain identifier plus `chain:` edges with unchanged rendering (topo order, fan-in dedup, per-link output bound, truncation marker, silent/failed exclusion, stamped-blob outputs only). Keep the injected-reader shape.
- **Patterns to follow:** Current graph module boundaries (Delivery stamps, graph reads stamped blobs, never the daemon).
- **Test scenarios:**
  - Linear three-link chain renders three blocks with outputs, edges, and instructions in topo order.
  - Fan-in renders each shared ancestor once with edge lists.
  - Over-cap ancestry truncates with the marker.
  - Silent/failed links excluded but their live ancestors still render.
- **Verification:** Graph tests green; live tail shows three blocks with outputs.

### U5. Delete the hold machinery and its UI

- **Goal:** No hold path, predicate, count, or row remains in code or UI.
- **Requirements:** R7.
- **Dependencies:** U2, U3, U4.
- **Files:** `delivery.ts`, `index.ts`, `subagent.ts`, `background-task-inspector.ts`, `task-label.ts`, all test files, tool schemas and help text.
- **Approach:** Delete the park path, hold claims, `isHeld` predicate and its injections, footer held count, Hold overlay rows and completion text, and `hold` from the wake-mode grammar; update list/status presentation and docs. Keep `silent` semantics byte-identical.
- **Patterns to follow:** The C3 split discipline (one owner per seam; no re-export shims left behind).
- **Test scenarios:**
  - Suite passes with zero `hold` references outside historical notes and this plan's own history.
  - Footer and overlay render chains with no held count or Hold row.
  - Dispatch with the old `hold` wake mode rejected with an actionable error naming the replacement.
- **Verification:** Text search for hold machinery empty; UI probes show no Hold state.

### U6. Migration for in-flight and historical chains

- **Goal:** Work started before the change finishes honestly.
- **Requirements:** R8.
- **Dependencies:** U3, U4, U5.
- **Files:** `delivery.ts`, `index.ts`, plan docs.
- **Approach:** Treat pre-change hold links as silent links with kept output; retained ancestor blobs (including `deliveredAt`-marked ones) stay readable for tails started before the change; `after:`-only chains without an identifier keep today's per-link semantics minus hold, with honest result text when a predecessor already delivered.
- **Test scenarios:**
  - Old hold label dispatches equivalent silent behavior with no park.
  - Retained ancestor blob from before the change still renders in a tail started before the change.
  - `after:`-only successor arriving after predecessor delivery includes that output inline and states it.
- **Verification:** Migration probes pass; no stranded or duplicate notes across a reload spanning the change.

### U7. Docs, help text, and plan updates

- **Goal:** Prose, schemas, and the source-of-truth plan match the new behavior.
- **Requirements:** R1, R4, R7.
- **Dependencies:** U2, U5, U6.
- **Files:** Tool descriptions and schemas, `plan.md`, review-report notes as needed.
- **Approach:** Rewrite wake-mode and chaining guidance around forward declaration and tail-only wake; record the hold removal and migration in `plan.md`; note the r3 hold-removal section as executed.
- **Test scenarios:**
  - Test expectation: none — prose change; verify by reading the rendered help and plan diff.
- **Verification:** Help text names forward declaration first; `plan.md` Next section 4 marked shipped with evidence.

## Verification Contract

| Command | Applies to | Done signal |
|---|---|---|
| `bun test` | U1–U6 | Suite green, zero hold machinery references outside history |
| Live three-link forward chain | U2–U4 | Exactly one wake (the tail) with three output-bearing blocks |
| Live mid-chain `/reload` probe | U3, U6 | No early wake, no duplicate, tail intact after reload |
| Text search for hold seam | U5 | Park, claims, predicate, footer count, overlay rows all absent |

## Definition of Done

- Global: forward-declared chains are the only way to chain; non-tail links cannot wake by construction; the tail payload shape is unchanged; docs and `plan.md` agree with behavior; abandoned-attempt code removed.
- U1: Identifier round-trips with caps and degradation covered.
- U2: Both tools enforce tail-only wake with stated suppression.
- U3: Delivery never notifies non-tail links, including across reload.
- U4: Tails render full ancestry with outputs under caps.
- U5: Hold machinery and UI fully deleted.
- U6: Pre-change chains finish honestly with no stranding or duplication.
- U7: Help, schemas, and plan read as forward-first with removal recorded.

## Appendix

- Origin: r3 hold-removal section (`.lavish/architecture-review-20260923-1537.html` `#hold-removal`), source `plan.md` Next section 4.
- Baseline: suite 38/38, tail-output fix live-verified (170→172), reload-dedup via persistent delivery marker, orphan probe 173 delivered.
- Packs: unresolved for this run (not inside a git repository; no CE config to read) — research grounded in bounded inline reads of the named modules plus the r3 report and `plan.md`.
- External research: skipped — strong local patterns (codec, Delivery effects, graph walk, dispatch paths on both tools) with no unsettled external option set.
- Open design input carried as call-out resolutions pending build: explicit creation, force-silent enforcement, after-only backstop, successor-context deferred — recorded in KTD1–KTD6 and R-series above.

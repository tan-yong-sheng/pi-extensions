---
title: Worktree-native background management — impact-vs-cost ledger - Plan
type: feat
date: 2026-09-28
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

## Goal Capsule

- **Objective:** Every background execution unit (bash command, subagent, chain link) can run inside an isolated git worktree, so parallel work never shares a working directory; named worktrees are visible and manageable, ephemeral ones self-clean, and no task can silently lose work or race another.
- **Means:** A `worktree:<selector>` placement param resolved into the existing `workingDirectory` dispatch seam, backed by an owner-class registry with terminal rescue, a named-holder concurrency block, and active-owner-exempt GC (KTD1).
- **Authority:** plan.md worktree research + grill rulings (Rounds 1–2, all settled) take precedence on scope; two independent muse-spark-1.3 reviews (plan-reviewer ADOPT-WITH-CHANGES, lifecycle red-team) take precedence on risk treatment. On conflict, reviews beat strategy notes, strategy notes beat this plan's estimates; this plan never re-litigates a settled ruling.
- **Stop conditions:** Stop if a live probe contradicts a cited spike claim in a way that changes a unit's shape (re-scope the unit, do not silently proceed); stop if the nono allowlist pre-gate fails for the chosen worktree root (Phase 2 cannot ship in the sandbox — record, do not route around).
- **Execution profile:** Standard depth, single implementer. Units land as atomic commits in dependency order; worktrunk/Orca adapters and team-mode semantics stay out.

## Product Contract

### Summary

Price each scoped worktree sub-feature in benefit against minimal-code cost so every slice gets an explicit approve / reject / defer verdict before implementation starts.

### Problem Frame

Worktree strategy research (claude-code mechanics, five live git spikes, two adversarial reviews, seven settled grill questions) produced a scoped Phase 1 + Phase 2 shape, but no per-slice cost discipline. Without a ledger, Phase 2's lifecycle manager risks growing past its justification — the registry, rescue paths, GC, holder block, and overlay surface each pull code in, and "minimal code whenever feasible" needs numbers to be enforceable. This plan is that ledger: one verdict per slice, priced in LoC bands with test code counted separately, grounded in repo evidence.

### Requirements

**Slice verdicts (each carries benefit, cost, verdict)**

- R1. Validated path selector: `worktree:<absolute-path>` parsing + validation (exists, is-dir, canonical-root anchor, symlink/`..`-escape rejection, non-git fail-loud) feeding the `workingDirectory` seam, zero lifecycle. Stands alone as Phase 1.
- R2. Named-tree lifecycle: create-or-resume (`-b`, prune-stale-metadata first, slug allowlist), persistent branch, explicit remove; never auto-swept.
- R3. Ephemeral-tree lifecycle: `-b pi-agent-<id>` per task, terminal rescue (clean → remove + branch delete; dirty/commits → keep + merge note), creation-failure fail-loud.
- R4. Owner-class registry: file-backed owner records (`task:` / `human:`, `team:` reserved as no-op), canonicalized path join to pueue task records, `/reload` adoption, `/new` sweep, id-recycling guard.
- R5. Per-effect-kind rescue: defined behavior at followUp / immediate / silent / vanish terminals plus an explicit session-death path; deliberate sync-vs-async choice on the flush path.
- R6. Holder concurrency block: refuse a second concurrent dispatch against one named tree inside the group lock; running-only scope; sequential `after:` reuse unaffected. Includes restoring real live task listing on the subagent path.
- R7. Overlay `ps`: registry-read worktree list row in the existing inspector (name, path, branch, owner, age, lock) shipping with the named slice.
- R8. GC sweep: 30-day ephemeral-pattern-only sweep honoring active-owner exemption in all states, lock-flag respect, single-`-f` cap, dirty/unpushed fail-closed skip, prune-then-sweep ordering, one-path-at-a-time removal.
- R9. Sandbox pre-gate: nono write-allowlist probe of the chosen worktree root before Phase 2 ships; failure recorded as a ship-blocker, never routed around.
- R10. Selector grammar completion: `worktree:ephemeral`, `worktree:<name>`, reserved `worktree:team:<name>` no-op (~5 LoC); mutual exclusion with any future cwd-style knob, mirroring CC's isolation/cwd exclusivity.

**Ledger discipline (how verdicts are priced and rolled up)**

- R11. Every slice verdict states benefit, cost as prod-LoC band plus test-LoC band (bands: XS ≤30, S 31–80, M 81–200, L 201–400 prod LoC; tests counted separately in the same band scale), the dominant complexity driver in one clause, and approve / reject / defer.
- R12. Verdicts roll up per phase: a phase ships only on all-approve of its slices; any reject removes the slice from scope; any defer names the condition that re-admits it.

### Scope Boundaries

- Phase 1 = R1 only. Phase 2 in grill order: 2a named getOrCreate (R2, R10-named) → 2b registry (R4) → ephemeral + rescue (R3, R5) → 2c holder block (R6), GC (R8), sandbox gate (R9); overlay `ps` (R7) lands with 2b once the registry it reads exists (review fix: store precedes consumers).
- Deferred to follow-up work: worktrunk/Orca adapters (reference only, per settled decision); team-mode dismiss lifecycle (namespace reserved, semantics TBD); symlinked shared dirs (`node_modules`) and `.worktreeinclude` copies; sparse-checkout; bare/submodule/sparse repos (fail loud, out of scope).
- Outside this plan's identity: pueue restart semantics changes; chain scheduling changes; any new background execution primitive beyond placement.

### Key Decisions

- **Per-task ownership, no chain-level worktree** (session-settled: user-approved — proposed with the four-reason tradeoff; chosen over chain-scoped trees). Governs R2, R3, R6.
- **Worktrunk reference-only, never a runtime dependency** (session-settled: user-directed — deferred as a dependency in favor of raw git; chosen over adopting the CLI). Governs R8, R9.
- **Minimal-code bias with priced verdicts** (session-settled: user-directed — stated as the governing constraint; chosen over fuller implementations). Governs R11, R12.
- **Uniform application to bash, subagents, chain links** (session-settled: user-directed — the worktree-native requirement; chosen over subagent-only). Governs R1, R10.
- **Grill Round 1 rulings** (session-settled: user-directed — Q1 Phase 1 first; Q2 named-first; Q3 reserve `team:` as no-op; Q4 hard block on concurrent holders; each chosen over its alternative). Governs R1, R2, R4, R6.
- **Grill Round 2 rulings** (session-settled: user-directed — Q5 overlay `ps` day-one; Q6 create-at-dispatch with active-owner GC exemption (`--delay` cap rejected); Q7 running-only block scope; each chosen over its alternative). Governs R7, R3, R8, R6.

### Sources

- plan.md Deferred worktree section: CC mechanics (codeaashu/claude-code mirror `src/utils/worktree.ts`), five live git spikes (scratch repos; double-`--force` lock bypass verified in spike 2), red-team + plan-reviewer findings (both muse-spark-1.3, load-bearing claims source-checked), grill Rounds 1–2 rulings.
- Repo evidence: `task-dispatch.ts:65,131` (`workingDirectory` seam), `subagent.ts:995` (cwd into background dispatch) and `:797` (live-listing stub — R6 restores it), `delivery.ts:filePendingStore/fileSettledOutbox` (file-backed store pattern for R4), `:654/788/850` (sessionId filters — R5's session-death path), `:1062/1081/1096` (effect kinds — R5), `session-groups.ts` + `task-ops.ts:scopedTasks` (holder-set scoping — R6), `task-label.ts:242` (`parseDelay` passthrough — Q6 cap rejection), background-task-inspector row pattern (R7). Historical feature costs from `git log --shortstat` (chain-first + hold-removal ~726 added lines across 12 files; C1–C3 deepening ~1856; typical single-concern changes 30–80 added lines).
- Report: `.lavish/worktree-strategy-20260927.html` (strategy, lifecycle diagram, risk register, both grill rounds as vote records).

## Planning Contract

### Key Technical Decisions

- KTD1. One selector, one seam, one registry (session-settled: user-directed — chosen over per-type placement code: a single `worktree:<selector>` param resolves to a directory feeding the existing `workingDirectory` seam for bash, subagent, and chain links alike; lifecycle lives in one new `worktree.ts` owner-class registry). This is the cost-control decision the whole ledger prices against: any slice proposing a second seam or a per-type code path fails R11 by construction.
- KTD2. Create with `-b`, never `-B`, at add time (plan-reviewer objection, spike-backed: `-B` resets branches that may hold rescued commits under id recycling; `-b` fails closed if the branch exists; `-B` reserved for explicit operator-confirmed reset).
- KTD3. Force capped at a single `-f`, lock re-read before every removal (spike 2: double `--force` removes a locked tree; GC/removal helpers must never retry with added force; add a locked-plus-`-f`-refused test).
- KTD4. Active-owner exemption in all pueue states (red-team finding: `Stashed`/`Paused`/`Queued` all count as active; a far-future `--delay` task owns a clean not-yet-started tree at day 30 that dirty/unpushed checks cannot save).
- KTD5. Block, don't warn, on concurrent named holders; running-only scope (grill Q4+Q7: warnings fatigue into ignorance; queued reservations must not trip the block or chains false-block their own links).
- KTD6. Registry is file-backed with canonicalized owner-join (red-team finding: groups never die so group lifecycle is a non-signal; join is `task.path == registry dir`; guard against pueue id recycling the way delivery already does).

### Assumptions

- pueue daemon behavior (parallel slots, delay expressions, `--after` gating) is as observed in-repo; no daemon upgrade mid-implementation.
- Git version supports `worktree list --porcelain` lock reporting and `-b`/`-f` semantics as probed (spikes ran against the repo's git).
- The nono allowlist probe (R9) passes for at least one viable worktree root; failure stops Phase 2 per the stop condition rather than forcing a redesign here.

### Sequencing

Phase 1 (R1) first and shippable alone. Phase 2 in grill order: 2a named getOrCreate (R2, R10-named) → 2b registry (R4) + overlay `ps` (R7, reads the store 2b builds) → ephemeral + rescue (R3, R5), which builds on the store → 2c holder block (R6), GC (R8), sandbox gate (R9). R9's verdict approves *running* the probe; the probe's *outcome* gates the Phase 2 ship decision.

## Implementation Units

### U1. Validated path selector (Phase 1)

- **Goal:** `worktree:<absolute-path>` resolves to a validated directory feeding `workingDirectory`, shippable with zero lifecycle.
- **Requirements:** R1, R12.
- **Dependencies:** None.
- **Files:** `task-dispatch.ts`, `task-dispatch.test.ts`.
- **Approach:** Parse + validate beside the existing dispatch planning (canonical-root anchor, exists/is-dir, symlink/`..`-escape rejection, non-git fail-loud), then pass through the untouched seam. Reuses the `parseX`/`*Args` pair pattern from `task-label.ts`.
- **Patterns to follow:** `parseDelay`/`delayArgs` shape in `task-label.ts`; dispatch-plan tests in `task-dispatch.test.ts`.
- **Test scenarios:**
  - Valid absolute in-repo dir resolves into `--working-directory` on the queued command.
  - Nonexistent path fails loudly at dispatch, task never queued.
  - Symlink-escape and `..`-escape rejected with a named error.
  - Non-git directory rejected with a named error.
  - Omitted selector dispatches exactly as today (no behavior change).
- **Verification:** Unit suite passes; a live probe dispatches an `echo` task into a scratch dir and `status` shows the working directory.

### U2. Named-tree create-or-resume

- **Goal:** `worktree:<name>` creates or resumes a persistent tree with its own branch; never auto-swept.
- **Requirements:** R2, R10 (named arm), R12.
- **Dependencies:** U1 (selector parsing + validation reused).
- **Files:** `worktree.ts` (new), `worktree.test.ts` (new), `task-dispatch.ts`.
- **Approach:** New module owning slug allowlist, prune-stale-metadata-then-getOrCreate, `-b worktree-<slug>` add, canonical-root anchoring, explicit remove only. KTD2 governs branch creation.
- **Patterns to follow:** File-backed store pattern from `delivery.ts:filePendingStore`; injected-git-runner shape so tests stub the binary.
- **Test scenarios:**
  - Fresh name creates tree on `worktree-<slug>` at the canonical root.
  - Existing name resumes without re-fetch or re-add.
  - Directory-gone-but-metadata-present triggers prune-then-create, not a stale resume.
  - Invalid slug (empty segment, `..`, overlong) rejected before any side effect.
  - `-b` collision on an existing live branch fails closed instead of resetting.
- **Verification:** Unit suite passes; live probe on a scratch repo shows create → resume → explicit remove, branch deleted only on explicit remove.

### U3. Overlay `ps` list (ships with U2)

- **Goal:** The inspector answers what trees exist (name, path, branch, owner, age, lock) from day one of named trees.
- **Requirements:** R7, R12.
- **Dependencies:** U5 (registry read source — review fix: store precedes consumers; ships in 2b, not 2a).
- **Files:** `worktree.ts`, `background-task-inspector.ts`, `background-task-inspector.test.ts`.
- **Approach:** Registry-read row in the existing inspector following the current row-render pattern; read-only, no lifecycle calls from the overlay. Day-one visibility holds at the 2b boundary: no named tree ships without its `ps` row in the same slice.
- **Patterns to follow:** Existing row rendering in `background-task-inspector.ts`.
- **Test scenarios:**
  - Empty registry renders the empty state, no crash.
  - One named tree renders name/path/branch/owner/age/lock fields.
  - Locked tree shows its lock flag distinctly.
- **Verification:** Overlay eyeball check on a scratch repo with one live named tree.

### U4. Ephemeral trees + terminal rescue

- **Goal:** `worktree:ephemeral` creates a per-task tree at dispatch and rescues it at terminal state (clean → remove + branch delete; dirty/commits → keep + merge note; creation failure → fail loud, never run unisolated).
- **Requirements:** R3, R5, R10 (ephemeral arm), R12. Rescue matrix covers followUp / immediate / silent / vanish / untrusted terminals plus the session-death path (review fix: untrusted = fail-closed keep + warn).
- **Dependencies:** U2 (create primitive), U5 (record store + BASE for the predicate and the session-death path).
- **Files:** `worktree.ts`, `worktree.test.ts`, `delivery.ts`, `delivery.test.ts`, `notification-format.ts` (note text only if needed).
- **Approach:** Creation via check → pre-claim placeholder registry row inside ONE `groupRun` callback, release the lock for the slow `git worktree add`, then reconcile-or-rollback (failed creation removes the placeholder + fails loud, never runs unisolated) — review fix: check-claim-add atomic, no TOCTOU window between separate lock holdings; rescue predicate = status-porcelain + rev-list-vs-creation-BASE combined (spike-verified); rescue defined per effect kind (followUp / immediate / silent / vanish) plus the session-death adoption path; deliberate sync-vs-async choice on the flush path recorded in code comments. Hook rejection fails loud by default; `--no-verify` retry only under an explicit per-call flag, never automatic.
- **Patterns to follow:** Delivery effect-kind handling in `delivery.ts`; pending/outbox blob lifecycle for session-death adoption.
- **Test scenarios:**
  - Clean tree removed + branch deleted at terminal; registry entry cleared.
  - Dirty tree kept; notification carries the merge note with path + branch.
  - Tree with new commits but clean status kept (rev-list arm fires).
  - Creation failure fails the dispatch loudly; no task queued, no partial tree adopted.
  - Silent-link terminal still runs rescue (no firing-point gap).
  - Blob-less/`untrusted` terminal keeps the tree + warns (never auto-remove without BASE) — review fix.
  - Hook rejection fails loud without retry; explicit per-call flag permits exactly one `--no-verify` retry.
- **Verification:** Unit suite passes; live probes on scratch repos for clean-remove, dirty-keep, and commit-keep paths.

### U5. File-backed owner registry + session lifecycle

- **Goal:** Owner records survive `/reload`, adopt on reconcile, sweep on `/new`, and resist pueue id recycling.
- **Requirements:** R4, R12.
- **Dependencies:** U2 (record shape).
- **Files:** `worktree.ts`, `worktree.test.ts`, `delivery.ts` (adoption hook), `index.ts` (shutdown hook).
- **Approach:** File store in the single tmp root beside pending/outbox blobs; canonicalized `task.path == registry dir` join; creation-BASE stored per record for the rescue predicate; double-rescue-after-reload guard; id-recycling guard mirroring delivery's daemon guard.
- **Patterns to follow:** `filePendingStore` / `fileSettledOutbox` in `delivery.ts`; tmp-root ownership via `bgTasksTmpDir()`.
- **Test scenarios:**
  - Registry round-trips through a simulated reload (write, re-read, ownership intact).
  - Stale record whose task id was recycled does not attach to the wrong task.
  - Record cleared exactly once on terminal rescue (no double-remove on re-delivery).
  - `/new` sweep removes only unowned records, never a live owner's tree.
- **Verification:** Unit suite passes; reload simulation on a scratch session preserves ownership.

### U6. Holder concurrency block

- **Goal:** A second concurrent dispatch against one named tree is refused at dispatch time inside the group lock; sequential `after:` reuse unaffected.
- **Requirements:** R6, R12.
- **Dependencies:** U5 (holder-set source + canonicalized join), U1 (dispatch lock region).
- **Files:** `task-dispatch.ts`, `task-dispatch.test.ts`, `subagent.ts` (restore real live listing), `task-ops.ts` (holder scoping if needed).
- **Approach:** Check-then-dispatch inside `groupRun` (same single-callback atomicity as U4's pre-claim — review fix); `after:`-gated successors whose deps include the current holder are exempt (dep-aware check — review fix: pure running-only false-blocks upfront chains dispatched while the predecessor runs); queued/delayed non-dependent holders do not block (grill Q7); refusal mirrors the duplicate-command tool-result error; restore real `listSessionTasks` on the subagent path (today stubbed empty at `subagent.ts:797`) via the host-shim/task-ops import path — no new `index.ts` edge, preserving the C3 cycle ban.
- **Patterns to follow:** Duplicate-command block path in `task-dispatch.ts`/`index.ts`.
- **Test scenarios:**
  - Second concurrent dispatch against the same named tree refused with a named error; first task unaffected.
  - Sequential reuse via `after:` chain dispatches cleanly after the holder finishes.
  - `after:`-gated successor dispatched upfront while its holder-predecessor still runs is exempt (no false-block) — review fix.
  - Queued (not running, non-dependent) holder does not block a new dispatch.
  - Subagent path computes the holder set (no longer empty).
  - Cross-path pair (bash + subagent) on one tree blocked while concurrent.
- **Verification:** Unit suite passes; live two-dispatch probe shows block-then-succeed-after-finish.

### U7. GC sweep + sandbox pre-gate — GATE PASSED 2026-09-28

`nono why --self` live results: repo root ALLOWED readwrite (granted_path, profile); `/tmp` ALLOWED readwrite (granted_path, profile); `[REDACTED-HOME]` bare DENIED (path_not_granted). Verdict: **PASS with a placement constraint** — worktrees MUST live under an allowlisted root (the repo itself, e.g. `<root>/.pi/worktrees/`, or `/tmp`), never bare `$HOME` or other ungranted paths. This confirms the canonical-root anchoring (U2) as a sandbox requirement, not just hygiene: anchoring to the main repo dir keeps every write inside the granted profile. Re-probe if the worktree root changes.

### U7. GC sweep + sandbox pre-gate

- **Goal:** Stale ephemeral trees are reclaimed without ever touching live, locked, dirty, or unpushed work; Phase 2 ships only past the sandbox probe.
- **Requirements:** R8, R9, R12.
- **Dependencies:** U5 (owner join for exemptions), U4 (rescue leaves the states GC reads).
- **Files:** `worktree.ts`, `worktree.test.ts`.
- **Approach:** 30-day ephemeral-pattern-only sweep ordered prune-then-sweep, triggered at session reconcile (no new `gc` command in scope); exemptions: active owner in ANY state, locked flag (re-read before each remove), dirty tracked changes, unpushed commits; force capped at one `-f`, never retried with more; one-path-at-a-time removal; locked-plus-`-f`-refused test. Sandbox probe runs `nono why`-style analysis on the chosen root and records failure as a ship-blocker. KTD3, KTD4 govern.
- **Patterns to follow:** Fail-closed cleanup rule already in plan ("cleanup fails → leave in place + warn").
- **Test scenarios:**
  - 30-day-old clean unowned ephemeral tree removed; branch deleted.
  - Owned-by-queued-task tree skipped regardless of age.
  - Locked tree skipped even with force available; single-`-f` refusal covered.
  - Dirty or unpushed tree skipped.
  - Crash-residue (dir gone, metadata present) pruned, not swept as live.
  - Stale `index.lock` left in place with a warning (never auto-deleted).
- **Verification:** Unit suite passes; dry-run sweep on a scratch repo fixture lists exactly the expected removals.

## High-Level Technical Design

Directional guidance, not implementation specification. Lifecycle flowchart (triggers: 3+ components with directed relations; full lifecycle below):

```mermaid
flowchart TB
  A[Dispatch: selector → validated dir] --> B{Kind?}
  B -->|path| C[pueue add --working-directory]
  B -->|named| D[prune-then-getOrCreate, -b branch]
  B -->|ephemeral| E[create at dispatch, record + BASE]
  D --> F[Registry: file-backed owner record]
  E --> F
  F --> G[Overlay ps reads registry]
  F --> H{Terminal}
  H -->|clean| I[remove, single -f, branch -D]
  H -->|dirty/commits| J[keep + merge note]
  H -->|session died| K[reconcile adopts via registry]
  F --> L[Holder block in group lock]
  F --> M[GC: exempt active/locked/dirty/unpushed]
```

Reading guide: placement (A–C) is U1; named (D) is U2 with G as U3; the record store F is U5 and precedes its consumers; terminal behavior (H–K) is U4; concurrency (L) is U6; reclamation (M) is U7.

## Verification Contract

| Command / gate | Applies to | Done signal |
|---|---|---|
| Typecheck + unit suites for touched modules (`task-dispatch`, `worktree`, `delivery`, inspector) | U1–U7 | Green; new tests named in each unit pass |
| Live scratch-repo probes (create → resume → rescue → remove; block-then-succeed; dry-run sweep) | U2, U4, U6, U7 | Each probe's expected terminal state observed, scratch cleaned (0 worktree metadata entries) |
| Overlay eyeball check with one live named tree | U3 | Row renders name/path/branch/owner/age/lock |
| Reload simulation preserving registry ownership | U5 | Ownership intact across re-read; no double-rescue |
| Sandbox probe of the worktree root | U7 / Phase 2 gate | Pass recorded, or failure recorded as ship-blocker |

## Definition of Done

- Global: every unit's test scenarios pass; no unit invents a second placement seam or a per-type code path (KTD1 holds); `plan.md` rulings and this plan's verdicts agree; abandoned spikes/scratch stay out of the repo (scratch lives in `/tmp`, never committed).
- U1: validated-path dispatch works live; invalid paths fail loud; omitted selector unchanged.
- U2–U3: named create/resume/remove + day-one `ps` verified live on scratch.
- U4–U5: clean-remove, dirty-keep with merge note, commit-keep, session-death adoption, and no double-rescue verified.
- U6: concurrent-holder block fires live; sequential reuse unaffected.
- U7: dry-run sweep exact; sandbox gate recorded; stale locks left with warnings.
- Cleanup criterion: scratch repos, `/tmp/wt-spike*.sh` leftovers, and any dead-end code from approach changes are removed, not left in the diff.

## Appendix

### Impact-vs-cost ledger (the verdict this plan exists to record)

Costs are prod-LoC bands (XS ≤30, S 31–80, M 81–200, L 201–400) with test-LoC bands alongside; driver = the dominant complexity in one clause. Historical anchors: chain-first + hold-removal ~726 added lines / 12 files; C1–C3 deepening ~1856 / 19 files; typical single-concern changes 30–80 added.

| Slice | Benefit | Cost (prod / test) | Driver | Verdict |
|---|---|---|---|---|
| R1 validated path | Closes the live cwd-clobbering exception alone; validator reused verbatim by Phase 2 | XS / XS | One parser + 5 validation predicates | **Approve** — Phase 1 |
| R2 named lifecycle | Persistent isolated trees; proves git layer with zero delivery entanglement | S / M | getOrCreate + prune + slug gate | **Approve** — Phase 2a (ps row moves to 2b with the store it reads; R2's own cost unchanged) |
| R7 overlay ps | Trees visible from day one; kills the invisible-orphan class | XS / XS | One registry-read row | **Approve** — with R2 |
| R10 grammar | Completes the user-facing contract; reserves team future for ~5 LoC | XS / XS | Parser enum + mutual exclusion | **Approve** — R10-named with R2 (2a), R10-ephemeral with R3 (2b); review fix: name the split, parser must not accept `ephemeral` before U4 exists |
| R3 ephemeral + rescue | Throwaway checkouts that self-clean; dirty work never silently lost | M / M | Combined predicate + branch rescue + fail-loud paths | **Approve** — Phase 2b |
| R5 per-effect rescue | Closes session-death and silent-link stranding (both HIGH review findings) | S / M | Five effect kinds (incl. untrusted keep+warn) + death path + sync/async call | **Approve** — with R3 |
| R4 registry | Ownership survives reload; joins GC and rescue to live tasks | S / M | File store + canonical join + id guard | **Approve** — Phase 2b (before R3, which builds on it) |
| R6 holder block | The one admitted race made loud at dispatch; sequential reuse preserved | S / M | Atomic check-claim + dep-aware after-exemption + live-listing restore | **Approve** — Phase 2c |
| R8 GC sweep | Reclaims stale trees without touching live/locked/dirty work | S / M | Exemption matrix + ordering + force cap | **Approve** — Phase 2c |
| R9 sandbox gate | Decides whether Phase 2 can ship in the sandbox at all | XS / — | One probe + recorded verdict | **Approve** — pre-gate |

Phase rollup: Phase 1 = R1 (all-approve → ship). Phase 2a = R2+R10-named, 2b = R4+R7 then R3+R5, 2c = R6+R8+R9 — all-approve in every slice → Phase 2 ships whole, in grill order. No rejects; no defers outstanding (worktrunk/Orca/team-semantics were deferred upstream of this ledger, not by it). Test-band repricing note: R2/R4/R6 tests sit at M, not S — this repo's test style runs ~18–20 lines per scenario and each carries a 5–6-row matrix.

# ADR-0001: No broad pi-SDK abstraction for background management

Status: accepted (2026-09-27)
Scope: `bg-tasks` extension — delivery + overlay hotspots

## Context

The 2026-09-27 architecture review (delivery + overlay sweeps, `pueue:3` /
`pueue:4`) asked whether background management (pueue orchestration,
chains, stall, restart) should be abstracted off the pi agent SDK so it
works independent of pi rendering. Two parallel subagent sweeps walked
the hotspots; `fallow` static analysis confirmed the findings
(`dead-code`, `health --hotspots --targets`, `dupes`, `review`).

## Decision

No broad host abstraction. Keep pueue concrete; formalize the narrow
seams that already exist:

- `Delivery.observe()` returns effects, the host performs them.
  Injected `WaitRunner` (blocking `pueue wait` vs test script) and
  `PendingStore` (file vs memory) — two adapters each, real seams.
- `HostGateway` stays narrow: `{ sendFollowUp, sendNotify }` only.
  All Pi sends cross one `Sender.send(kind, …)` (C1). Wake intent
  (`wakeFor`: followUp → turn, else no turn) lives in the Sender.
- `TaskBackend` (C2): the 7 overlay ops cross one interface over
  `task-ops` + Delivery; the inspector takes `(theme, done, backend,
  requestRender)`. Fake backend drives full inspector tests.
- `dispatchTask` (C3): both dispatch paths (bg_task start, subagent)
  cross one interface with injected runners; `index → host-shims ←
  subagent`, no cycle.

## Rationale

1. **One adapter = hypothetical seam.** No second prod host exists.
   A generic `Backend` (pueue vs hypothetical daemon) or `Renderer`
   (pi-tui vs hypothetical UI) port has exactly one implementation.
   Pueue specifics (`--after`, `--label`, `restart -i`, log JSON)
   would leak through any abstraction anyway.
2. **Deletion test fails.** Delete `Delivery` / `task-state` /
   `pueue-process` / `chain-graph` and complexity reappears across N
   callers — they earn their keep. Delete a new SDK-abstraction module
   and complexity just moves into `index.ts` unchanged: pass-through.
3. **Locality loss.** Wake intent, session-group hashing, and the
   duplicate-stop policy are inherently pi concepts. Spreading them
   behind a neutral interface moves bugs across callers instead of
   concentrating them where the SDK lives (`index.ts`).
4. **No new leverage.** `Delivery` + `task-state` + `pueue-process`
   already give one interface to N call sites. A facade adds
   interface to learn with zero new callers.

## Consequences

- SDK touch stays confined to `index.ts` + `subagents/subagent.ts` +
  `subagents/runner.ts` + `ui/background-task-inspector.ts` (`Component`
  only) — the runner joined the seam in ADR-0004 (2026-11-10). Verified by
  `bun run gate` (Tier 1 reports `PASS: 0 - 38 SDK-touching files clean,
  seam intact`). `Theme` is type-only (erased); the 4 pure `pi-tui`
  helpers are parked per addendum below. See ADR-0004 for the amended
  file list and the gate's actual rule.
- `HostGateway` must not be widened without a second adapter.
  Footer / notify / session / idle cross their own host paths.
- The `Sender` holds no delivery truth (ledger is trace-only; truth
  stays file-backed in `delivery.ts`); bind on `session_start`,
  clear on shutdown (reload rule, unchanged).
- Revisit only when a concrete second host appears (e.g. a headless
  CLI runner needing delivery without `pi.sendMessage`). Then the
  second adapter justifies widening the seam — not before.

## Evidence

- Full report: `/tmp/architecture-review-1790476385.html` (5 candidates).
- Grill: `.lavish/architecture-grill-20260927.html` (Q1–Q9, all settled).
- `fallow` runs (all `--format json --quiet`): `dead-code` (cycle
  `index.ts ↔ subagent.ts`, since broken by C3), `health --hotspots
  --targets` (inspector 92.7 / index 85.2 / subagent 56.5),
  `dupes` (inspector 16-line row clones, since extracted), `review
  --base main` (3× `public-api-contract`, coordinate-or-confirm only).
- Shipped: C1 Sender + narrow gateway + deletions; C3 `task-dispatch.ts`
  + `chain-inputs.ts` + `host-shims.ts` (0 cycles); C2 `task-backend.ts`
  + inspector constructor break. Suite 140/140 (`bun test`).

## Addendum 2026-09-27 — Grill A·A·C·A·A (Q3 C: doc-only guard)

Grill settled 2026-09-27 on `file:///tmp/architecture-grill-20260927-1530.html`
(review `file:///tmp/architecture-review-20260927-1530.html`):

- **Q1 A — Hold at 3.** 86% FREE is the target; no new Pi seam. 4 deep
  FREE modules (`Delivery`/`Sender`/`TaskBackend`/`dispatchTask`) carry
  leverage (each 2 adapters: prod + fake).
- **Q2 A — Park tui helpers.** Inspector keeps 2 imports; vendor
  `matchesKey/truncateToWidth/visibleWidth/wrapTextWithAnsi` into
  `overlay-layout.ts` only if Pi TUI helpers churn (~80 LoC, own ANSI
  edge cases). `Component` stays — overlay host contract.
- **Q3 C — Doc-only guard (private repo).** No CI `rg` gate. Budget
  lives as this ADR + a comment in `index.ts`. Revisit to CI if the
  repo is published or SDK drift is observed. **Superseded by the
  `sdk-gate.ts` gate** (`extensions/lib/sdk-gate.ts`), which now
  enforces Tier 1 (zero new errors in SDK-touching files) and Tier 2
  (per-file ratchet) on every `bun run gate`. The doc-only guard was
  correct for 2026-09-27; the gate exists now and is the real ratchet.
- **Q4 A — Keep `subagent.ts` whole.** FS layout is Pi's agent
  contract; split would be 2 hypothetical seams (one adapter each).
- **Q5 A — Deepen FREE seams next.** Next leverage is inside
  `Delivery`/`TaskBackend`, not new Pi seams.

Picks: `Q1 A · Q2 A · Q3 C · Q4 A · Q5 A` + freeform "record Q3 C as ADR
addendum". No code change this round; frontier empty.

## Related

- Extends (does not contradict) the 2026-09-24 "Generic
  `BackgroundManager` abstraction — REJECTED" note under plan.md
  "Explicitly not next": same verdict, broader scope (SDK + rendering,
  not just the daemon swap surface), with the narrow-seam
  formalization the old note deferred ("extract `TaskBackend` only
  when 2nd impl exists" — the 2nd impl is the test fake, which now
  exists for Sender, dispatch runners, chain-inputs backend, and
  TaskBackend).
- ADR-0002 (`/subtask` forks the live session) and ADR-0003
  (`/subtask` blank fallback) are unaffected: they operate inside
  `subagent.ts`, which was already on the seam.
- ADR-0004 (`runner.ts` joins the SDK seam) amends this ADR's
  Consequences section — the file-list budget moves from three files
  to four because the background-subagent child must create its own
  session inside a separate process. The Decision and Rationale
  above are unchanged.

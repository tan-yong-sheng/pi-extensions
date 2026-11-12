# ADR-0001: One reporter for a missing external binary

Status: accepted (2026-11-12)
Scope: `extensions/lib`, the repository guards, and `task-orchestrator`

## Context

Four extensions report a missing CLI, and each wrote its own sentence, its
own dedup rule, and its own delivery choice:

- `pr-size-guard.ts` built `GIT_MISSING_WARNING` and a `gh` sentence inline,
  deduped them with a private `warnedAvailability` set, and routed both
  through its own warner.
- `push-divergence-guard.ts` wrote the same `git` sentence again, in the
  same words minus one clause.
- `task-orchestrator/index.ts` joined `pueue` and `pueued` into one ad-hoc
  string ("missing pueue and pueued. Install Pueue and ensure both binaries
  are on PATH.") that named neither binary's actual impact.

`dcg-guard.ts` is the remaining consumer and is deliberately not migrated
here: it does not resolve through `resolveExecutable` and does not report a
missing `dcg` at all — it fails open silently on a spawn error. Giving it a
`session_start` report is a behavior change (a new warning), not a
rewording, so it belongs in its own change.

The facts those sentences repeat — the degrade mode, the upstream project,
the env-var override — already live in `lib/binary-deps.ts`, the dependency
contract. Nothing consumed them at report time, so the prose drifted from
the data: `DEPENDENCIES.md` had already drifted once before (it told the
reader to `brew install pueue`).

## Decision

`lib/dependency-notify.ts` owns the sentence and the once-per-session rule.

- `missingDependencyMessage(consumer, dependency)` builds the message from
  the contract (`degradeMode`, `source`) plus whatever the caller knows
  about its own impact, hint, and install target.
- `createDependencyReporter({ consumer, deliver })` adds the dedup set and
  the delivery seam. `report` announces a binary that is already known to be
  absent; `resolve` resolves one and announces a miss, for a caller that has
  no resolver of its own.

Two things deliberately stay with the caller:

- **Resolution.** `lib/resolve-bin.ts` remains pure — it answers "is the
  binary there" and never announces anything. Every consumer already has a
  caching or injected resolver (`resolveGh`/`resolveGit`, `gitAvailable`,
  `getPueueBin`), and the tests drive those seams; a second resolver inside
  the reporter would be a second source of truth.
- **Delivery.** A guard routes a report through its own warner (TUI or
  stderr), `task-orchestrator` notifies directly. The reporter decides *what*
  is said and *how often*, never *where* it goes.

## Rationale

1. **One sentence, one test.** The wording is now asserted in
   `lib/dependency-notify.test.ts` instead of being re-derived per
   extension. A change to the contract's `degradeMode` reaches every
   consumer's message without touching the consumers.
2. **The dedup rule is the same everywhere.** "A missing binary is a fact
   about the machine, not about the push" was already the guards' rule; it
   is now written once. A session that pushes repeatedly does not repeat
   the line, and the key is scoped to the session, so a `/new` announces a
   still-missing binary to the new session while a reload does not repeat
   it inside the same session.
3. **No new abstraction over the SDK.** The reporter takes `ExtensionContext`
   and a delivery callback; it holds no Pi state and no process state. It is
   a plain module, consistent with ADR-0001's "narrow seams" rule.

## Consequences

- `pr-size-guard.ts` and `push-divergence-guard.ts` no longer carry a
  missing-`git` sentence; they pass a `MissingDependency` and keep their
  own impact wording.
- `task-orchestrator` reports `pueue` and `pueued` separately instead of one
  combined string. Two precise lines replace one vague one; each names the
  binary, its impact, and its install source.
- The dedup key is the session id plus the binary name, so the "once" is
  once per session rather than once per extension load. `session_start` runs
  again on every `/new`; a binary that is still missing has to be announced
  to the session that is now looking at the screen. `task-orchestrator`
  reported on every `session_start` before this change, so the new key
  restores that behavior rather than narrowing it. A reload keeps the
  session, so a reload does not re-announce inside that session.
- A new consumer gets the contract's impact and install guidance for free by
  passing `{ name }` alone.
- The message wording changed slightly: the install line now ends with a
  period, and `git` gained an install URL it did not have before. Both are
  additive; no consumer parses the message.

## Evidence

- `lib/dependency-notify.ts`, `lib/dependency-notify.test.ts` (12 tests).
- Migrated consumers: `pr-size-guard.ts`, `push-divergence-guard.ts`,
  `task-orchestrator/index.ts`.
- `bun test lib` 235 pass, `bun test task-orchestrator` 928 pass,
  `bun test __tests__/pr-size-guard*.test.ts __tests__/push-divergence-guard.test.ts`
  179 pass.

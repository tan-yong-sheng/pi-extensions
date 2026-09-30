# plan.md — Pi SDK seam resilience

Status: **complete 2026-09-30.** Seven steps landed and verified, then the tooling was consolidated
(Q1 + Q2). Nothing is in progress.

## Deliberately not decided

**Automation is unanswered.** `bun run gate` and `bun run watch-sdk` are manual — there is no git
repository, no CI, and no hook. This was raised three times and never answered, so it is recorded
here as an open question rather than silently treated as accepted:

- If manual is the intent, that is a legitimate choice; say so and this becomes a decision.
- If not, a small `session_start` extension that runs both tools and notifies on failure would close it.

Until then, the honest caveat is that a guard nobody invokes repeats the failure mode that started
this work.

Scope: `~/.pi/agent/extensions` — 101 files, ~25k lines. Pi SDK `0.99.1`.
Evidence: `/tmp/architecture-review-20260930-133603.html` (rev 1) and the rev-2 Lavish artifact.

Vocabulary follows the codebase-design glossary: **module**, **interface**, **implementation**,
**depth**, **seam**, **adapter**, **leverage**, **locality**.

---

## Settled decisions

| # | Decision |
|---|---|
| Q1 | **Detector first** — gate + contract watcher + the pi-ai fix now. |
| Q2 | **Two-tier gate**: SDK-surface errors hard-fail at zero; full project ratcheted **per-file**. |
| Q3 | **`devDependencies: "*"` + `peerDependencies: "*"`** for the host packages. |
| Q4 | **Switch the `pi-ai` import to an explicit `/compat`** path. |
| Q5 | **Exclude the four tool-generated files** by path. |
| Q6 | **Build the upgrade-time contract watcher.** |
| Q7 | **Consolidate the `tool_call` seam**, with tests. |
| Q8 | **Defer the non-SDK backlog** (no `chain-graph` split, no fallow entry list). |
| Q9 | **Personal use only** — no packaging/manifest restructuring for distribution. |
| Q10 | **Drop `lib/pi-sdk.ts`** — the manifest is the seam, not a shared module. |

Q1's literal wording said "abstraction only if Q9 says personal-only", and Q9 did say personal-only.
**Q10 is later and more specific, so it governs: no shared module, even for personal use.**

### Revised defaults (stated, not asked)

- Ratchet granularity **per-file** — 18 files carry errors, so an aggregate count would let one
  file's growth hide behind another's shrinkage.
- `strict` stays **off**. The 61-error baseline was measured at `strict: false`; enabling it
  surfaces a large unrelated set that would swamp the SDK-surface signal.
- **bun** is the test entry point — 26 files already use `bun:test`, bun 1.4.2 is installed, and it
  is the precondition for making `subagent.ts` importable (removing the `agent-inline.ts`
  workaround).

---

## Context — what the research established

**The SDK surface is already small.** 13 distinct symbols across 33 import sites in 22 files.
7 are type-only; 6 are runtime values (`isToolCallEventType`, `CONFIG_DIR_NAME`, `getAgentDir`,
`getMarkdownTheme`, `parseFrontmatter`, `withFileMutationQueue`).

**There is no compile gate, and that is the root cause.** Extensions load through jiti, which
transpiles without typechecking — verified: a probe file containing `const x: number = "str"`
loads with exit 0. Every SDK import here is type-only, so a breaking change is erased at load and
arrives in a live session as a runtime `undefined`.

**First-ever typecheck baseline: 61 real errors** (tsc 5.9.3, `strict: false`, `types: [node, bun]`;
0 test-runner noise once `bun-types` is present — the earlier 98/35 split was entirely missing
`bun:test`/`vitest` types). Concentration: `bg-tasks/task-dispatch.ts` (13),
`task-dispatch.test.ts` (12), `subagent.ts` (8), `bg-tasks/index.ts` (6).

**The deepest coupling is not the 13 symbols.** Four *transitive* SDK packages are imported
directly and are **not resolvable outside pi's own resolution context**:

| Package | Imported by |
|---|---|
| `@earendil-works/pi-tui` | `bg-tasks/index.ts`, `subagent.ts`, `background-task-inspector.ts`, `web-browser/index.ts` |
| `@earendil-works/pi-ai` | `bg-tasks/subagent.ts` |
| `@earendil-works/pi-agent-core` | `bg-tasks/subagent.ts` |
| `typebox` | `bg-tasks/index.ts`, `subagent.ts` |

This has already cost testability. `bg-tasks/agent-inline.ts` documents it in its header:
*"subagent.ts is unimportable under plain `bun` (`@earendil-works/pi-ai` unresolvable), so the
validator lives here and is unit-testable standalone."* A module you cannot import is a module you
cannot test. These four packages also carry their own release cadence, independent of the barrel.

**Four of the 61 errors are in generated files you must not edit.** `DEPENDENCIES.md` lines 43–44
are explicit: `orca-*.ts` and `herdr-agent-state.ts` are overwritten by their tool on reinstall;
`vision-proxy_read.ts` is produced by `vp integration install pi`. That is 4 errors
(`orca-agent-status.ts` ×1, `orca-titlebar-spinner.ts` ×1, `vision-proxy_read.ts` ×2) that no local
edit can fix. Any gate design must not send us chasing them.

**fallow's dead-code output is currently unusable.** It reports 89 unused files and 272 unused
exports while detecting only 2 entry points, so all 12 top-level extension `.ts` files and every
`*.test.ts` appear unreferenced. Its AST-derived complexity and coupling signals are still valid;
its reachability verdicts are not.

### Confirmed SDK-facing defects (evidence, not inference)

1. **`git-repo-guard.ts` is a permanent no-op.** The SDK declares
   `exec(command, args, options?)` returning `ExecResult = { stdout, stderr, code, killed }`.
   The extension calls `pi.exec("git symbolic-ref …", { cwd })` and reads `result.exitCode`.
   Reproduced against the SDK's own `execCommand`: returns `code: 1`, `exitCode: undefined`, so
   `if (result.exitCode !== 0) return` is always true. The protected-branch guard has never
   blocked anything. tsc flags it twice (TS2353, TS2339).
2. **`web-browser/index.ts:207` — signature behind the seam.** The SDK widened `execute`'s
   `signal` and `onUpdate` to optional (`types.d.ts:487`); the tool still declares them required.
   A forwarded `undefined` signal reaches the browser backend.
3. **`dcg-guard.ts:42` — `ExtensionAPI` used but never imported** (TS2304). Harmless at runtime
   only because jiti erases the annotation — which means the parameter is entirely unchecked and
   a type-correct-looking guard has no type coverage at all.
4. **`vision-proxy_read.ts:324` — internal, not SDK.** `isSafeContextDir(dir, allowLaxMode)`
   called with one argument. Generated file; must be fixed in
   `/home/tys203831/Documents/Coding/vision-proxy`, not here.

The remaining ~53 errors are internal union-narrowing gaps (`DispatchWake` vs `CompletionMode`,
`WorktreeSelector.error`, `add.added` typed `unknown`) — not SDK drift.

---

## Step 1 — Enforce `git-repo-guard` ✅ decided

**Decision: enforce.** Rationale: hooks are not versioned with the repo, `--no-verify` skips them,
and CI does not run on a local commit. An extension intercepting `tool_call` covers the case where
the *agent* is the one committing — the weakest point for hooks and CI. A silently-dead guard is
worse than no guard, because it is being counted on.

Consequence to accept: from this point `git commit` on `main`/`master`/`release`/`production`
returns `{ block: true }`. There is no escape hatch.

Shape (matches the correct usage already in `dirty-repo-guard.ts`):

```ts
const result = await pi.exec("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: ctx.cwd });
if (result.code !== 0) return;
const branch = result.stdout.trim();
```

Open sub-question: does this need a test? It is currently untestable without extraction, which is
what step 3 candidate 1 is for.

---

## Step 2 — Make the SDK seam a checked seam 🔴 open

**Intent:** turn a wide, invisible interface into a narrow, enforced one. This is the prerequisite
for step 3 — refactoring without a typecheck net is what produced the current drift.

Proposed shape: **two tiers**, because a single 61-error gate would be muted within a week and
most of those 61 are internal, not SDK drift.

- **Tier 1 — SDK-surface only. Hard-fails. Must stay at zero.** This is the resilience gate.
- **Tier 2 — full project. Ratcheted** against a baseline so the count can only decrease.
  Informational, never blocks.

### Implementation status

| Step | State | Evidence |
|---|---|---|
| 1 Preflight | ✅ folded into the manifest | `npm install` resolved all 5 host packages at `0.99.1`, matching `pi --version`. |
| 2 Gate | ✅ landed | `lib/sdk-gate.ts`, `tsconfig.json`, `package.json`, per-file baseline. Gate exit 0; proven to fail on Tier 1 drift, Tier 2 regression, and seam break. |
| 3 `git-repo-guard` | ✅ enforced | Scratch-repo proof: blocks `main`, allows `feature/x`, fails open outside a repo. Error count 66 → 64. |
| 4 pi-ai `/compat` | ✅ done | `bg-tasks/subagent.ts` — typechecks clean (no TS2305) and loads at runtime through Pi's loader. |
| 5 Contract watcher | ✅ landed | `lib/sdk-watch.ts` — 14 symbols + 5 packages. Proven to detect version bumps, member removals, and signature widenings. |
| 6 `tool_call` seam | ✅ landed | `lib/bash-tool-call.ts` + 8 tests. `git-repo-guard.ts`, `bash-timeout.ts`, `protected-paths.ts` all route through it. Scratch-repo proof re-run after refactor: blocks `main`, allows `feature/x`. |
| 7 `web-browser` result type | ✅ landed | Root cause was **not** `signal` optionality (see below) — it was `content: Record<string, unknown>[]` failing `AgentToolResult`. Now derived from the SDK type. 64 → 63. |

### Corrections made during implementation

- **`vision-proxy_read.ts` is third-party managed**, not user-owned — it joins the four other
  generated files in the gate's exclusion set. Baseline 63 → 61 once excluded.
- **Step 7 was misdiagnosed.** tsc's truncated error message (`Promise<...>`) was read as a
  `signal` optionality problem. The real difference was the `content` array type. An
  `AbortSignal | undefined` annotation was tried, shown by experiment to change nothing, and
  reverted rather than left in as noise.
- **`protected-paths.ts` denies itself** (line 39: "Includes the file itself"), so an agent
  cannot refactor it. Temporarily allowed by the user, then migrated like the others. This is
  the guard working as designed and is worth preserving.

### Verification notes

- Full suite: **428 pass, 2 fail**. Both failures are in
  `web-browser/backends/compatibility-live.test.ts`, which drives the real Orca IDE binary.
  Proven pre-existing by reverting the step-7 change and re-running: fails identically.
- `lib/sdk-gate.ts` output is plain text — no ANSI escapes, per the repo response-format rule.

### Alias-precedence risk: resolved

Q3 installs physical copies into `extensions/node_modules`, and `docs/packages.md` warns a physical
copy "can bypass Pi's extension module mapping". **Verified safe**: a decoy copy of the SDK placed
in a directory's `node_modules` did *not* shadow the real one when loaded through jiti configured
as Pi configures it — Pi's alias wins, resolving to `0.99.1` rather than the decoy. A smoke test
then loaded 5 real extensions with `node_modules` present: 5/5 clean.

### Known limitations of the contract watcher

- Overloads are de-duplicated; a widening that only adds an *identical* signature is invisible.
- Very large interfaces are truncated at 6000 chars, so a change past that point in
  `ExtensionAPI` is not seen. Truncation is marked in the snapshot.
- Detection is diff-based, so it reports the change but not its severity.
- A **removed** export is detected via `ts.SymbolFlags.Transient`. Both halves are verified — the
  flag on a bogus import, and the `GONE` branch consuming it — but the end-to-end removal path was
  never watched fire, because that needs an export deleted from the installed SDK.

### The 60-error baseline

Not SDK debt; none of the 60 are SDK-facing, which is why Tier 1 is 0.

| Cause | Count | Fix |
|---|---|---|
| `vitest` imported but not in devDependencies | 12 | migrate 12 test files to `bun:test`, which is what actually runs them |
| Discriminated-union narrowing defeated by `strictNullChecks: false` | 27 | enable the flag — gives 60 → 52, surfacing 19 genuine null-safety warnings |
| Genuine type mismatches, mostly `bg-tasks` | ~21 | the deferred internal debt |

Both fixes were measured, not assumed. Note that `strictNullChecks` was originally recommended
*off* on the reasoning that it would surface a larger set; measured, it surfaces a smaller one.

---

## Step 3 — Structural deepening 🔴 open

Ordered by leverage once step 2 exists. Each entry is a candidate, not a commitment.

### 3a — Fix `web-browser/index.ts:207`

Tracked as a defect, listed here because the typecheck gate is what keeps it fixed.
Smallest item in the plan and the cheapest proof that step 2 pays for itself.

### 3b — Deepen the bash tool-call seam

Four modules (`bash-timeout.ts`, `dirty-repo-guard.ts`, `git-repo-guard.ts`, `protected-paths.ts`)
each independently re-derive the same `pi.on("tool_call")` + `isToolCallEventType("bash", …)` +
`pi.exec` shape. One of them has already drifted. Consolidation moves that shape into a single
owning module, giving locality (exec shape in one place) and leverage (4 call sites, 1 edit).
**The deletion test says yes** — deleting the shared module would concentrate the shape knowledge,
not move it.

Open: does the owning module also become the place `dcg-guard.ts` plugs in? It is a fifth
`tool_call` guard with the same shape, currently with zero type coverage.

### 3c — A single SDK import module (`lib/pi-sdk.ts` proposed)

**Caution — a bare re-export barrel fails the deletion test.** It would add 33 sites' worth of
interface without adding depth; deleting it would move the sites, not concentrate complexity. It
earns its place only if it also *owns shape*: wrapping the 6 runtime values with normalization and
narrowing.

**Hard constraint:** `rtk.ts` deliberately re-implements `isToolCallEventType` because the barrel
costs ~250 ms warmed vs ~10 ms type-only (documented inline, ref #2753). A value re-exporting barrel
regresses that for every extension. Only `import type` may be hoisted freely; value re-exports must
stay opt-in and per-symbol.

Open: is the answer one module for the 13 barrel symbols, one for the four transitive packages, or
both? The transitive packages are the deeper coupling but have the load-time and resolvability
problems above.

### 3d — Deepen the task chain graph

`bg-tasks/chain-graph.ts`: 302 LOC, cognitive complexity 38, 6 dependents, 10 value exports all
flagged dead (dead-code verdict unreliable here — see context). Six modules reaching into chain
internals means a change to node identity or ordering is amplified six times.
**Deletion test: unproven** — needs the import graph checked before committing to the split.

### 3e — Housekeeping that unblocks trust in tooling

- Add an `entry` list to `.fallowrc.json` so fallow stops reporting 12 working extensions as unused.
  **Until then, `fallow fix` must not be run** — it would delete working entry points.
- `CONTEXT.md` does not exist. Worth creating before further architecture work so the grilling
  session has shared domain vocabulary.

---

## Not verified / known gaps

- The 61-error baseline was produced with a **throwaway tsconfig** in `/tmp` and dependencies
  installed under `/tmp/tsinstall`. No config was written into the repo. A real
  `tsconfig.json` may shift the count.
- Tier 1's rule set has **not** been pinned against the SDK `.d.ts`. My read is that only
  `git-repo-guard.ts` (2), `web-browser/index.ts` (1), and `dcg-guard.ts` (1) are SDK-facing today,
  but that is inspection, not a mechanical rule.
- No git history exists at this path, so no candidate was weighted by churn. Step 1's priority
  rests on a reproduced defect, not on a hot-spot signal.
- `vision-proxy_read.ts`'s two errors are internal, not SDK — recorded here so they are not
  miscounted as drift in a future audit.

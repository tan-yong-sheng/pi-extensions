# ADR-0004: Vendored queue-steer as a folder extension

Status: accepted (2026-11-20)
Scope: `extensions/queue-steer/`, `README.md`, `DEPENDENCIES.md`, `.fallowrc.json`

## Context

`@tmustier/pi-queue-steer` (MIT, Thomas Mustier) steers and queues follow-up
messages across compaction boundaries. Its published artifact is a flat
`index.ts` of 31,962 bytes (921 lines) that closes over fifteen pieces of
mutable state (`queue`, `editSession`, `paused`, `settingsManager`,
`baseEditorFactory`, …). This repo's file-size gate allows 5,000 tokens =
20,000 bytes per staged file, and a flat copy is ~52 KB, so it cannot be
vendored as one file. Splitting it is not cosmetic: the extension function
body alone is 22,872 bytes, over the limit by itself, so *some* restructuring
is unavoidable.

ADR-0003 recorded the earlier conclusion that queue-steer should stay an npm
package for exactly this reason. That conclusion assumed a single-file port.
Pi's extension loader also accepts a subdirectory with an `index.ts`
(`dist/core/extensions/loader.js`), and the loader resolves relative imports,
so the upstream layout can be preserved as a folder instead.

## Decisions

**1. Port as a folder, not a flat file.** `extensions/queue-steer/index.ts`
is the entry point the loader finds; the remaining modules sit beside it.
This keeps every file under the gate without an allowlist entry, and it mirrors
upstream's own multi-file layout (`index.ts` already imports `./queue-state.ts`,
`./queued-input.ts`, `./editor-render.ts`).

**2. Move code, do not rewrite it.** The port is a mechanical extraction:
`queue-state.ts`, `queued-input.ts` and `editor-render.ts` are byte-identical
to upstream v0.2.2; `index.ts` is split into `shared.ts` (constants, types,
helpers), `state.ts` (the fifteen closure variables as a state object),
`timeline-widget.ts` (the `QueueTimelineWidget` component), `editor-host.ts`
(`installEditor` / `installSubmitGuard` / `scheduleEditorInstall`) and
`runtime.ts` (the remaining handlers). A TypeScript-AST rewriter applied the
state-field rewrite so identifiers were only changed in code positions, never
inside strings or comments. Behaviour is unchanged apart from the five in-port
fixes in Decision 5; the proof is the test parity below.

**3. Keep the port unmanaged.** `lib/managed.ts` is *not* updated, so
`tsc`, `fallow` and the SDK gate all check these files. Vendoring is a
snapshot, not a mirror: upstream fixes do not arrive on their own, and the
`DEPENDENCIES.md` row says so.

**4. Carry the upstream tests, split to fit the gate.** Upstream's
`test/queue-state.test.ts` is 46,441 bytes, over the gate, so its shared
harness was extracted to `test/queue-state-harness.ts` and its cases split
across `queue-state-unit.test.ts` and `queue-state-runtime-{a,b,c}.test.ts`.
`test/pi-integration.test.ts`, `test/command-rows.test.ts`,
`test/editor-render.test.ts` and `test/queued-input.test.ts` are copied
verbatim. One harness fix was needed: the shared module's default temp cwd is
now created lazily and removed at process exit, because bun runs several test
files in one process and a per-file `test.after` cleanup deleted the directory
while later files still needed it (this surfaced as three deterministic
failures that no individual file reproduced).

**5. Apply five in-port fixes for cubic review findings.** After the port
landed, cubic's code-skeptic pass flagged five defects that are all
pre-existing in upstream v0.2.2 (the port copied them verbatim). Rather than
document-and-defer, the vendored copy now carries these fixes so it is correct
standalone:

- `editor-render.ts`: compare border width by `visibleWidth(stripAnsi(...))`
  instead of raw `.length`, so ANSI-styled or double-width borders don't
  break frame detection.
- `queued-input.ts`: `parseCommandArgs` tracks token presence with a
  `hasToken` flag so an empty quoted argument (`""`) survives as an empty
  string instead of collapsing to `undefined`.
- `editor-host.ts`: derive the next-row key via `nextRowKeyId()` from the
  same current `app.message.dequeue` binding the footer advertises, so the
  hint and the `matchesKey` handler cannot diverge on rebind.
- `editor-host.ts`: scope the submit-guard marker per runtime
  (`submitGuardToken`) and retain the raw `onSubmit` under `ORIGINAL_SUBMIT`,
  so a `/reload` that reuses an editor rebinds the new runtime instead of
  leaving `state.tuiSubmit` unset.
- `test/editor-render.test.ts`: use a genuine three-cell box-drawing frame
  (`───`) fixture so the bottom-frame width check is exercised.

These are the only intentional behaviour differences from upstream v0.2.2;
everything else remains a mechanical extraction.

## Consequences

- The repo now carries ~139 KB of vendored queue-steer code, all of it type-
  checked, linted by fallow, and covered by the upstream test suite.
- `bun test` reports 90 queue-steer tests, all passing. `test/in-port-fixes.test.ts`
  adds four regression tests covering the five in-port fixes above (rebound
  dequeue key, empty quoted argument, submit-guard adoption across a reload,
  and a horizontal draft line narrower than the editor frame). One test-only
  fixture change was needed beyond the split: `test/pi-integration.test.ts` gained a
  `disablePromptCache` harness option. This repo's `fauxProvider` zeroes
  `usage.input` on the first cached request, so the overflow-compaction case
  could only reach the threshold path and failed with `reason: "threshold"`
  instead of `"overflow"`. The same failure reproduces against **unmodified
  upstream v0.2.2** under this repo's Pi version, confirming it is a
  harness/provider behaviour change rather than a port defect.
- Updating queue-steer means re-porting from a new upstream tag; there is no
  automated sync.
- The npm package `@tmustier/pi-queue-steer` remains the upstream distribution
  channel and is unaffected.

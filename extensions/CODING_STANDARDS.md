# Extensions Coding Standards

Shared rules for how code in `extensions/` is written. When this file and
upstream config disagree, the config wins — then update this file.

## 1. Layout

- One small plugin is one file here. Shared helpers go in `lib/` once a
  second extension needs them; single-consumer helpers stay local. A
  subdirectory (with `index.ts`) only for inseparable multi-file code with
  its own tests, assets, or metadata.
- Every entry point is listed in `.fallowrc.json` `entry`, or `fallow fix`
  would delete it. Managed paths stay covered by `ignorePatterns` alongside
  `MANAGED_BY_THIRD_PARTY` in `lib/managed.ts` (same change; pinned by
  `lib/managed-coverage.test.ts`).
- Feature zones may import `lib/`; `lib/` imports nothing from them.

## 2. Mechanism

- A tool surface over an external service with no behavior of its own is an
  MCP server; hooks, guards, notifications, TUI, and host state are an
  extension (a guard is always an extension — MCP has no pre-call hook);
  what `bash` does in a few lines is neither.
- When the procedure would be identical under any coding agent, it is an agent
  skill (prose + scripts), not a Pi tool — a tool there is unavailable to every
  other harness and costs schema on every turn. A feature shaped by Pi's own
  runtime (subagent spawning, background tasks, session-tree `todo`, timed
  wakeups) can only be an extension. See ADR-0007.
- An extension never depends on an installed skill, and a hook never names
  one. A remedy, a notice, or a check may not point the agent at a skill or a
  skill script: its behaviour may not change when a skill is removed, and
  every command it prints must be runnable on the machine that printed it —
  an external binary it already declares, or the extension's own code. See
  ADR-0008.
- A facade over backends earns its place only with a second concrete
  implementation, and its interface is the intersection of what every
  reachable backend supports. Partially-supported operations get their own
  tool; backends register lazily so none spawns before first use.

## 3. External binaries

- Resolve through the `resolveExecutable` helper in `lib/` (env override,
  then known dirs, then `PATH`). No hardcoded install paths, and an
  env-var override per binary.
- Check at `session_start` with one `warning` notification; start the real
  process lazily. A missing binary gets actionable install guidance plus a
  declared degrade mode (fail-open vs fail-closed), recorded in
  `DEPENDENCIES.md` in the same change and pruned on removal.
- Report the miss through `createDependencyReporter` in
  `lib/dependency-notify.ts`, which owns the sentence (built from
  `lib/binary-deps.ts`) and the once-per-session rule. Keep resolution in
  `resolveExecutable` and delivery in the caller; see
  `docs/adr/ADR-0001-centralized-dependency-notification.md`.

## 4. SDK seam (jiti never typechecks)

A type error is erased at load and arrives in a live session as `undefined`.

- Host packages stay in `peerDependencies` **and** `devDependencies` as
  `"*"`, never `dependencies` and never a caret. The list lives in
  `HOST_PACKAGES` (`lib/managed.ts`) — nowhere else.
- Bar: Tier 1 (SDK surface) is 0; Tier 2 ratchets per file down only.
  `watch-sdk` is read-only unless `--accept`. After `pi update`, realign
  with `sync-sdk`, re-run the gate, then accept drift deliberately. A gate
  never trusted until seen go red.
- `tsconfig.json` extends the generated config and declares no `exclude`
  (a child `exclude` replaces the parent's). `MANAGED_BY_THIRD_PARTY`
  (`lib/managed.ts`) is the only managed-path registry — never hand-edit a
  listed file; report its errors upstream instead of fixing them.
- Traps: `pi.exec` takes `(command, args[], options)` with `cwd` in
  options; the result field is `code`. Shelling out to the host `pi` goes
  through the sdk-version helper (a `node_modules/.bin` shim shadows the
  host). Type-only imports need `getAliasedSymbol` first or the type reads
  `any`. `paths` is typecheck-only, never runtime.

## 5. Depth

- Core logic stays free of SDK types: plain data plus narrow injected seams
  (gateway, backend, runner). Widen a seam only with a second concrete
  adapter. Reject pass-through layers; no shared SDK module. Reuse the bash
  seam in `lib/` instead of re-deriving narrow + `exec` per guard.
- Spawning, protocol, cancellation, output bounds, and cleanup are explicit
  in the owning plugin. Prefer minimal code; reject what does not pull its
  weight.

## 6. Token and output budget

- Prefer hook-only, then command, then one minimal tool — every schema is
  sent every turn. Defer discovery and spawn until first use.
- Bound every model-visible surface through the output-limit helpers in
  `lib/` (`boundedText`, `positiveLimit`); never a raw unbounded string.
  They are overflow insurance, not caching — never claim a cache benefit.
- Script and user-visible output is plain text: no ANSI, no control bytes.
  UTF-8 glyphs (arrows, middots, box-drawing) are allowed; write them as
  real bytes, never `\uXXXX` escapes, so `edit` oldText matches literally.

## 7. Validation and tests

- Focused checks by default (format, typecheck, reload, smoke); the full
  chain gates the push, and the escape hatch is for the cause, not the
  symptom — fix, don't skip.
- A test fails without its production change. No tautologies, no
  unjustified re-recorded snapshots; cover the introduced edge cases
  (empty, missing, error, boundary). Never weaken an assertion to pass.
- Equivalence claims ("byte-identical", "no functional change") must cite
  the proving test or command — an uncited claim is a finding.
- Reviewer notes: docs must match code (commands, paths, env vars, keys —
  actionable mismatches only; pinned by `lib/docs-match-code.test.ts`);
  `.opencodereview/rule.json` at the repository root matches the
  first glob in order and reads `rule.json` alone. Name the helper's role
  or symbol first (path second for the stable address) — roles locate the
  seam, paths name conventions and stable addresses
  only.

## 8. Nothing personal or secret is hard-coded

- Never commit a personal path, username, repository name, host, or token.
  Configuration carries those; code reads them from the contract, the
  environment, or `pi-app` state.
- The **binary-path override** names live in `lib/binary-deps.ts` (the
  contract's `envVar` field). A consumer that resolves a binary reads the
  override name from the contract — do not repeat a literal such as
  `process.env.GIT_BIN` in a test or a helper.
- A **feature configuration** variable is a different thing: it configures a
  check's behaviour (`PI_PR_SIZE_BASE` names the branch a diff is measured
  against), not the path of a binary. The contract describes binaries, so
  such a name belongs to the check that reads it and has no contract field.
- Secrets are never written to a file, a log, a test fixture, or a commit
  message. If one is found, rotate it before removing it.

## 9. Acceptance rows

A change is ready to merge when each row below is satisfied and the PR
body or commit body says which checks ran and what they printed at the
head that was reviewed. An unchecked row is listed as not run — never
left out.

| Rule | What a reviewer looks at |
|---|---|
| A merge records what was run | The PR/commit body names the commands (`bun run typecheck`, `bun test`, the smoke) and their result at the reviewed head, not "tested locally" |
| A change reaches every sibling of what it touches | The sibling list is written down before the change lands — every other caller, route, key shape or format that shares the changed code is named and checked |
| A guard is reviewed for its bypass surface | Every route into the thing the guard protects is enumerated and exercised, including the ones the guard itself does not know about |
| A capability any coding agent could use is a skill | If the procedure would run unchanged under another harness, it ships as an agent skill (prose + scripts), not a Pi tool — see ADR-0007 |
| A hook depends on nothing a user can remove | Every command the hook prints is runnable on the machine that printed it: an external binary the hook already declares, or the hook's own code — never a path under `~/.pi/agent/skills/` and never a skill name — see ADR-0008 |

The first two rows are the ones this repo's own reviews keep re-learning
(`LESSONS.md` at the repo root); promote a row here when a lesson has been
seen on three distinct days.

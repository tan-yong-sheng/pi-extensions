# secret-guard Coding Standards

Deltas for `extensions/secret-guard/`. Shared rules in the parent
`CODING_STANDARDS.md` apply throughout; `plan.md` locked decisions Q1–Q14
plus the pure-betterleaks scope rule lock what this extension may do. On
conflict, shared rules win — then update this file.

## 1. Layout

- Multi-file exception to the shared single-file rule: one deep module
  with SDK-free `src/core/` plus thin Pi `src/adapters/`, entered via
  `src/index.ts`. Do not split further on v1 (`plan.md`: no new file
  split).
- Map:
  - `src/index.ts` — single entrypoint: `session_start` (reset pending
    heads, warn-once on missing binary), registers both guards.
  - `src/core/` — SDK-free: `config.ts` (`strictEnabled`), `notify.ts`
    (`notifyWarning`), `pem.ts` (BEGIN/END/CERT regex + partial/tail
    checks), `policy.ts` (skip rules, scan windows, `decideInput`),
    `scanner.ts` (`scan`, `scanEnv`, `scanArgs`), `types.ts`
    (`ScanResult`).
  - `src/adapters/` — thin Pi seams only: `betterleaks-bin.ts` (binary
    resolution), `input-guard.ts` (`pi.on("input")`),
    `tool-output-guard.ts` (`pi.on("tool_result")`).
  - `index.ts` — auto-discovery shim re-exporting `src/index.js`; Pi loads
    via the `pi.extensions` manifest in the local `package.json`, not this
    file.
  - `__tests__/` — suite plus `fake-key.ts` helper. Tests are *not*
    colocated here, unlike `task-orchestrator/`.

## 2. Scope: pure-betterleaks content block only

- This extension does **content block only** via betterleaks
  (`input.handled` + `tool_result`, `cwd=/`,
  `--ignore-gitleaks-allow`). Heuristic: if betterleaks can do it via a
  flag, `[extend]` rule, or Expr filter (`filter.entropy` /
  `filter.tokenRatio` / `confidence` / `--max-decode-depth`), prefer it
  over JS.
- Anything needing a new hook, store, TUI surface, binary, LLM, or a
  non-content surface (path / sandbox / git / provider payload) belongs in
  a sibling or external package — do not build it here.
- Locked exclusions (do not re-litigate without revisiting `plan.md`):
  `tool_call` content scan (Q13), path block for `.env` et al (Q14),
  mask-and-send, PII tokenization, live validation, allowlist honoring,
  file-ref `@/path` reads, image OCR, footer/commands, redaction preview.
- Project `betterleaks.toml` / `gitleaks.toml` are **not respected by
  design**: no `--config` flag, config env keys never reach the child, and
  `scannerCwd()` is `/` (or `SystemRoot` on win32) so discovery finds
  nothing. A cloned repo must never be able to weaken the guard.

## 3. SDK seam

- SDK touch stays confined to `src/index.ts` + `src/adapters/` (`pi.on`,
  `ctx.ui` / `ctx.hasUI` / `ctx.signal`). Everything under `src/core/` is
  SDK-free: plain data in, plain data out.
- Core takes narrow injected seams: `getBin: () => string | null`,
  `confidence?: ConfidenceThreshold`, `strict?: boolean`.
- `tsconfig` is strict/noEmit; leave resolution and emit options alone.

## 4. External binary (betterleaks owns detection)

- Override: `BETTERLEAKS_BIN`. Install hint: `brew install betterleaks` /
  `go install github.com/betterleaks/betterleaks@latest`, or set
  `BETTERLEAKS_BIN`.
- Misses are **not cached**: installing betterleaks mid-session recovers on
  the next scan.

## 5. Scanner contract (`src/core/scanner.ts`)

- Args: `stdin --no-banner --log-level fatal --timeout 20
  --ignore-gitleaks-allow`, plus `--confidence <medium|high>` only when the
  confidence floor is raised (`low` is the default, no flag). Pasted
  `gitleaks:allow` comments never bypass.
- Child env is an **allowlist** (`SCANNER_ENV_KEYS`: `PATH`, `HOME`,
  `TMPDIR`/`TEMP`/`TMP`, locale vars, Windows `SystemRoot`/`SYSTEMROOT`/
  `ComSpec`), never the parent env — no credential in Pi's env may reach
  the scanner. Missing needs surface as `unavailable` (fail-closed in TUI);
  add the one variable to the allowlist, never fall back to inheriting the
  parent. `PATH` is rebuilt as known go/brew/local bins + the existing
  `PATH`.
- `cwd` is `/` (`SystemRoot` on win32), part of the no-project-config rule.
- Exit mapping: `0` clean, `1` leak, anything else (non-0/1 code, signal,
  spawn/`stdin` error, aborted signal, null binary) is `unavailable` — never
  a confirmed leak. The caller picks fail-open/closed.
- Process hygiene is explicit in `scan()`: `stdio: ["pipe", "ignore",
  "ignore"]`, `signal` forwarded, null-`stdin` kills the child and resolves
  `unavailable`, `stdin` errors kill the child. No orphaned scanner.

## 6. Policy, PEM shims, and guard order

- `shouldSkipInput`: skip when `source !== "interactive"`, when
  `streamingBehavior` is set, or when the text is empty / a `/command` / a
  `!` shell line. No tiny-text skip — secrets can be 20 chars.
- `windowsForScan`: inputs over `MAX_SCAN_CHARS` (8192) scan head (8 KB) +
  tail (`TAIL_SCAN_CHARS` = 4096) in parallel. The middle of oversized inputs
  stays unscanned by budget decision — documented, not silent.
- `decideInput` is pure: clean → `continue`; `unavailable` → `continue`
  headless unless `strict`, else `handled`; leak → dialog in TUI (`hasUI`),
  warn + `continue` headless (a dialog-less block would only produce a silent
  no-op run).
- `src/core/pem.ts` covers what betterleaks `stdin` misses (split chunks,
  CERT) in pure JS: `hasPrivateBegin/End`, `hasCertBegin`,
  `isPartialPrivateKey` (BEGIN without a later same-label END; order-aware,
  a cut BEGIN stays unmatched, a cut END proves nothing),
  `isPrivateTailOnly` (END without BEGIN).
- Input guard order: skip → empty → CERT head → partial-key head (both on
  the full text, before scan windows) → scan windows in parallel (a
  confirmed leak outranks an `unavailable` window) → `decideInput`. CERT and
  partial-key share one two-way dialog (`Cancel & edit` → `handled` +
  `setEditorText`; `Send anyway` → `continue`); headless warns + continues.
- Tool-output guard: CERT → block; partial head → record + block; pending
  head at entry → resolve + block; tail-only END → block (before the scan,
  so an unavailable scanner cannot pass a fragment); then scan.
  `blockedResult` keeps non-text blocks, sets `details: undefined`,
  `isError: true`, and a fixed message — never scanner internals, paths, or
  secret bytes.
- Pending heads are a counter (`Map<string, number>`), not a flag, keyed by
  file path or a single-use `PATHLESS_KEY` sentinel (`"\0pathless"`, capped
  at one) for pathless results. Snapshot `pendingAtStart` before the early
  returns; only a head predating the result may pair with its END. A result
  that waited on a scan must re-check for a head that appeared mid-scan and
  withhold without spending another read's counter. In-memory, reset per
  session via `resetPartialPrivateKeyPaths()` on `session_start`.
- Image-only content passes through; empty text passes through. Narrow the
  `input.path` cast once; do not re-cast in a way that drops the narrowing.

## 7. Fail posture and warnings (fail-safe)

- TUI/RPC (`hasUI`) fails closed: unscannable or leaking prompts/results are
  withheld with an actionable message. Headless print/json fails open
  (warn + pass through) unless opt-in `PI_SECRET_GUARD_STRICT=1`
  (`strictEnabled`: trimmed, case-insensitive `1`/`true`), which withholds
  unscannable content in every mode. `strict` arrives via opts or env;
  messages name the posture, never blame a source the user may not have set.
- Every headless warning routes to stderr (`secret-guard: …` via
  `notifyWarning`); `hasUI` routes to `ctx.ui.notify(..., "warning")`.
  Never both (stderr corrupts the TUI) and never `ctx.ui.notify` headless
  (print/json binds a no-op UI that discards it). The process exit code stays
  the host's — CI must assert on stderr.
- Never log, export, embed, or quote a matched secret value; report the
  non-sensitive location or posture only. Never let a new execution mode
  silently succeed where scanning is unavailable.

## 8. Tests

- Throwaway keys are generated at runtime (`__tests__/fake-key.ts`,
  memoized RSA-2048); no private key is committed (`.gitignore` covers
  `__tests__/fixtures/private-key*`).
- Touching `SCANNER_ENV_KEYS` or the scanner env requires the scanner-env
  test exercising the real binary with the stripped env in the same change
  (verdict preserved: key → exit 1, clean → exit 0, no secret-bearing vars
  leak).
- Live-binary tests skip cleanly when betterleaks is absent
  (`describe.skipIf(!hasBetterleaks)`); pure-JS policy/PEM/strict tests run
  everywhere.

## 9. Style

- 2-space indent, double quotes, semicolons, `*.js` extensions on relative
  imports, `bun:test` imports in tests.
- Every module file opens with a header comment stating its seam: what
  callers learn, what stays inside, and why the split earns its keep. Follow
  that pattern for new files; apply the deletion test before adding one.
- This extension is hook-only by design.

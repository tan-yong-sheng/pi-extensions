# Prompt Secret Guard — Plan (grill outcome)

> **Status:** Built & verified on disk (Rounds 1+2) · F1/F2 fixed + unit-green (29/29) · `/reload` done, live TUI smoke partial (Tests 1+3 PASS, Test 2 pending-optional) · Lifecycle T1–T3 2026-09-27: no `tool_call`, no path block (Q13/Q14); ML dropped
> **Approved:** `prompt-secret-grill-r3-shared.html` — Approval: Approve — build exactly as above
> **Date:** 2026-09-27 · Grill artifacts: `secret-guard/.lavish/prompt-secret-grill-r3-shared.html` (moved from `extensions/.lavish/`; stale r1/r2 removed)
> **Scope:** Shipped as single deep module `src/index.ts` + `src/adapters/` + `src/core/` (grill planned `prompt-secret-guard.ts` + `lib/betterleaks.ts` — same design, new paths; see File map); no npm publish in v1

## Context

`src/adapters/tool-output-guard.ts` today scans only `tool_result` text with `betterleaks` (fail-closed). We want the `UserSubmitPrompt` equivalent in Pi: scan `event.text` on `pi.on("input")` (`src/adapters/input-guard.ts`) before the prompt enters session history/context/logs — same scanner (`src/core/scanner.ts`), mirrored posture, minimal UI. Reference pattern: `pi-jev-router` (`src/extension.ts` — `prefilter` → `input.handled` → dialog → `/route-go`).

## Goals (v1)

- Block prompts that contain secrets (per betterleaks default rules) before history.
- Alert-only UX — one dialog on hit, otherwise silent.
- Isolated, locally-installed, zero publish overhead.

## Non-goals (v1) — parked for v2

- File-ref read (`@/path` → `fs.read` + cap) — `event.text` only.
- Image OCR / `event.images` scanning.
- Footer `setStatus` / `/secret-*` commands.
- Redaction preview (betterleaks only returns exit code).
- Clipboard copy on Cancel.
- Respecting project `betterleaks.toml` / `gitleaks.toml`.
- **Mask & send** (3rd dialog option → `transform(masked)`) — see Mask parked below.
- `tool_call` content scan (`write.content` / `edit.newText` / `bash.command`) — rejected per Q13.
- Path block (`.env` / secret-path policy) — out per Q14; compose with existing extensions.

## Policy: pure-betterleaks (content block only) + Excluded features

> **Scope rule (v1):** This extension does **content block only** via betterleaks (`input.handled` + `tool_result`, `CWD=/`, `--ignore-gitleaks-allow`). Heuristic: *if betterleaks can do it via a flag, `[extend]` rule, or its Expr filters (`filter.entropy`/`filter.tokenRatio`/`filter.failsTokenEfficiency`/`confidence`/`--max-decode-depth`), prefer it over JS. If it needs a new hook, a new store/TUI/binary/LLM, or scans a non-content surface (path/sandbox/git), it belongs in a sibling or external package.* Full excluded list + 5-case multi-chunk evidence + revision log: `RESEARCH.md#appendix-2` and `secret-guard/.lavish/secret-guard-proposal-2026-09-27.html#excluded-features` (authoritative).

| ID | Feature | Status | Why excluded from this extension |
|---|---|---|---|
| EX1 | **Strict path guard** (`tool_call` for `.env/.aws/.kube/.ssh/.pem/terraform` + `cat`/`grep`/`echo $SECRET`/`cp`) | **OUT — compose, do not build** (user 2026-09-27, Q14 — was “SIBLING `secret-guard-strict`”) | Path ≠ content — betterleaks `stdin` has no `path`; `prefilter attributes["path"]` only for `dir`/`git` sources. New hook = new capability. Left to existing `cc-safety-net` / `pi-sentry strict` / `@piagent/platform`; no sibling build planned. |
| EX2 | **Mask & send / mask↔restore** (`Secret → [REDACTED:rule_id]` / `__SECRET__` loops) | **PARKED** — sibling `secret-guard-mask` if `kubectl get secret \| pbpaste` proves frequent | Block→transform changes promise; false-security on low-entropy dummies (`ghp_0123…abcd` → `exit 0` → no mask). |
| EX3 | **PII tokenization / AES store** (45 rules, `<PHONE:p_001>`, AES-256-GCM) | **OUT** — use `pi-sentinel` / `pi-data-masking` | No PII dict in 463 secret rules; would 4× LOC (1.6k). |
| EX4 | **Git LLM gate / provider-payload last-mile** | **OUT** — use `pi-secret-guard`(acarerdinc) / `pi-jev-redact` | Injection surface + history already persisted; different principals. |
| EX5 | **Live validation** (`--validation` / `validate --rule-id`) | **OUT** of hot loop (manual debug only) | Network exfil + latency on every prompt. |
| EX6 | **Beyond content** (`betterleaks:allow` honor, `@/path`, image OCR, clipboard, footer, sandbox, `dir` walk) | **OUT** — parked non-goals above or different surface | `allow` kept blocked via `--ignore-gitleaks-allow` (Q11); sandbox/runtime ≠ content scan. |

**No new file split on v1** (`AGENTS.md` — single-file + `lib/` minimal precedent for ~400 LOC). No `EXCLUDED_FEATURES.md`; lavish `Excluded features` is visual, `RESEARCH.md#appendix-2` is repo source. Extract to `PARKED.md` / `EXCLUDED.md` only if parked list grows beyond ~30 lines or a sibling ships.

## Locked decisions (14)

| # | Decision | Choice | Implication |
|---|----------|--------|-------------|
| Q1 | Extension shape | **A — Single deep module** `src/index.ts` + `src/adapters/` + `src/core/` (grill named it `prompt-secret-guard.ts`; shipped consolidated) | Independent lifecycle; delete dir to disable; one entrypoint, SDK-free core |
| Q2 | Hook | **A — `input.handled` only** | `pi.on("input") → {action:"handled"}` — prompt never enters history. `before_agent_start` not used (too late) |
| Q3 | Scan scope v1 | **A — `event.text` only** | No `fs.read`. Pasted file content still scanned if pasted; tool outputs covered by existing guard |
| Q4 | UX on hit | **B — Dialog, user chooses** | TUI: `select("Potential secret detected", ["Cancel & edit","Send anyway"])`. Cancel → `setEditorText(original)` + `handled`; Send → `continue` |
| Q5 | Fail posture | **C — Split** | TUI: fail-closed (block + actionable error). Headless/RPC/`--print`: fail-open (warn + continue) — don't wedge CI. Scanner *unavailability* is the only fail-open path that can be closed in headless: opt in with `PI_SECRET_GUARD_STRICT=1`. A *confirmed leak* still continues headless, because a dialog-less block only produces an empty stdout + exit 0 run |
| Q6 | Prefilter & budget | **A — Minimal + `--timeout 20` + head/tail windows** | Skip only: empty, slash-commands, streaming, `source≠interactive`. No tiny-skip (secrets can be 20c). Oversized prompts scan head 8 KB + tail 4 KB (`windowsForScan`, F1 fix — was head-only); `AbortSignal` respected |
| Q7 | Observability | **D — Silent, alert only** | No `setStatus` footer, no `/secret-*` commands. Only the dialog on hit |
| Q8 | Shared helper | **B — `src/core/scanner.ts`** (grill named it `lib/betterleaks.ts`) | `scan()` + `scanEnv()` + `scannerCwd()` live in SDK-free core; both adapters import it. Single scanner policy |
| Q9 | Distribution | **A — Stay local** | `~/.pi/agent/extensions/*.ts (+ lib/)` only. No `pi-package` / npm in v1 |
| Q10 | Dialog copy | **A — Two-way `select()`** | Title "Potential secret detected", body about history/model send. Cancel restores editor |
| Q11 | Allowlist | **A — Ignore allow comments** | Keep `--ignore-gitleaks-allow`. Pasted `gitleaks:allow` can't bypass; "Send anyway" is the intentional override |
| Q12 | Silent exceptions | **A — Warn once if binary missing** | One-time `session_start` `notify(..., "warning")` if `betterleaks` not found (lazy, cached via `resolveExecutable`). Otherwise silent; headless branch from Q5 respected |
| Q13 | `tool_call` content scan | **REJECTED — do not build** (2026-09-27) | `write.content` / `edit.newText` / `bash.command` not scanned pre-exec. write/edit: real vs realistic-fake indistinguishable (betterleaks flags entropy+pattern; sample secrets for docs/tests / `.env.example` look real; blocking = friction with no allowlist). bash: secret in command means history already leaked (prompt, output, or model); blocking one exec does not un-leak. Exec-time exfil prevention is a sandbox job (`heimdall-sandbox`, `cc-safety-net`), not this content guard |
| Q14 | Path block | **OUT — compose, do not build** (2026-09-27) | No `.env` / secret-path policy in this extension. Bare `cat .env` is betterleaks `exit 0` anyway (path is not value). Prefer existing `cc-safety-net` / `pi-sentry strict` / `@piagent/platform`; EX1 revised from SIBLING to OUT |

## betterleaks.toml / gitleaks.toml — not respected (by design)

**Applies to both `src/adapters/tool-output-guard.ts` and `src/adapters/input-guard.ts` (via shared `src/core/scanner.ts`).**

Evidence (`index.ts:12-26`, `betterleaks --help`):

- `SCAN_ARGS = ["stdin","--no-banner","--log-level","fatal","--timeout","20","--ignore-gitleaks-allow"]` — no `--config`.
- `CONFIG_ENV_KEYS = ["BETTERLEAKS_CONFIG","GITLEAKS_CONFIG","BETTERLEAKS_CONFIG_TOML","GITLEAKS_CONFIG_TOML"]` deleted in `scanEnv()`.
- `scannerCwd() → "/"` (or `SystemRoot` on win32) — so betterleaks discovery `(target path)/.betterleaks.toml` finds nothing. Comment: *"Keep scanner policy independent of project files"*.

Precedence `betterleaks config`: `1 --config` → `2 env var` → `3 env TOML` → `4 (target)/.betterleaks.toml` → `5 default (built-in rules)`. This guard nulls 1-4, leaving only 5.

Verified: `betterleaks config path` → `default`; no `~/.betterleaks.toml` / `~/.config/betterleaks/*`; user-level file is **not implicit** — only explicit `--config` / env. Verified no XDG user config.

**Why not respected:**

- *Weakening vector:* project `.betterleaks.toml` can `disable_rule` / `allowlist` a detector (e.g. `aws-access-key`). Honoring it lets a cloned repo silently bypass the guard for prompt `AKIA...`.
- *Wrong principal:* `input` scans *your* intent, not repo code — repo shouldn't decide whether your prompt is censored. Malicious/typo'd repo ≠ your policy.
- *Ephemeral bypass:* same as `gitleaks:allow` in pasted code — Q11 keeps it blocked; dialog is the override.

**Future opt-in (v2, not v1):** Keep v1 strict. If needed, introduce as opt-in, additive, user-owned:

1. Global default always applies.
2. User override (opt-in): ~~`~/.pi/betterleaks.toml`~~ — **not used** (per no-pollute `~/.pi` policy 2026-09-27; custom rules stay JS). If ever needed, prefer `BETTERLEAKS_CONFIG` env under `$HOME` / `~/.config/pi/` — never CWD.
3. Project override (opt-in, additive only): respect `./.betterleaks.toml` only when `ctx.isProjectTrusted()` and `PI_SECRET_GUARD_RESPECT_PROJECT_CONFIG=1`, merge mode = *allow adding `[[rules]]`, never `disable_rule` / removing defaults*. Fail closed if merge fails.
4. UI: no new commands per Q7=D, but one-time `session_start` note `"project config merged (+2 rules)"` if applied.

## Architecture

```
User types prompt
  → input hook (src/adapters/input-guard.ts)
    skip? empty / /command / streaming / source≠interactive → continue
    CERT head or partial private-key head? → CERT dialog posture (full text)
    has text → scan windows(event.text, signal) via src/core/scanner.ts (betterleaks stdin)
      windows = head 8 KB + tail 4 KB when oversized (F1 fix)
      clean → continue → agent
      leak (exit 1) → ctx.hasUI?
        no  (headless print/json) → warn + continue   (Q5 split; RPC hasUI=true so blocks)
        yes (TUI/RPC) → select(Cancel & edit / Send anyway)  (Q10)
          Send anyway → continue
          Cancel → setEditorText(original) + handled  (Q2, never in history)
  → before_agent_start → agent_start …
  → tool_result (src/adapters/tool-output-guard.ts, same src/core/scanner.ts)
      CERT → block; partial-key head (pathed or pathless sentinel, F2) → block
```

## File map (shipped tree — grill names in parentheses where renamed)

**Shipped (on disk, verified 2026-09-27; F1/F2 fixes after):**
- `src/index.ts` — single entrypoint: `session_start` (reset pending heads, warn-once if binary missing), registers both guards
- `src/core/scanner.ts` (grill: `lib/betterleaks.ts`) — `scan()`, `scanEnv()`, `scannerCwd()`, `SCAN_ARGS`, `CONFIG_ENV_KEYS`, `resolveExecutable` lazy + cached
- `src/adapters/input-guard.ts` (grill: `prompt-secret-guard.ts`) — `input` hook only, minimal prefilter, CERT + partial-key dialog posture, F1 head/tail scan windows, split fail
- `src/adapters/tool-output-guard.ts` (grill: `text-output-secret-guard/index.ts`) — `tool_result` hook, CERT block, P2a pending-head map + F2 pathless sentinel
- `src/core/policy.ts` — skip rules, `MAX_SCAN_CHARS`/`TAIL_SCAN_CHARS`, `truncateForScan` (legacy) + `windowsForScan` (F1), `decideInput`
- `src/core/pem.ts` — `PRIVATE_BEGIN/END_RE`, `CERT_BEGIN_RE`, `isPartialPrivateKey`/`isPrivateTailOnly`
- `index.ts` — auto-discovery shim re-exporting `src/index.js`

**Do NOT build (v1):** file-ref read, image scan, footer/commands, redaction preview, per-rule flags, clipboard copy, npm package, project toml respect, mask & send, `tool_call` content scan (Q13), path block (Q14).

## Mask & send — parked for v2 (user asked 2026-09-27, live test `GITHUB_TOKEN=ghp_4f8a…` → dialog OK)

- **Decision:** Keep 2-way `select(Cancel & edit / Send anyway)` → `handled`/`continue` for v1; do not add 3rd option.
- **Why not now:** needs JSON findings (`stdin --report-format json --report-path -` → parse `finding.secret` + offsets, multi-secret, middle-window gap past head+tail), adds branch + false-security (sequential `ghp_0123…abcd` is `exit 0` by filter/entropy so mask would miss it while random `ghp_4f8a…` is `exit 1` and would mask — user learns to trust redaction that misses dummies), secret still in clipboard/editor/session file, and breaks prompts that ask about the token itself. Revisit only if pasted-log workflow (e.g. `kubectl get secret -o yaml | pbpaste`) is frequent. If built later: `Dialog: Cancel & edit → handled+setEditorText / Mask & send → transform(masked) with [REDACTED-github-pat] per rule / Send anyway → continue` plus `src/core/scanner.ts:scanWithFindings()`.

## What verified

- CLI: `ghp_012345…abcd` (40 chars, contains `abcdefghijklmnopqrstuvwxyz`) → `exit 0` (global filter) — expected not-flagged. `ghp_` + 36 random alphanumeric → `exit 1` flagged. `GITHUB_TOKEN=ghp_0123…` same as bare (prefix ignored) — matches betterleaks `regex='ghp_[0-9a-zA-Z]{36}'` + filter.
- Live TUI: `GITHUB_TOKEN=ghp_4f8a9b2c…` → dialog appears (user report) — confirms `input.handled` + shared lib works.

## Security review 2026-09-27 — F1/F2 fixed, F3/F4 documented, residual deferred

External review (sandboxed: full suite + bounded betterleaks 1.8.1 fixture
checks) returned 2 Mediums + 2 Informationals. Both Mediums re-validated
against source + live scanner probes and fixed; both Informationals are
accepted documented behavior (Q5/Q6), recorded here with one wording
correction. Unverified claims are deferred, not built against.

### F1 (Medium, fixed): silent 8 KB truncation bypassed the input guard

- Cause: `truncateForScan` (`policy.ts`, `slice(0, 8192)`) fed only the head
  to betterleaks (`input-guard.ts`). A secret past offset 8192 passed with
  no dialog — the guard's stated failure mode. Reproduced live: 8192-byte
  pad + token → head-only scan `exit 0`, full/tail scan `exit 1`.
- Fix (`policy.ts`, `input-guard.ts`): `windowsForScan()` scans head (8192)
  + tail (`TAIL_SCAN_CHARS = 4096`) in parallel via `Promise.all`; either
  window hit → dialog, any unavailable window → existing fail posture.
- Residual (accepted, no longer silent): the middle (between head and tail)
  of >12 KB prompts is unscanned — a budget decision (Q6), now with the
  tail covered for the realistic padding-pushed shape.

### F2 (Medium, fixed): split/truncated PEM shim was path-gated

- Cause: every pending/partial-head check in `tool-output-guard.ts` was
  gated on `path` (file-read tools only). A pathless fragment (bash `cat`,
  truncated output) with BEGIN + key body but no END passed both the JS
  pre-check and the scanner (`begin_body_no_end → exit 0`, verified live).
  Single-fragment bypass confirmed on code + scanner evidence alone — no
  multi-event speculation needed.
- Fix (`tool-output-guard.ts`): pathless heads tracked under a
  `PATHLESS_KEY` (`"\0pathless"`) sentinel; pre-scan, post-scan, and
  resolve paths all key on `headKey = path ?? PATHLESS_KEY`. Fail-closed
  posture preserved; reset per session as before.
- Parity (`input-guard.ts`): prompts containing `isPartialPrivateKey(text)`
  (BEGIN without END) now get the CERT dialog posture on the full text
  (before the F1 windows), headless warns + continues. betterleaks needs
  BEGIN+END in one fragment, so a truncated pasted key otherwise passes.
- False-positive note (accepted): a bare header line in docs/examples now
  blocks (`tool_result`) / dialogs (`input`) — the safe direction for a
  secret guard; "Send anyway" remains the intentional override.

### F3 (Informational, accepted): non-interactive + streaming prompts unscanned

- `policy.ts` skips `source !== "interactive"` and any `streamingBehavior`
  (docs: `source` ∈ {interactive, rpc, extension}, `streamingBehavior` ∈
  {steer, followUp, undefined}). Deliberate per Q6 — the
  "block before history" guarantee holds for typed TUI input only.
- Accepted residual, restated 2026-09: the `streamingBehavior` skip also
  applies in the TUI, so a secret pasted as a steer/followUp is unscanned
  in the one mode that otherwise fails closed. Left as-is (Q1 decision):
  scanning there costs a betterleaks spawn on a keystroke-sensitive path
  and the gap needs mid-turn pasting.

### F4 (Informational, accepted with correction): headless warnings

- Correction: RPC mode has `hasUI = true` (`extensions.md`, `rpc.md` —
  `notify` works fire-and-forget via `extension_ui_request`), so the input
  guard's headless warn branch and the tool-output guard's fail-closed
  block both function in RPC. Silent loss is print (`-p`) / json mode
  only, where UI methods are no-ops. The tool-output guard's
  `unavailable && !hasUI → return` stays silent by design (matches the
  fail-open-in-headless posture of Q5).
- Fixed: `core/notify.ts` routes every warning to stderr when `hasUI` is
  false, so print/json runs are no longer silently fail-open. The
  tool-output guard's unavailable headless path now warns too (it did
  not). `PI_SECRET_GUARD_STRICT=1` switches the unavailable path to
  fail-closed in every mode; the exit code remains the host's, so CI must
  assert on stderr.

### F6 (High, fixed 2026-09-30): window aggregation let "unavailable" outrank a confirmed leak

- `input-guard.ts` folded the per-window results with a nested ternary that
  tested `unavailable` **first**. Windows scan in separate processes, so a
  window set can be mixed: one window reports a leak, another returns a
  non-0/1 exit (`--timeout 20` hit, spawn error). The fold then produced
  `{unavailable: true}` for the whole prompt, discarding the leak.
- **Impact:** TUI withheld with the "install betterleaks" message instead of
  offering the dialog; headless without `PI_SECRET_GUARD_STRICT` **failed a
  confirmed secret open** — the same posture F4 closed, reachable again.
- **Fixed:** leak now outranks unavailable. Test:
  `__tests__/window-precedence.test.ts` drives a real temp-dir scanner script
  that decides by stdin content (deterministic, no race), producing a mixed
  window set; verified to fail against the old precedence.
- **Why it survived:** the rule was a nested ternary inside an adapter, not a
  named policy, and no test could express a mixed set — every unavailable
  test made *all* windows unavailable. Both are candidate-1 arguments
  (aggregate the windows in core, own the verdict in one place).
- **Also noted, not fixed — accepted fail-safe:** `partialPrivateKeyPaths` only
  grows. A path whose tail never arrives keeps its entry until the next session
  start, so a later read of that path stays withheld (the deferred "stale-head
  lifecycle" from T1/T2, now with a concrete trigger). Reviewed 2026-09-30 and
  deliberately left alone: the failure mode is fail-safe — the guard withholds
  rather than leaks — the cost is that the agent cannot re-read one file until
  `/reload`, and expiring the head would make the guard *less* strict on a
  security path to buy a rare convenience with an existing cheap recovery.
  Revisit only if it shows up as a real workflow problem.

### F5 (Informational, accepted): user `!` / `!!` output never scanned

- `!` / `!!` are user-entered shell commands, not tool calls. They flow
  `handleBashCommand` → `session.executeBash` → `recordBashResult`, appending
  a `BashExecutionMessage` (role `bashExecution`) — "not an LLM tool result"
  (`docs/message-types.md`). So neither guard fires: no `tool_result`, and
  no `input` (that hook sees typed prompt text only). `executeBash` emits
  only `bash_execution_update`, a session stream event, not an extension
  hook. `emitUserBash` is called from `interactive-mode.js:5694` and
  `rpc-mode.js:440` only — print/`-p` and json mode never fire it.
- **Exposure:** `!` output enters model context unscanned; `!!` output is
  excluded from context but still persisted to the session file
  (`recordBashResult` appends unconditionally; `excludeFromContext` only
  gates model context). TUI renders it either way.
- **Not built — accepted.** Per T2/Q13: a user typing `! gh auth token` is a
  deliberate act, not an accident; this guard's threat model is model
  leakage and accidental paste, and the user already holds full shell
  access. Blocking a self-chosen command is friction with no security gain,
  and a false-positive dialog trains "send anyway".
- **Implementation cost asymmetry** (why the cheap fix is not an option):
  returning `{ operations }` from a `user_bash` handler is ~15 lines but
  worthless — `executeBash` streams via `onChunk` to the TUI *before* any
  result exists (`agent-session.js:3017`, `interactive-mode.js:5742`), so raw
  output is already on screen and later recorded. Only returning
  `{ result }` is correct, and that makes the extension responsible for
  `shellCommandPrefix` + cwd, `BashResult` construction
  (`output`/`exitCode`/`cancelled`/`truncated`/`fullOutputPath`), live
  streaming (lost for all `!`), and abort handling — interposition on every
  user shell command. SDK does export the pieces (`createLocalBashOperations`,
  `BashOperations`, `executeBashWithOperations`), so it is buildable, just not
  cheap. Violates the `plan.md` scope rule (new hook + non-content surface ⇒
  sibling/external package).
- **If revisited:** command/path policy belongs to a compose-don't-build
  neighbor (Q14/EX1: `cc-safety-net` / `pi-sentry strict` /
  `@piagent/platform`) — note **none is currently installed**, so EX1's
  "compose" recommendation is presently unfulfilled. Do not grow this module
  for it. Open question, unmeasured: whether any real `!` output in session
  history actually contained a secret (history shows 104 invocations — 23 to
  model, 81 hidden; 19 cloud/k8s CLI, 19 `echo` with expansion, 4 env dumps —
  but outputs were deliberately not scanned).

### Deferred (unverified — residual, no speculative build)

- Whether pi ever re-emits one tool call as multiple `tool_result` events
  (source shows one hook run per tool completion at
  `dist/core/agent-session.js:246`; multi-event reachability unattested).
- Live reproduction of chunked pathless `cat` splits end-to-end (F2's fix
  does not depend on it — the single-fragment bypass was sufficient).
- Full `gitleaks:allow` matrix rerun (flag is passed unconditionally;
  covered by existing policy tests).

## Lifecycle research 2026-09-27 (T1–T3) — outcome

- **T1 `tool_call` contract validated** (input shapes, `isToolCallEventType` narrowing, `{block,reason}` first-wins, throw = fail-safe block, `terminate` unanimity, parallel sibling-invisibility) — **rejected per Q13** (friction without new protection for this threat model).
- **T2 bypasses mapped:** `!`/`!!` never fires `input` (separate `user_bash` event; `policy.ts` skips `!` anyway). `/skill:`/`/template`/`@` expansion plus `rpc`/`extension`/`steer`/`followUp` skips land post-`input` in `before_agent_start.prompt` ("after expansion" — notify-only, **no veto**: returns `{message?, systemPrompt?}` only). `user_bash` block rejected per Q13 rationale (own `!` commands with test tokens should not be gated) — notify-only at most, or skip entirely (**→ F5**, accepted residual). `before_agent_start` notify-only shim proposed, not yet approved (would qualify Q2 `input.handled` only).
- **T3 delta: nil on the 11 repos** (`git log --since=09-27` empty, HEADs match). New neighbors are `tool_call`-side / supply-side (`cc-safety-net`, `@piagent/platform`, `pi-creel`, 1Password/env brokers, `pi-enclave`) — sibling/compose material, none mirrors `input.handled`+betterleaks+CWD-null. **Upstream correction:** brief URL `github.com/superhawk610/betterleaks` resolves to not-found; real upstream is `github.com/betterleaks/betterleaks`, still v1.8.1, no new stdin flags. `src/index.ts` install hint cites the dead URL — fix pending.
- **ML (T4) dropped by user 2026-09-27:** unverified numbers (no live fetch), owns training/eval burden; compose `pi-jev-redact` for payload last-mile instead of building.

## OCR rounds 2026-09-28 (R1–R3) — simplification + review + fixes

Three `ocr scan` rounds over `src/` (10→11 files), each verified with
`bun test` (unmodified unless noted) + `bun build`:

- **R1 (7 findings: 2 high, 5 medium)** — all fixed: tail-only check
  de-gated from pathless-only (`tool-output-guard.ts`); pending-head
  counter incremented before the pending branch (true positive, verified
  by trace); `child.kill()` on stdin error (`scanner.ts`); order-aware
  PEM pairing with label matching + fail-closed cut markers
  (`pem.ts`, 9/9 probes); unavailable-scanner message no longer nudges
  toward disabling the guard (`input-guard.ts` ×2). The head+tail middle
  gap is the accepted Q6 budget residual, not a new bug.
- **R2 (3 findings: 2 medium, 1 low-dropped)** — both fixed: exact-label
  END matching (`/^[\\w -]*PRIVATE[ \\t]+KEY$/i`, malformed
  `END … EXTRA` no longer closes); betterleaks misses no longer cached
  (mid-session install recovers). Nested-ternary dropped (style,
  precedence covered by tests).
- **R3 (5 findings: 1 high, 4 medium)** — high fixed: post-scan re-check
  snapshots `pendingAtStart` before `await scan()`, so an in-flight
  clean result can't consume a later head's END; regression test added
  (gate-script harness, 30/30 green — the one sanctioned test addition).
  The 4 mediums are conscious deferrals: env allowlist (threat model
  needs a hostile local binary — already game over), middle gap (R1
  decision, would N× spawns), stale-head lifecycle (failure mode is
  over-blocking, resets per session), `PRIV` substring (false positive
  is fail-closed; claimed false negative is a 4-char window).
- Also in this window: extracted `adapters/betterleaks-bin.ts` (was
  duplicated in both guards), `confirmSecretDialog` helper (was tripled),
  removed dead `truncateForScan`/`SCAN_ARGS`, used tested
  `isPrivateTailOnly`; antislop comment pass (comments only, code
  untouched). Suite: 30 pass / 0 fail, 78 expects.

## OCR round 2026-09-30 (R4) — pre-merge review of the initial import

`ocr scan` over the full tree (14 files) ahead of branching `main`. Every
finding was re-read against the code before acting; 5 of 9 did not survive
that check, and the 2 that became fixes are the same invariant R3 established,
extended to the paths R3 did not cover.

- **Fixed — fail-open skipped the R3 pending-head recheck.** R3 taught the
  `result.clean` path to re-read `partialPrivateKeyPaths` after `await scan()`
  ("a head registered while this scan awaited belongs to another read"). The
  two headless non-strict fail-open returns did not: a same-path head
  registered mid-scan let its own tail through, and the counter was spent
  without the head being seen. Both now withhold without resolving — the
  counter is not that result's to spend (`tool-output-guard.ts`). The
  `result.unavailable` branch is the reachable one; the `catch` branch is
  defensive only, since `getBin()` runs before the await and cannot have
  raced. Regression test: gated child exiting 2, released after a concurrent
  head lands (57 pass, was 56).
- **Fixed — strict warnings named a source that may not be it.** Both
  `session_start` and the input guard's withhold message claimed
  `PI_SECRET_GUARD_STRICT` is set, but `strict` can arrive via `opts.strict`;
  with `opts.strict: true` the message credited an env var the user never
  set. Both now name the posture ("strict mode is enabled"). `strict.test.ts`
  was asserting the env-var name for an `opts.strict` handler — it was pinning
  the misattribution; it now asserts the posture *and* that the env var is
  absent.
- **Deferred (accepted, unchanged): same-path unrelated END consumes a
  pending head.** A complete key on the same path resolves a head that
  belonged to another read. The suggested fix (`hasPrivateEnd && !hasPrivateBegin`)
  keeps the head pending, which is the stale-head lifecycle already declined
  at F6 — trading strictness for convenience on a security path. Stands as an
  accepted residual, not a new bug.
- **Rejected — 3 findings had no effect.** `ctx.ui.setEditorText` in headless
  cannot throw: Pi binds `noOpUIContext` (`runner.js`), so the "high" rating
  was wrong. `isPrivateTailOnly` misclassifies a truncated-BEGIN-plus-END chunk,
  but its only call site blocks on both outcomes. A `-----BEGIN RSA ` prefix
  without `PRIV` is skipped by `hasUnmatchedPrivateBegin`, but the next chunk
  carries the full BEGIN and is still caught. Nested ternary in the window
  aggregation: style, precedence already covered by tests (R2 dropped it too).
- **Stale note corrected:** T3's "`src/index.ts` install hint cites the dead
  URL — fix pending" no longer holds; `INSTALL_HINT` already points at
  `github.com/betterleaks/betterleaks`.
- **Repo shape, for whoever picks this up:** standalone git repo, **no remote by
  decision** (2026-09-30, user), and `~/.pi/agent/extensions` is not itself a
  repo. `main` is therefore the only copy of this history on this disk — no
  upstream, no off-machine backup. That is the accepted trade for keeping the
  extension unpublished; revisit only if a machine-level backup or a private
  remote is ever wanted. Loaded via `loader.js` subdirectory+`package.json#pi`
  rule; the root `index.ts` shim is never reached (the manifest wins), so its
  "Pi loads this shim" comment was wrong (corrected).

## Next steps (before calling done)

1. ~~`/reload` to hot-load~~ — done 2026-09-27 (F1 `windowsForScan` + F2 `PATHLESS_KEY` confirmed on disk post-reload).
2. TUI smoke — partial: ✅ Test 1 (F1 oversized paste → dialog) PASS live; ✅ Test 3 (F2 pathless `base64 -d … | head -c 200` → withheld) PASS live; ⬜ Test 2 (F2 partial-key prompt paste → dialog) pending-optional (unit-green). Still open: clean-prompt silence + `Send anyway` continue path.
3. ~~Scratch cleanup (`/tmp/bl*.mjs`, `/tmp/check_leak.mjs`)~~ — verified absent 2026-09-27, nothing to do.
4. ~~Commit (when you say so)~~ — done 2026-09-30. `main` created at the import tip and adopted as the trunk name; `chore/initial-import` retired (never diverged, so this was a label change, not a merge). No remote, by decision — see the R4 repo-shape note.
5. ~~R4 findings~~ — fixed 2026-09-30 (fail-open pending-head recheck, strict-message attribution); 3 rejected as no-ops, same-path END left as an accepted residual. See OCR round 2026-09-30.

## References

- `AGENTS.md` — single-file `~/.pi/agent/extensions/*.ts`, helpers in `lib/`, `resolve-bin.ts`/`prompt-cache.ts` conventions; `session_start` binary check + warning.
- `src/adapters/tool-output-guard.ts` + `src/core/scanner.ts` — current scanner policy (source of truth).
- `pi-jev-router` (`src/extension.ts`, `src/prefilter.ts`, `src/state.ts`, `src/policy.ts`) — proven `input` + prefilter + dialog pattern; ~45% prefilter skip rate.
- `betterleaks --help` / `betterleaks config path|show` — config precedence & default verification.
- Lavish grill artifacts (in `secret-guard/.lavish/`; r1/r2 stale drafts removed): `prompt-secret-grill-r3-shared.html` (shared understanding + approval), `secret-guard-architecture-r3-shared.html` (output-guard design), `secret-guard-proposal-2026-09-27.html` (research + proposal + grill).

# Secret-Guard Research — 11 Pi Secret Extensions (2026-09-27)

> **Scope:** `https://pi.dev/packages?name=secret` (45/5377) → 11 sampled → `git clone --depth 1` to `/tmp/pi-secret-reviews`  
> **Invariant:** No `pi install` — `~/.pi/agent/settings.json` + `pi.lock` untouched. Clean with `rm -rf /tmp/pi-secret-reviews`.  
> **Local reference:** `~/.pi/agent/extensions/secret-guard` — `src/index.ts` + `adapters/input-guard.ts` (`pi.on("input")->handled` pre-history) + `adapters/tool-output-guard.ts` (`tool_result` block) sharing `core/scanner.ts` (`betterleaks stdin --ignore-gitleaks-allow`) + `core/policy.ts` (skip `/`/`!`/non-interactive, 8 KB truncate, TUI `select(Cancel & edit/Send anyway)` / headless warn+continue). Plan in `plan.md`.

## Methodology

```bash
mkdir -p /tmp/pi-secret-reviews && cd /tmp/pi-secret-reviews
for r in \
  https://github.com/spences10/my-pi.git \
  https://github.com/steimerbyte/pi-redact-all.git \
  https://github.com/BubbatheVTOG/pi-jev-redact.git \
  https://github.com/BubbatheVTOG/pi-redact.git \
  https://github.com/kirang89/pi-sentry.git \
  https://github.com/nicknisi/pi-extensions.git \
  https://github.com/Ayagikei/pi-secret-mask.git \
  https://github.com/fanchaozz/pi-sentinel.git \
  https://github.com/casualjim/pi-mimir.git \
  https://github.com/acarerdinc/pi-secret-guard.git \
  https://github.com/Sevten/pi-data-masking.git \
  https://github.com/MasuRii/pi-sensitive-guard.git; do
  git clone --depth 1 "$r"
done
```

Each repo read via `grep -n "pi\.on\|hook"` + `cat src/index.ts` + README. Subagents cross-checked in parallel (pueue:18-21).

## Local reference — what makes secret-guard different

| Property | secret-guard | Others |
|---|---|---|
| Engine | `betterleaks` binary `stdin --no-banner --log-level fatal --timeout 20 --ignore-gitleaks-allow` (`core/scanner.ts:12`) — 500+ rules, filter/entropy correct | JS regex (20-30 patterns) |
| Entry point | `pi.on("input") -> {handled}+setEditorText` **before** `session.jsonl` append (`adapters/input-guard.ts:28`) | `tool_result` / `context` / `before_provider_request` — after history |
| History guarantee | Secret never enters history (TUI `handled`, headless `warn+continue` split `core/policy.ts:28`, warnings to stderr via `core/notify.ts`) | `transform` rewrites history but original in event; `before_provider_request` leaves history plaintext by design |
| Project config | `scannerCwd()="/"`, `scanEnv()` deletes `BETTERLEAKS_CONFIG/GITLEAKS_CONFIG*` — project `.betterleaks.toml` null-routed (`plan.md:Q11`, `core/scanner.ts:20,46`) | Honor trusted `.pi/*.json` or ignore entirely, but never null CWD |
| Cert handling | None yet | `pi-redact-all` adds X.509 PEM+DER + multi-chunk `partialPrivateKeyPaths` |
| File policy | None | `pi-sentry` / `pi-sensitive-guard` block `.env/.aws/.kube/.ssh` + `cat .env` / `echo $SECRET` / `cp .env` |

Sequential `ghp_012345…abcd` → `betterleaks exit 0` (filtered, expected) but naive regex would flag — engine matters.

## Hook topology

```
User prompt
  → input (secret-guard: handled before history) ─┐
  → input transform (pi-redact-all, pi-sentry)     │ pre-agent
  ─────────────────────────────────────────────────┤
  → before_agent_start / before_provider_request   │ pre-transport (pi-jev-redact, pi-data-masking)
  → tool_call (block bash/read/edit, pi-sentry,    │ pre-tool
     sensitive-guard, heimdall sandbox)            │
  → tool_result (redact/mask, pi-redact*,          │ post-tool
     pi-secret-mask, pi-sentinel, pi-data-masking) │
  → context / message_end (pi-redact,              │ post-tool
     pi-sentry, pi-sentinel, pi-data-masking)      │
  → git commit/push diff (pi-secret-guard)         │ git only
```

Only `input.handled` prevents `session.jsonl` persistence.

## 11-way comparison

| # | Package | dl/mo | Entry | Hook(s) | Engine | Strategy | History | Project config |
|---|---|---|---|---|---|---|---|
| 1 | `@spences10/pi-redact` | 2.4k | `my-pi/packages/pi-redact/src/index.ts:355 context,376 tool_result` | `context`+`tool_result` | 26 regex (GH `gh[pousr]_`, JWT, AWS `AKIA`, Slack, Google, PEM, SSH `Host/User/IdentityFile`) | Redact `[REDACTED:GitHub Token]` w/ 4-char prefix | Already in history (`tool_result` after append; README notes `!` output persisted before filter) | none |
| 2 | `pi-redact-all` | 665 | `pi-redact-all/src/index.ts:67 tool_result,111 tool_call,136 input` | `tool_result`+`tool_call`+`input->{transform}` | Same + X.509 PEM+DER, multi-chunk PEM (`partialPrivateKeyPaths:75`), entropy layer `shannon>=4.5`, 111 tests, 79× faster | Redact + Block (`blockMode` gated) + Transform (`hooks/user-input.ts:44`) | `transform` rewrites but event logged; `tool_result` after history; `isWriteTool()` correctly exempts `write/edit` | `~/.pi/agent/pi-redact-all.json` |
| 3 | `pi-jev-redact` `pi-redact` | 296/173 | `pi-jev-redact/src/index.ts:92 before_provider_request` | `before_provider_request` | Literals+env values+bounded regex, `threshold 1-10` (`PII>=7, network>=9`), `safe-regex2` | Redact `<-REDACTED->` (recursive `payload.ts:31 visit()`, preserves `Authorization`, skips `data:image`) | History retains plaintext by design (`README:173`); `confirmIntent` fingerprint dialog + `DecisionStore` SHA256 + `SessionLogger` | Global `~/.pi/agent/pi-redact.json` → trusted `.pi/pi-redact.json`, `blocked:true` on invalid |
| 4 | `@kiranpg/pi-sentry` | 225 | `pi-sentry/extensions/sentry.ts:797 session_start,804 input,806 tool_call,808 tool_result` | `input{transform}`+`tool_call`+`tool_result`+`user_bash`+`message_end` | 22 regex + 18 file pats (`.env/.aws/.kube/.ssh/terraform/.pem`) + `bashSecretDumpCommands` (`env|printenv|gh auth token|kubectl --raw`) + `echo $SECRET` | `strict`→Block file/bash/grep/tool input; else Redact `[REDACTED]`; `/sentry strict|redact-only|off` | `transform` (not `handled`) | `~/.pi/agent/pi-sentry.json` `{allowPaths,blockPaths}` — global only |
| 5 | `@nicknisi/pi-cloak` | 175 | `pi-extensions/packages/cloak/index.ts:364 tool_result` | `tool_result` on `read` only | User-supplied `{filePattern,cloakPattern,replace}` per glob, no built-ins | Mask `S********` | Only `read` | `~/.pi/agent/cloak.json` |
| 6 | `pi-secret-mask` | 158 | `pi-secret-mask/src/mask-engine.ts:186 PLACEHOLDER_RE` | `before_provider_request(mask)`+`tool_call(unmask)`+`tool_result(mask)` | `.env*` (`parseDotenv`) + 7 toggles (openai/github/google/aws/jwt/pem/base64) + custom regex; `__SECRET_NAME__` length-desc alternation | Mask↔Restore loop (`MaskMap.mask/unmask`, `maskDeep`) | Masked at payload, `__SECRET__` visible in history; `.env` secrets persisted `0600` | `.env` exclude, `config.json` |
| 7 | `@fanchaozz/pi-sentinel` | 160 | `pi-sentinel/core/* (1641 LOC) + detectors/*` | `input{transform}`+`tool_call`+`tool_result`+`message_end`+`context` | 45 rules: PII (phone/ID/bank) + creds + 29 vendor; `PolicyEngine` `allow/tokenize/redact/derive` + `derive mask(3:4)` | Tokenize `<TYPE:p_001>` + zero-plaintext `RedactChannel` (AES-256-GCM `~/.pi/sentinel/store/<sid>.jsonl`) | Zero-plaintext (history re-filtered, `thinking` too) | `~/.pi/sentinel/config.json` + 3-panel TUI |
| 8 | `pi-sensitive-guard` | 113 | `pi-sensitive-guard/src/index.ts:556 tool_call,844 tool_result` | `tool_call(block)`+`tool_result(redact)` | Regex Vault/Doppler/1Password/Stripe/SendGrid + file guards `.env/creds/docker/keychain` + `cp/mv/install` copy detection | Block file/shell/git + Redact read | `tool_result` after history | `pi-sensitive-guard.json` |
| 9 | `@sevten/pi-data-masking` | 1.4k | `pi-data-masking/index.ts:195 9 hooks (context, before_provider_request, tool_call, message_end, session_tree)` | `context`+`before_provider_request`+`tool_call`+`message_end` | Literal/env/regex/preset, HMAC-SHA256 per-conversation realistic placeholders (preserve class/prefix/IP octets) | Realistic mask + restore, cached, `/masking` + `/masking-history` | Model sees placeholder; auditable per-version | Global `~/.pi/agent/pi-data-masking/masking.config.json` → project |
| 10 | `@casualjim/pi-heimdall` | 1.3k | `pi-mimir/packages/heimdall/extensions/heimdall.ts:72` (7 guards) | `tool_call`+`registerTool(bash→heimdall-sandbox)` | `heimdall-sandbox` native binary + regex | Block/sandbox + Redact | Pre-exec block | 3-level merge |
| 11 | `pi-secret-guard` (acarerdinc) | 183 | `pi-secret-guard/extensions/index.ts:183 tool_call(bash git)` | `tool_call` on `git commit/push` only | 30 regex → hard block else **LLM reviews diff** (hash 5m TTL `.git/pi-secret-guard/review-*.json`, truncate 30 KB) | Block git | Only git diff | none |

No package mirrors secret-guard's `input.handled` + `betterleaks` + CWD-nulling triple.

## Borrow vs don't borrow — pure-betterleaks policy (2026-09-27)

> **Policy:** Keep this extension pure betterleaks — content block only (`input.handled` + `tool_result`, `CWD=/`, `--ignore-gitleaks-allow`). If betterleaks can do it via a flag, `[extend]` rule, or its Expr filters (`filter.entropy`/`filter.tokenRatio`/`filter.failsTokenEfficiency`/`confidence`/`--max-decode-depth`), prefer that over JS. If it needs a new hook, a new store/TUI/binary/LLM, or scans a non-content surface (path/sandbox/git), it belongs in a sibling or external package. See Appendix 2.

**Add to this extension (pure betterleaks + true-gap shims):**
- **P2a multi-chunk PEM continuation** (`Set<path>`, +~30 LOC) + **P2b `BEGIN CERTIFICATE`** (JS regex, +~10 LOC, no global config file) — betterleaks `private-key` needs `BEGIN`+`END` same fragment; `CERT` has no rule at all. Same hook, same block posture. (Borrow pattern from `pi-redact-all:75 partialPrivateKeyPaths`.)
- **P8 confidence dial** (`--confidence medium` / `--disable-rule generic-api-key` via `confidenceThreshold` in `~/.pi/agent/secret-guard.json`, +~15 LOC) — native flag, no new hook.

**Park as sibling (beyond betterleaks content scan):**
- **P1 strict path guard** (`tool_call` for `.env/.aws/.kube/.ssh/.pem/terraform` + `cat .env` / `echo $SECRET` / `cp .env`) — path ≠ content; betterleaks `stdin` has no `path` attribute (`prefilter attributes["path"]` only for `dir`/`git` sources). Belongs in `secret-guard-strict`. Until then, compose with `pi-sentry strict` / `pi-sensitive-guard strict`.
- **P3 mask & send** (3rd dialog `Mask & send` → `[REDACTED:rule_id]` via `Finding.Secret` JSON) — promise flips block→transform; false-security on low-entropy dummies (`ghp_0123…abcd` → `exit 0` → no finding → no mask). Sibling `secret-guard-mask` with `scanWithFindings()` if `kubectl get secret | pbpaste` workflow proves frequent.

**Don't borrow:**
- LLM diff review (prompt-injection surface + cost + latency) — `pi-secret-guard`(acarerdinc).
- PII tokenization / AES store / derived display (+1.6k LOC, 12 modules) — `pi-sentinel` / `pi-data-masking`.
- Provider-payload-only redaction as replacement (`before_provider_request`) — history already leaked; `pi-jev-redact` if needed as last-mile.

## Appendix — Betterleaks deep dive (maximal leverage)

> **Repo cloned:** `/tmp/pi-secret-reviews/betterleaks` (`main`, `--depth 1`, 7.9 MB, 463 Go files)  
> **Sources:** `README.md` + `docs/config.md` (19 KB) + `docs/scanning.md` (23 KB) + `config/betterleaks.toml` (547 KB, 463 `[[rules]]`) + `report/finding.go` + `config/config.go` + live `betterleaks --help` / `stdin --help` / `config show` / `validate --list`

### Config model

```toml
title = "betterleaks config"
minVersion = "v8.25.0"   # gitleaks compat
betterleaksMinVersion = "v1.8.0"
prefilter = '''matchesAny(attributes["path"], [`...`])'''  # before regex, attributes only
filter    = '''matchesAny(finding["secret"], [`...`]) || containsAny(...)'''  # after match, finding+attributes
[[rules]]
id = "generic-api-key"  # 463 total
regex = '''(?i)(?:access|api|...)...([\w.=-]{10,150}|[a-z0-9][a-z0-9+/]{11,}={0,3})'''
keywords = ["access","api","auth","key",...]  # Aho-Corasick pre-screen
confidence = "low"  # low|medium|high — generic low, high for e.g. openai-api-key, private-key
filter = '''filter.entropy(finding["secret"]) <= 3.5 || filter.failsTokenEfficiency(...) || matchesAny(...)'''
validate = '''http.get("https://api.github.com/...", {"Authorization": "token "+finding["secret"]}) ...'''  # live API, async, opt-in --validation
components = [{id="account-id", within="5L"}, {id="session-token", optional=true, within="-2L,+4C"}]
```

Precedence: `1 --config` → `2 BETTERLEAKS_CONFIG / GITLEAKS_CONFIG` → `3 BETTERLEAKS_CONFIG_TOML` → `4 (target)/.betterleaks.toml` → `5 default` (`DefaultConfig` embed). Secret-guard nulls 1–4 (`SCAN_ARGS` has no `--config`, `scanEnv()` deletes the two env pairs, `scannerCwd()="/"` makes discovery find nothing), leaving only 5.

`[extend]` (`config.go:32,605`) can inherit: `[extend] path="/…/custom.toml"` or `useDefault=true`; depth capped at 2. Not used — and per no-pollute `~/.pi` policy (2026-09-27) will stay unused; custom rules stay JS.

### Core engine facts (what scans `stdin` actually does)

| Capability | What `betterleaks` already does | Secret-guard uses it? | Untapped opportunity |
|---|---|---|---|
| **463 rules** (`betterleaks.toml:79–11000`) — every vendor + generic patterns; `keywords` Aho-Corasick pre-screen + `re2` | Full default set | ✅ via `stdin` default | — |
| **Filter Expr** (`filter.entropy`, `filter.tokenRatio`, `filter.failsTokenEfficiency`, `filter.matchesAny/containsAny/findMatch`, `filter.setConfidence`) per rule + global `filter` | Entropy/token-ratio kills low-entropy & readable-text FPs; generic-api-key sets `low`→`medium` via `filter.setConfidence` | ✅ implicitly (default filters active) | Could surface as `--confidence medium` flag to quiet prompt-block noise (see P8) |
| **Confidence levels** (`low/medium/high` per rule, `--confidence low|medium|high` flag) | `generic-api-key` low, `private-key`/`openai-api-key` high; `--confidence` drops lower tiers | ❌ currently no flag (all tiers) | Add opt-in `--confidence medium` to reduce false blocks on generic keys in chat |
| **`--max-decode-depth 5` (default)** / `--max-archive-depth 8` | Recursive base64/hex/UTF decode before scanning — encoded secrets caught without extra code | ✅ default active, so base64 `ghp_…` already detected | No custom b64 handling needed — pi-secret-mask style b64 is free |
| **`--report-format json --report-path -`** (`report/json.go`, `report/finding.go: Finding{RuleID, Secret, Match, Start/EndLine/Column, MatchContext, CaptureGroups, ComponentSets}`) | Exit code only today (`core/scanner.ts:70 code===0`) | ❌ exit-code only | Foundation for precise Mask & send: parse `Finding.Secret` + offsets instead of blind regex (revises P3) |
| **`--redact[=0..100]`** (`report/finding.go: Redact(percent)`) | Redacts `Secret/Match/MatchContext/CaptureGroups` in output | ❌ not needed (block, not log) | Useful only if findings are ever logged previewed |
| **`--enable-rule / --disable-rule / --isolate-rule`** | Per-rule allowlist without editing TOML | ❌ | Cheaper than custom TOML for disabling noisy rules (e.g. generic-api-key) |
| **`--validate` / `validate --rule-id`** + `betterleaks validate --list` (80+ rules with live validators: `http.get/post`, `aws.validate`, `gcp.validate`, `azure.*`, `base64.*`, `strings.obfuscate`, `env.get`) | Async HTTP validation, RPS & max-request throttled (`--validation-rps`, `--validation-max-requests`) | ❌ (network + latency, not for pre-history block) | Not for prompt guard — latency + exfiltration to provider APIs; only relevant as offline `validate` debugging aid |
| **`private-key` rule** (`id="private-key"` `regex='''(?i)-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----[\s\S-]{64,}?KEY(?: BLOCK)?-----'''` confidence high) | Needs `BEGIN` and `END` in **same fragment** (`[\s\S-]{64,}?`) | ✅ via default | Chunked `read` with only `BEGIN` and no `END` will **not** fire — still needs JS `partialPrivateKeyPaths` shim (P2a). `BEGIN CERTIFICATE` has **no rule at all** — also needs JS or custom rule (P2b) |
| **Multiprocessor rules** (`components = [{id, within="5L/-2L,+4C"}]`, `within` grammar `5L`, `100C`, `-2L,+4C`) | Multipart creds (e.g. `aws-secret-access-key` + `aws-access-key-id`) must co-occur within window | ✅ implicitly | Not needed for prompt guard (single-fragment stdin) |

### What still needs JS vs what betterleaks already covers

- **Still needs JS:**
  - Multi-chunk private-key continuation (`Set<string>` path memory) — betterleaks `private-key` requires both `BEGIN`/`END` in one fragment, so split reads slip.
  - `BEGIN CERTIFICATE` (X.509) — no rule exists; add JS regex alongside (no global config file per no-pollute `~/.pi` policy).
  - Path-based blocks (`.env/.aws/.kube/.ssh`, `cat .env`, `echo $SECRET`, `cp .env`) — betterleaks scans **content**, not tool paths; path policy is a separate `tool_call` concern.
  - Mask & send offsets — betterleaks *can* supply them (`Finding.Secret` + JSON), but the dialog + placeholder policy is still UX/architecture on our side.
- **Already covered (no extra code):**
  - Encoded/base64 secrets — `--max-decode-depth 5` handles it.
  - Entropy/token-efficiency false positives — built-in filters.
  - Confidence noise control — `--confidence` flag (if we wire it).
  - Verbose/live validation — intentionally not for latency-sensitive pre-history block.

### Revised proposal after this audit

- **P2 (certs + multi-chunk) stays “add to this extension” — but split:** P2a (multi-chunk Set) unavoidable JS; P2b (CERTIFICATE) is JS regex (no global config file per no-pollute `~/.pi` policy).
- **P1 (strict path guard) revised → sibling** (per pure-betterleaks policy): path ≠ content — betterleaks `stdin` has no `path`, so `tool_call` belongs in `secret-guard-strict`. Previously “add opt-in `strict=false` in this extension” — moved out; see Appendix 2 EX1.
- **P3 (Mask & send) feasibility improves:** betterleaks JSON gives exact `Secret` extraction, so we no longer need to re-derive regex for masking — `scanWithFindings(): Finding[]` can drive `finding.Secret → [REDACTED:rule_id]`. Still park as sibling or behind heavy opt-in due to false-security (low-entropy sequential `ghp_…` correctly `exit 0` → no finding → no mask, while random passes).
- **New P8 (confidence tuning) viable, low-cost:** threading `--confidence medium` (or `--disable-rule generic-api-key` / `--isolate-rule private-key,github-pat,...`) through `SCAN_ARGS` would let noisy prompt contexts dial down low-confidence generic hits without forking TOML. Additive, small, belongs as a flag on this extension if noise proves real.
- **Validate not for guard path.** `betterleaks validate` stays a manual debug tool (`printf $TOKEN | betterleaks validate --rule-id github-pat`), not part of the prompt hot loop.

Detailed before/after scoring and architecture delta in `./.lavish/secret-guard-proposal-2026-09-27.html` (revised).

## Appendix 2 — Excluded features (pure-betterleaks policy)

> **Policy:** Keep this extension pure betterleaks — content block only. If betterleaks can do it via a flag, `[extend]` rule, or its Expr filters, prefer it; else it belongs in a sibling or external package. Copied from `./.lavish/secret-guard-proposal-2026-09-27.html#excluded-features` (visual source; moved from `extensions/.lavish/` with stale r1/r2 removed); this is the repo source. Lavish is authoritative for layout/diagrams; markdown is authoritative for grep/traceability.

### Revision note (what changed)

- **P1 strict path guard:** was “ADD OPT-IN in this extension (`strict=false`)” (Candidates row, Boundary table, top banner, Q4/Q6) → now **SIBLING `secret-guard-strict`**. Slice A* (~135 LOC, revised recommended) demoted; **Slice B* (~55 LOC, P2a+P2b+P8) is now revised recommended**. Architecture impact now reads “+55 this ext +80 sibling”. See lavish diff.
- No change for P2a/P2b/P8 (true-gap shims / native flags) or P3 (stays parked as sibling).

| ID | Feature | Why excluded from this extension (beyond betterleaks) | Where instead | Betterleaks angle |
|---|---|---|---|---|
| **EX1** | **P1 strict path guard** — `tool_call` for `.env/.aws/.kube/.ssh/.pem/terraform` + `cat .env` / `grep -r TOKEN` / `echo $ANTHROPIC_API_KEY` / `cp/mv .env` | Content scanner vs path policy. Betterleaks `stdin` has no `attributes["path"]`; `prefilter attributes["path"]` only for `dir`/`git` sources. New hook (`tool_call`) = new capability. | Sibling `secret-guard-strict` (cleanest boundary). Until then: `pi-sentry strict` / `pi-sensitive-guard strict`. | Can’t — path ≠ content |
| **EX2** | **P3 mask & send** + full mask↔restore loops (`__SECRET__` / `<TYPE:p_001>`) | Promise flips block→transform; false-security: sequential `ghp_0123…abcd` is `exit 0` → no finding → no mask, while random is masked. New dialog branch + placeholder policy. | Sibling `secret-guard-mask` with `scanWithFindings(): Finding[]` if `kubectl get secret \| pbpaste` proves frequent. | Betterleaks JSON (`--report-format json → Finding.Secret`) makes it cheaper (~90 not 150 LOC) but still ≠ block |
| **EX3** | **P5 PII tokenization, AES store, derived display** — phone/ID/bank, 45 rules, `<PHONE:p_001>`, `138****0000`, AES-256-GCM per-session store, 3-panel TUI | Betterleaks is secret/credential-focused (463 rules) — no PII dict, no token counter, no AES. Would 4× the extension (+1.6k LOC, 12 modules, 4 hooks + markdown transformer). | `pi-sentinel` / `pi-data-masking` alongside. | No PII rules |
| **EX4** | **P6 git diff LLM gate & provider-payload last-mile** — `git commit/push` LLM review (hash 5m TTL); `before_provider_request` redact | LLM review adds prompt-injection surface + provider round-trip + per-repo state; payload redact breaks pre-history promise (history already persisted). Betterleaks does scan `git` source, but not LLM-adjudicated. Different principals (git lifecycle / transport). | `pi-secret-guard`(acarerdinc) for git, `pi-jev-redact` for payload. | Git source exists, but not LLM |
| **EX5** | **Live validation** (`--validation` / `validate --rule-id`) — 80+ HTTP validators (`http.get`, `aws.validate`, `gcp/azure.*`) RPS throttled | Network exfil to provider APIs + latency on every prompt — wrong for pre-history block. | Manual debug only: `printf $TOKEN \| betterleaks validate --rule-id github-pat`. | `validate` is manual, not hot loop |
| **EX6** | **Beyond content** — `betterleaks:allow` / `gitleaks:allow` honor; file-ref `@/path` expansion; image OCR; clipboard; `setStatus` footer; `/secret-*` commands; `heimdall-sandbox` native binary; archive `--max-archive-depth` / `dir` walk | `allow` comments kept blocked via `--ignore-gitleaks-allow` (`plan.md:Q11`); others are parked non-goals in `plan.md` or different surfaces (sandbox/runtime, filesystem tree vs `stdin`). | Not applicable — out-of-scope surfaces. | `--ignore-gitleaks-allow` covers allow; others not content |

Heuristic for future features: *if betterleaks can do it via a flag, `[extend]` rule, or its Expr filters (`filter.entropy`/`filter.tokenRatio`/`filter.failsTokenEfficiency`/`confidence`/`--max-decode-depth`), prefer it over JS. If it needs a new hook, a new store/TUI/binary/LLM, or scans a non-content surface (path/sandbox/git), it belongs in a sibling or external package.*

No new file split on v1 (per `AGENTS.md` minimal-change / single-file helper precedent for ~400 LOC). If parked list grows beyond ~30 lines or a sibling ships, extract to `PARKED.md` / `EXCLUDED.md`. Visual source remains `./.lavish/secret-guard-proposal-2026-09-27.html#excluded-features`.

## Recommendation (revised — pure-betterleaks)

Keep `secret-guard` as primary (prompt block + output block, betterleaks, no project config). Strict path guard → **sibling `secret-guard-strict`** (not in this extension). Recommend Slice **B* (P2a+P2b+P8 ~55 LOC)** as the pure-betterleaks slice; P1 as sibling ~80 LOC if co-installed (≈ +135 combined). Layer `pi-sentry strict` / `pi-sensitive-guard strict` until the sibling exists; `pi-jev-redact` only as optional `before_provider_request` belt-and-suspenders.

Proposed additions evaluated in: `./.lavish/secret-guard-proposal-2026-09-27.html` (revised after betterleaks maximal-leverage audit) + lavish `#excluded-features`.

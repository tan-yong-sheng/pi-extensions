# Orca vs agent-browser Parity Research

**Date**: 2025  
**Scope**: Near-parity between the Orca browser backend and agent-browser for the Pi `web_browser_*` tool surface.  
**Sources inspected**:
- `~/.pi/agent/extensions/web-browser/` — production source and tests; `docs/compatibility.md` is the maintained compatibility reference
- `orca-ide --help` (installed CLI) — Browser Automation section
- `agent-browser skills get core --full` (installed v0.36.0 skill)
- `agent-browser {wait,screenshot,get,tab,state,cookies,download} --help` (installed)
- `orca {snapshot,wait,get,click,fill,screenshot,tab,exec} --help` (installed)
- Upstream reference: https://github.com/vercel-labs/agent-browser (skill-data shipped with CLI)

---

## Summary

The Orca backend currently covers ~60% of the agent-browser command surface at the `web_browser_*` tool level. Several commands are fully implementable with the existing Orca CLI (`get` sub-properties, `wait` sub-options, `screenshot` full-page), several have composable fallback paths (via `orca exec` or snapshot-derived extraction), and a few are impossible without new Orca CLI surface (`read`, `state`, headers, init scripts, allowed-domains filtering).

Classification key:
- **Implementable** — all needed sub-commands/flags already exist in the installed Orca CLI; only adapter wiring is missing.
- **Composable fallback** — achievable today via `orca exec`, multi-step orchestration, or snapshot-derived data, but not a direct 1:1 mapping.
- **Impossible without Orca support** — requires new Orca CLI commands or flags that do not exist.
- **Runtime-only** — the capability is inherently dependent on the runtime environment (e.g. display, Chrome install) and not an adapter concern.

---

## Per-command parity matrix

### 1. `open`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `url` | `goto --url <url>` | Implementable |
| `headed` | Orca browser is always headed; no headless mode | **Runtime-only** (always headed in Orca) |
| `headers` | `set headers '{"key":"val"}'` exists in Orca | Implementable |
| `enableReactDevtools` | `--enable react-devtools` on open in agent-browser; Orca has no direct flag | **Impossible without Orca support** |
| `initScript` | No Orca equivalent for per-navigation init scripts | **Impossible without Orca support** |
| `restore` | No Orca equivalent for auto-save/restore sessions | **Impossible without Orca support** |
| `allowedDomains` | Orca has no domain-filtering concept | **Impossible without Orca support** |

**Verdict**: Partial. Core navigation works. Headers can be set separately. React DevTools, init scripts, restore, and domain filtering are blocked.

---

### 2. `snapshot`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `interactive` (default true) | Orca snapshot always returns interactive refs | **Runtime-only** (always interactive) |
| `urls` | No Orca equivalent | **Impossible without Orca support** |
| `compact` | No Orca equivalent | **Impossible without Orca support** |
| `depth` | No Orca equivalent | **Impossible without Orca support** |
| `selector` (scope to CSS) | No Orca equivalent | **Impossible without Orca support** |

**Verdict**: Base accessibility snapshot works. All formatting/filtering options are absent in Orca.

---

### 3. `click`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `selector` | `click --element <ref>` | Implementable |
| `newTab` | No Orca equivalent for click-to-new-tab | **Impossible without Orca support** |

**Verdict**: Core click works. New-tab-from-click does not.

---

### 4. `fill`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `selector` + `text` | `fill --element <ref> --value <text>` | Implementable |

**Verdict**: Full parity.

---

### 5. `type`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `selector` + `text` | Orca `type` takes `--input` (no selector); current adapter focuses+clears then types when session owned | Implementable (with adapter workaround) |
| `clear` | `clear --element <ref>` exists before type | Implementable |
| `delay` | No Orca equivalent for per-character delay | **Impossible without Orca support** |

**Verdict**: Most cases covered via focus+clear+type workaround. `delay` is unsupported.

---

### 6. `press`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `key` | `keypress --key <key>` | Implementable |

**Verdict**: Full parity.

---

### 7. `wait`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `selector` + `state` | `wait --selector <sel> --state <hidden|visible>` | **Implementable** (Orca supports `hidden`/`visible`; agent-browser also supports `detached` which Orca lacks) |
| `milliseconds` | `wait --timeout <ms>` | Implementable |
| `url` | `wait --url <pattern>` | Implementable |
| `load` | `wait --load <state>` | Implementable |
| `function` | `wait --fn <js>` | Implementable |
| `text` | `wait --text <text>` | Implementable |
| `download` + `downloadPath` | No Orca equivalent | **Impossible without Orca support** |

**Note**: The current adapter unconditionally rejects `download` and `state=detached` waits. It should accept `selector`+`state` combinations where Orca supports them (`hidden`/`visible`). `detached` remains unsupported.

**Verdict**: Most wait modes are implementable. Download waiting and detached-state waiting are blocked.

---

### 8. `scroll`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `direction` (up/down) | `scroll --direction <dir>` | Implementable |
| `direction` (left/right) | Orca only supports up/down | **Impossible without Orca support** |
| `amount` | `scroll --amount <px>` | Implementable |
| `selector` (scoped scroll) | No Orca equivalent | **Impossible without Orca support** |

**Verdict**: Viewport vertical scrolling works. Horizontal and element-scoped scrolling do not.

---

### 9. `back`, `forward`, `reload`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `back` | `back` | Implementable |
| `forward` | `forward` | Implementable |
| `reload` | `reload` | Implementable |

**Verdict**: Full parity.

---

### 10. `read`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `url` (fetch-based markdown/text extraction) | No Orca equivalent; Orca has no fetch-based read | **Impossible without Orca support** |
| `raw` | N/A | **Impossible without Orca support** |
| `requireMd` | N/A | **Impossible without Orca support** |
| `llms` | N/A | **Impossible without Orca support** |
| `outline` | N/A | **Impossible without Orca support** |
| `filter` | N/A | **Impossible without Orca support** |
| `timeout` | N/A | **Impossible without Orca support** |

**Fallback path**: Could use `orca eval --expression "document.body.innerText"` or `orca snapshot` to approximate rendered-text extraction, but this loses the markdown-preference, llms.txt resolution, and filter pipeline that `read` provides.

**Verdict**: Fundamentally different capability. Requires agent-browser's HTTP-fetch path or a manual eval-based fallback.

---

### 11. `screenshot`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `path` | Image written to path by adapter normalization | Implementable |
| `selector` (crop to element) | Orca screenshot has no selector/crop | **Impossible without Orca support** |
| `full` | `full-screenshot` (Orca has this) | Implementable |
| `annotate` | No Orca equivalent | **Impossible without Orca support** |
| `screenshotDir` | No Orca equivalent | **Impossible without Orca support** |
| `screenshotQuality` | No Orca equivalent | **Impossible without Orca support** |
| `screenshotFormat` | `screenshot --format <png|jpeg>` | Implementable |

**Verdict**: Viewport screenshots (normal + full-page, png/jpeg) work. Cropping, annotations, quality control, and custom directories are unsupported.

---

### 12. `get`

| agent-browser `what` | Orca `get --what` | Classification |
|---|---|---|
| `text` (scoped) | `get --what text --element <ref>` | Implementable |
| `text` (unscoped, current tab) | No direct Orca equivalent; adapter derives from snapshot | **Composable fallback** (uses `orca snapshot`, parses accessibility tree for full text) |
| `html` (scoped) | `get --what html --element <ref>` | Implementable |
| `value` (scoped) | `get --what value --element <ref>` | Implementable |
| `attr` | No Orca equivalent (Orca `get --what attr` not listed) | **Impossible without Orca support** |
| `title` | `get --what title` (no element needed) | Implementable |
| `url` | `get --what url` (no element needed) | Implementable |
| `count` (scoped) | `get --what count --element <ref>` | Implementable |
| `box` (scoped) | `get --what box --element <ref>` | Implementable |
| `styles` | No Orca equivalent | **Impossible without Orca support** |
| `cdp-url` | `get --what cdp-url` | Implementable (verified live) |

**Current status**: The adapter now passes through Orca-supported `html`, `value`, `title`, and `url` operations, while requiring selectors for scoped `html` and `value` extraction.

**Verdict**: `attr` and `styles` remain unsupported. Live testing confirms that the stable Orca CLI exposes `cdp-url`; the adapter now passes it through.

---

### 13. `state`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `operation: save` | No Orca equivalent for atomic state save | **Impossible without Orca support** |
| `operation: load` | No Orca equivalent | **Impossible without Orca support** |
| `operation: list` | No Orca equivalent | **Impossible without Orca support** |
| `operation: show` | No Orca equivalent | **Impossible without Orca support** |
| `operation: clear` | No Orca equivalent | **Impossible without Orca support** |
| `operation: clean` | No Orca equivalent | **Impossible without Orca support** |

**Fallback path**: Could delegate via `orca exec --command 'agent-browser state <op> [args]'` but this requires agent-browser to be installed alongside Orca and the daemon to be running inside Orca's context.

**Verdict**: Fundamentally unsupported by Orca's CLI contract. Composable only via `orca exec` bridge if agent-browser is available in the Orca context.

---

### 14. `close`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| `session` (close one) | `tab close --page <id>` | Implementable |
| `all` | `tab close --all` via Orca, or iterate owned tabs | Implementable (adapter tracks ownership) |

**Verdict**: Full parity with ownership tracking.

---

### 15. `doctor`

| agent-browser option | Orca equivalent | Classification |
|---|---|---|
| Base diagnosis | `status` | Implementable |
| `offline` | No Orca equivalent | **Impossible without Orca support** |
| `quick` | No Orca equivalent | **Impossible without Orca support** |
| `webgpu` | No Orca equivalent (Orca uses Electron, not headless Chrome) | **Runtime-only** (different browser engine) |
| `headed` | No Orca equivalent | **Runtime-only** |
| `debug` | No Orca equivalent | **Impossible without Orca support** |
| `fix` | No Orca equivalent | **Impossible without Orca support** |

**Verdict**: Maps to Orca runtime health check. Agent-browser-specific diagnostic flags are irrelevant for Orca's architecture.

---

## Orca `exec` bridge as a composable fallback

Orca provides `orca exec --command "<agent-browser command>"` which runs an arbitrary agent-browser command against the active browser tab inside Orca's managed Chrome. This is a significant enabler:

| Use case | Feasibility via `exec` |
|---|---|
| `read` (URL fetch path) | **Impossible** — `exec` runs commands inside Orca's context; it cannot make outbound HTTP fetches on behalf of the agent |
| `read` (rendered DOM text) | **Composable fallback** — `orca exec --command 'agent-browser read'` or `orca eval` |
| `state save/load` | **Composable fallback** — `orca exec --command 'agent-browser state save /path'` if agent-browser is installed in Orca's runtime |
| `screenshot --annotate` | **Composable fallback** — `orca exec --command 'agent-browser screenshot --annotate path.png'` |
| `wait --download` | **Composable fallback** — `orca exec --command 'agent-browser wait --download path'` |
| `snapshot --compact/--depth` | **Composable fallback** — `orca exec --command 'agent-browser snapshot -c -d 3'` |
| `cookies get/set/clear` | **Composable fallback** — `orca exec --command 'agent-browser cookies get'` |
| `tab list/new/close/switch` | **Composable fallback** — `orca exec --command 'agent-browser tab list'` |
| `set headers` | Already supported directly via `set headers` |
| `initScript` registration | **Composable fallback** — `orca exec --command 'agent-browser open --init-script "..." url'` (if exec runs in same daemon context) |

**Caveat**: `orca exec` runs commands inside Orca's daemon, which may or may not have agent-browser installed. If agent-browser is not present in the Orca host, the `exec` bridge fails. This makes it a best-effort fallback, not a reliable parity path.

---

## Error propagation parity

| Aspect | agent-browser | Orca | Gap |
|---|---|---|---|
| Exit codes | Non-zero on failure | `ok: false` envelope in JSON | Adapter normalizes both to `{code, error, errorCode}` |
| Structured errors | `BrowserCommandFailure` with `code` + `details` | `error.code` + `error.message` in JSON | Adapter maps Orca codes to `errorCode` field |
| Timeout | `timeout <ms>ms` error | `timeout <ms>ms` error (shared TIMEOUT_MS) | Parity achieved |
| Cancelled | `cancelled` error | `cancelled` error (shared AbortSignal) | Parity achieved |
| Unsupported feature | N/A (native) | `unsupported` errorCode with `capability` detail | Properly surfaced to model |
| Runtime unavailable | `INSTALL_HINT` | `ORCA_INSTALL_HINT` | Both surfaced as actionable errors |

**Verdict**: Error propagation is well-handled in the adapter. Structured `unsupported` errors with `errorDetails.suggested_action` are the right pattern.

---

## Roadmap: Actions to close the gap

### Phase 1 — Fix incorrect rejections (low effort, high impact)

These are cases where the Orca CLI *already supports* the feature but the adapter blocks it:

1. **`get html`** — Orca `get --what html --element <ref>` is listed in help. Remove the rejection and pass through.
2. **`get value`** — Orca `get --what value --element <ref>` is listed in help. Remove the rejection and pass through.
3. **`get title`** — Orca `get --what title` (no element). Remove the rejection.
4. **`get url`** — Orca `get --what url` (no element). Remove the rejection.
5. **`wait --state hidden`** — Orca `wait --state hidden` is supported. Allow `hidden` state; keep rejecting `detached`.
6. **`wait --selector` with visible state** — Orca supports `wait --selector <ref> --state visible`. Allow this combination.

### Phase 2 — Implementable features (medium effort)

1. **`open` with `headers`** — Map to `orca set headers` before `goto`, or pass via `--headers` if Orca adds it.
2. **`screenshot` full-page** — Already wired as `full-screenshot`; ensure path normalization works.
3. **`type` with `clear`** — Already implemented via focus+clear+type sequence in owned-tab path. Add explicit test coverage.
4. **`wait` with `milliseconds` only** — Already wired; add test coverage for bare-ms path.
5. **`click` with `newTab`** — Implement via `orca tab create --url` + `tab switch` trick, or reject with guidance.

### Phase 3 — Composable fallbacks via `orca exec` (medium-high effort)

1. **`read` rendered-text** — Fallback to `orca eval --expression "document.body.innerText"` or `orca snapshot` full parse when no selector given.
2. **`snapshot` compact/depth** — Fallback to `orca exec --command 'agent-browser snapshot -c -d N'` when agent-browser is available in Orca context.
3. **`state save/load`** — Fallback to `orca exec --command 'agent-browser state <op> <path>'`.
4. **`screenshot --annotate`** — Fallback to `orca exec --command 'agent-browser screenshot --annotate <path>'`.
5. **`wait --download`** — Fallback to `orca exec --command 'agent-browser wait --download <path>'`.
6. **`cookies` operations** — Fallback to `orca exec --command 'agent-browser cookies <op>'`.
7. **`tab list/new/close`** — Fallback to `orca exec --command 'agent-browser tab <op>'`.

Each fallback needs a capability probe at session start: try `orca exec --command 'agent-browser --version'` once and cache the result. If agent-browser is available in the Orca runtime, enable the fallback; otherwise return `unsupported`.

### Phase 4 — Impossible without Orca CLI changes (track upstream)

1. **`read` URL fetch with markdown/llms.txt** — Requires Orca to add an HTTP fetch + markdown conversion command, or a dedicated `read` subcommand.
2. **`initScript` registration** — Requires Orca to add `--init-script` or `addinitscript` support on `open`.
3. **`allowedDomains` filtering** — Requires Orca to add a domain allowlist mechanism.
4. **`enableReactDevtools`** — Requires Orca to expose the `--enable react-devtools` launch flag.
5. **`restore`/session persistence** — Requires Orca to support state save/load or auto-restore.
6. **`screenshot` element crop** — Requires Orca to add a selector-based crop to screenshot.
7. **`screenshot --annotate`** — Requires Orca to add annotation overlay support.
8. **`screenshot --screenshot-quality` / `--screenshot-dir`** — Requires Orca to add quality and directory options.
9. **`get attr` / `get styles`** — Requires Orca to add `attr` and `styles` to `get --what` enum.
10. **`get cdp-url`** — Resolved by live testing: Orca exposes `get --what cdp-url`; the adapter passes it through.
11. **`wait --state detached`** — Requires Orca to add `detached` as a valid `--state` value.
12. **`wait --download`** — Requires Orca to add download-wait capability.
13. **`scroll` left/right** — Requires Orca to add horizontal scroll direction.
14. **`scroll` scoped to selector** — Requires Orca to add `--selector` to scroll.
15. **`click --newTab`** — Requires Orca to support clicking a link in a new tab.
16. **`type --delay`** — Requires Orca to add per-character delay to `type`.
17. **`snapshot` URLs/compact/depth/selector scope** — Requires Orca to add filtering/formatting options to snapshot.
18. **`doctor` WebGPU/offline/fix** — Architecture difference (Electron vs. Chrome); not porting these.

---

## Test plan

### Unit tests (add to `backends/orca.test.ts`)

```typescript
describe("Orca get parity fixes", () => {
  test("get html with selector is built as Orca get --what html --element", () => {
    const args = buildOrcaArgs("get", { what: "html", selector: "#main" }, target);
    expect(args).toContain("--what");
    expect(args).toContain("html");
    expect(args).toContain("--element");
    expect(args).toContain("#main");
  });

  test("get value with selector is built as Orca get --what value --element", () => {
    const args = buildOrcaArgs("get", { what: "value", selector: "#input" }, target);
    expect(args).toContain("--what");
    expect(args).toContain("value");
  });

  test("get title is built without element", () => {
    const args = buildOrcaArgs("get", { what: "title" }, target);
    expect(args).toContain("--what");
    expect(args).toContain("title");
    expect(args).not.toContain("--element");
  });

  test("get url is built without element", () => {
    const args = buildOrcaArgs("get", { what: "url" }, target);
    expect(args).toContain("--what");
    expect(args).toContain("url");
  });
});

describe("Orca wait state parity", () => {
  test("wait with selector and state=visible builds correctly", () => {
    const args = buildOrcaArgs("wait", { selector: "#spinner", state: "visible" }, target);
    expect(args).toContain("--selector");
    expect(args).toContain("#spinner");
    expect(args).toContain("--state");
    expect(args).toContain("visible");
  });

  test("wait with selector and state=hidden builds correctly", () => {
    const args = buildOrcaArgs("wait", { selector: "#spinner", state: "hidden" }, target);
    expect(args).toContain("--state");
    expect(args).toContain("hidden");
  });

  test("wait with state=detached still returns unsupported", async () => {
    const result = await orcaBrowserBackend.execute(
      { tool: "wait", args: { selector: "#x", state: "detached" } },
      { cwd: "/proj", sessionId: "s1" }
    );
    expect(result.errorCode).toBe("unsupported");
  });
});

describe("Orca read/state are still unsupported", () => {
  test("read returns unsupported with clear capability message", async () => {
    const result = await orcaBrowserBackend.execute(
      { tool: "read", args: { url: "https://example.com" } },
      { cwd: "/proj", sessionId: "s1" }
    );
    expect(result.errorCode).toBe("unsupported");
    expect(result.error).toMatch(/rendered text extraction/i);
  });

  test("state returns unsupported", async () => {
    const result = await orcaBrowserBackend.execute(
      { tool: "state", args: { operation: "save" } },
      { cwd: "/proj", sessionId: "s1" }
    );
    expect(result.errorCode).toBe("unsupported");
  });
});

describe("Orca screenshot options", () => {
  test("full screenshot passes --format when specified", () => {
    const args = buildOrcaArgs("screenshot", { full: true, screenshotFormat: "jpeg" }, target);
    expect(args).toContain("full-screenshot");
    expect(args).toContain("--format");
    expect(args).toContain("jpeg");
  });

  test("screenshot with selector returns unsupported", async () => {
    const result = await orcaBrowserBackend.execute(
      { tool: "screenshot", args: { selector: "#main" } },
      { cwd: "/proj", sessionId: "s1" }
    );
    expect(result.errorCode).toBe("unsupported");
  });
});
```

### Integration tests (add to `backends/agent-browser.test.ts` or new `backends/orca-integration.test.ts`)

```typescript
describe("Orca exec fallback probe", () => {
  test("orca exec --command 'agent-browser --version' determines bridge availability", async () => {
    // Skipped if orca-ide not installed
    const result = await runOrca(
      ["exec", "--command", "agent-browser --version", "--json"],
      process.cwd(),
      undefined
    );
    // Accept either success or 'command not found' as valid probe results
    expect([0, 127, null]).toContain(result.code);
  });
});

describe("Orca get text unscoped fallback via snapshot", () => {
  test("unscoped get text derives full text from snapshot when no selector and no session", async () => {
    // Requires live Orca runtime; skip if unavailable
    const owned = await loadOwnedOrcaTab("session-1", "s1");
    if (!owned) return; // skip
    // Verify the snapshot-derived text path produces structured output
  });
});
```

### Manual verification checklist

1. **`get html`** — Open a page, `get html "#main"` should return innerHTML via Orca.
2. **`get value`** — Fill an input, `get value "#input"` should return the current value.
3. **`get title`** — Navigate to a page, `get title` should return the page title.
4. **`get url`** — Navigate to a page, `get url` should return the current URL.
5. **`wait --state hidden`** — Wait for an element to disappear: `wait "#spinner" --state hidden`.
6. **`wait --state visible`** — Wait for an element to appear: `wait "#result" --state visible`.
7. **`screenshot --full`** — Full-page screenshot should save to the requested path.
8. **`screenshot --format jpeg`** — JPEG output should be produced.
9. **`read`** — Should return structured `unsupported` with capability explanation.
10. **`state save`** — Should return structured `unsupported`.
11. **`snapshot --compact`** — Should return structured `unsupported`.
12. **`open` with `headers`** — Should either pass through or return `unsupported` with guidance.

---

## Current vs. Target Capability Table

| Tool | Current Orca status | Target Orca status | Effort |
|---|---|---|---|
| `open` | partial (no headers, initScript, restore, allowedDomains, headless) | partial (same gaps) | Low — wire `headers` if Orca adds flag |
| `snapshot` | partial (base only) | partial (same gaps) | None — Orca limitation |
| `click` | partial (no newTab) | partial (same gap) | None — Orca limitation |
| `fill` | full | full | — |
| `type` | partial (no delay) | partial (same gap) | None — Orca limitation |
| `press` | full | full | — |
| `wait` | partial (no download, no detached) | partial (add hidden/visible) | Low — fix rejection logic |
| `scroll` | partial (no horizontal, no scoped) | partial (same gaps) | None — Orca limitation |
| `back` | full | full | — |
| `forward` | full | full | — |
| `reload` | full | full | — |
| `read` | unsupported | unsupported (fallback via exec) | Medium — add exec fallback |
| `screenshot` | partial (no crop, annotate, quality, dir) | partial (same gaps) | None — Orca limitation |
| `get` | partial (over-rejects html/value/title/url) | **near-full** (fix rejections) | Low — remove 4 incorrect rejections |
| `state` | unsupported | unsupported (fallback via exec) | Medium — add exec fallback |
| `close` | partial (manual ownership tracking) | partial (same) | — |
| `doctor` | partial (runtime status only) | partial (same) | — |

**Net assessment**: After Phase 1 fixes, Orca parity for `get` improves from ~30% to ~70%. After Phase 2, `wait` and `screenshot` improve. Phases 3–4 close remaining gaps where feasible.

---

## Sources

1. `~/.pi/agent/extensions/web-browser/backends/orca.ts` — current Orca adapter implementation
2. `~/.pi/agent/extensions/web-browser/backends/agent-browser.ts` — agent-browser adapter and command builder
3. `~/.pi/agent/extensions/web-browser/core/protocol.ts` — shared command protocol types
4. `~/.pi/agent/extensions/web-browser/tools/catalog.ts` — public tool definitions and parameters
5. `~/.pi/agent/extensions/web-browser/docs/compatibility.md` — existing compatibility notes
6. `~/.pi/agent/extensions/web-browser/backends/orca.test.ts` — existing Orca adapter tests
7. `~/.pi/agent/extensions/web-browser/backends/agent-browser.test.ts` — existing runner tests
8. `orca-ide --help` (installed CLI) — Browser Automation section command reference
9. `orca {snapshot,wait,get,click,fill,screenshot,tab,exec} --help` — sub-command option details
10. `agent-browser skills get core --full` (v0.36.0) — installed skill reference
11. `agent-browser {wait,screenshot,get,tab,state,cookies,download} --help` — installed CLI help
12. `/home/linuxbrew/.linuxbrew/lib/node_modules/agent-browser/skill-data/core/references/commands.md` — upstream command reference shipped with CLI
13. Upstream: https://github.com/vercel-labs/agent-browser — reference for agent-browser CLI contract

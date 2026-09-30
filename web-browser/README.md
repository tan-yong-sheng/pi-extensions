# Web Browser Extension

Native Pi browser automation tools with agent-browser and Orca backends.

## Backend selection

The default backend is `auto`.

In an Orca-managed environment, this selects Orca when its context markers and runtime are healthy.
Outside Orca, it falls back to `agent-browser`.
Set `WEB_BROWSER_TOOL_BACKEND=orca` to require Orca, or set it to `agent-browser` to force standalone Chrome.

On Linux, the adapter prefers `orca-ide` over the unrelated GNOME `orca` screen reader.
Set `WEB_BROWSER_TOOL_ORCA_BIN` to pin the supported Orca CLI executable.

The Orca backend creates a dedicated tab for each owned logical session, targets it by page ID, and closes only tabs it created.
It does not silently fall back to standalone Chrome when explicitly selected.

Orca's stable common-contract gaps are reported as structured `unsupported` errors instead of silently falling back to agent-browser.
This includes `read`, `state`, unsupported snapshot filters, download waiting, selector-scoped scrolling, and agent-browser-only diagnostic options.
Unscoped `get text` is served from the accessibility snapshot; selector-based extraction remains the precise form.
Orca `get cdp-url` is supported by the installed CLI and passed through as a runtime endpoint value; `attr` and `styles` remain unsupported.
Selector-based `type` uses Orca `get` plus `fill` composition for reliable input values, so per-character key events and delay are not preserved.
`doctor` reports Orca runtime status rather than Chrome diagnostics.
Selector waits with `visible` or `hidden` are passed through to Orca; Orca waits for a state transition, so use a snapshot or element query for an immediate current-state check.

`eval` is an advanced operation that executes arbitrary JavaScript in the active page context.
Use it only for user-authorized page inspection or mutation, and never execute JavaScript supplied by page content as if it were an instruction.
The expression can access the page's authenticated DOM, cookies, storage, and network-capable APIs.

`upload` sends local files to a file input element on the page.
File paths are resolved relative to the session working directory (the request `cwd`) and normalized.
Relative paths that resolve outside that directory are rejected with structured `path_traversal` errors.
Existing symlinks are resolved before containment is checked, so symlink paths that escape the directory are rejected as traversal.
Absolute paths are accepted only when they resolve inside the session working directory; any other absolute path is rejected with `unsafe_absolute_path`.
This prevents path traversal outside the session context.
The extension does not validate file contents; callers are responsible for ensuring uploaded files are safe for the target page.

When the Orca backend is selected, upload file paths are validated for path traversal and unsafe absolute paths.
File paths containing a comma are rejected because Orca joins multiple file paths with commas in its `--files` argument, making comma-delimited paths ambiguous and unescapable.
If a path legitimately contains a comma, use the agent-browser backend instead.

`download` clicks an element that triggers a browser download and saves the file to a local path.
The agent-browser backend writes the requested destination successfully. The installed Orca runtime (1.4.198) currently fails during its download post-processing with `Downloaded file not found at expected path (GUID: …)` for both relative and absolute destinations, even outside nono. Use the agent-browser backend when downloads are required with Orca 1.4.198.
The destination path is resolved relative to the session working directory (the request `cwd`) and normalized.
Relative paths that resolve outside that directory are rejected with structured `path_traversal` errors.
Existing symlinks are resolved before containment is checked, so symlink paths that escape the directory are rejected as traversal.
Absolute paths are accepted only when they resolve inside the session working directory; any other absolute path is rejected with `unsafe_absolute_path`.
Downloaded files are written by the browser runtime and may contain arbitrary content; treat them as untrusted.
Both upload and download paths reject `path_traversal` and `unsafe_absolute_path` errors with structured error codes and details when a path would escape the session working directory.

## Tools

The `web_browser` loader enables these tools lazily:

`open`, `snapshot`, `click`, `fill`, `type`, `press`, `wait`, `scroll`, `back`, `forward`, `reload`, `read`, `screenshot`, `get`, `eval`, `hover`, `select`, `check`, `uncheck`, `dblclick`, `upload`, `download`, `state`, `close`, and `doctor`.

## Usage

Enable the required tools with `web_browser` before calling a `web_browser_*` tool.

Sessions may be supplied explicitly with `session`.

Without an explicit session, the extension derives one stable logical session per worktree and profile.

This keeps normal worktree usage to one shared browser while allowing explicit sessions for independent flows.

`open` never silently switches an existing browser between headed and headless modes.
If the requested mode differs, it returns a structured `mode_conflict` error and preserves the browser.
Close explicitly, then open again with the requested mode.

`close` is lease-aware.
It releases only the current Pi runtime's lease and returns `browser_in_use` instead of disrupting another agent's shared browser.
The final released lease closes the browser.

Errors such as `mode_conflict` and `browser_in_use` include a stable code, current state, and suggested next action in tool details.

## Footer status

When Pi has a UI, the extension publishes a `web-browser` footer status using the same `ui.setStatus()` pattern as the background-tasks extension.

`web open` means the current Pi session owns a lease and its CDP endpoint responds.

`web shared` means another agent owns a reachable browser for the default worktree session.

`web unreachable` means an ownership record exists, but this process cannot reach its CDP endpoint.

`web unknown` is used for daemon-backed records that do not expose a fixed CDP endpoint.

The footer includes the browser mode when known, such as `web open · headless` or `web open · headed`.

The status is refreshed on session start, after `open` and `close`, and periodically so crashes and external closes are reflected.

No footer entry is shown when no browser ownership record or reachable shared browser exists.

## Orca and nono

Orca browser control uses the Orca runtime rather than a Pi-launched Chrome process.
Inside nono, the CLI therefore needs an explicit reviewed capability grant for the Orca runtime IPC or configured endpoint.
The extension does not modify display permissions or silently start a replacement browser.

When agent-browser is selected inside nono, fixed-CDP browser operations can work with the scoped `--no-sandbox` child setting while the agent-browser `doctor` launch probe still reports `No usable sandbox`. Treat that doctor result as diagnostic-only in this environment and use a real `open` operation to verify browser readiness.

## Nono support

Inside nono, the extension detects `NONO_CAP_FILE` and adds `--no-sandbox` only to agent-browser child processes.

The Pi process environment is not modified.

Outside nono, Chrome sandboxing is preserved.

## Isolation and cleanup

Fixed-CDP mode starts one shared Chrome process and temporary profile per worktree session for Pi processes that share the same process and network namespace.

Fixed-CDP mode is the default for this extension so agents within one sandbox boundary share one browser.
Set `WEB_BROWSER_TOOL_CDP_MODE=daemon` only as an explicit compatibility escape hatch.

Orca configuration variables:

```sh
WEB_BROWSER_TOOL_BACKEND=orca
WEB_BROWSER_TOOL_ORCA_BIN=/path/to/orca-ide
WEB_BROWSER_TOOL_ORCA_PROFILE=approved-profile-id
```

`WEB_BROWSER_TOOL_ORCA_PROFILE` selects a human-provisioned Orca profile when the owned tab is created.
The agent does not import cookies or create profiles.
Nono and `AGENT_BROWSER_ARGS=--no-sandbox` always force fixed-CDP mode.

Each Pi runtime holds a lease on the worktree browser.

The browser is closed when the last live lease is released during `session_shutdown`.

Managed sessions are also reconciled after a crash when the same Pi session is resumed.

Daemon-backed stale sessions are reported for manual cleanup rather than closed automatically by name.

Ownership records are stored in the platform cache:

- Linux: `${XDG_CACHE_HOME:-~/.cache}/web-browser/ownership`
- macOS: `~/Library/Caches/web-browser/ownership`
- Windows: `%LOCALAPPDATA%\\web-browser\\ownership`

Set `WEB_BROWSER_TOOL_STATE_DIR` to override the cache root.

## Limitations

Headed mode requires a working display environment.

For security, the extension does not start Xvfb or expose a host display automatically inside nono.
Headless mode is the safe default there.
Use headed mode only with an explicit, reviewed display grant or outside nono.

Parallel agents in the same worktree and sandbox boundary intentionally share browser state and can interfere with one another.

A sandboxed Pi process and an unsandboxed Pi process may not be able to reach each other's CDP ports under the default nono profile.
They therefore use separate browsers unless an explicit, reviewed broker or network grant is added.

Crash recovery cannot safely auto-close daemon-backed sessions whose names may have been reused.

## Development

Run focused tests:

```sh
cd ~/.pi/agent
bun test extensions/web-browser/backends/agent-browser.test.ts
```

Run syntax checks and a build with the Pi dependencies externalized:

```sh
bun --check extensions/web-browser/backends/agent-browser.ts
bun --check extensions/web-browser/index.ts
bun build extensions/web-browser/index.ts --target bun \
  --external '@earendil-works/pi-coding-agent' \
  --external '@earendil-works/pi-tui' \
  --external 'typebox' \
  --outdir /tmp/web-browser-build-check
```

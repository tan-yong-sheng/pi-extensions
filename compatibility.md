# Web browser compatibility matrix

This matrix compares the Pi `web_browser_*` tools with the installed `agent-browser 0.36.0` CLI and the upstream command contract.

The upstream reference is `https://github.com/vercel-labs/agent-browser`.

The Orca CLI is supported as an optional second backend through `WEB_BROWSER_TOOL_BACKEND=orca` or verified `auto` selection.
Orca uses `orca-ide` and its worktree/page target model rather than standalone Chrome/CDP.

| Pi tool | agent-browser command | Public fields and flags | Status |
| --- | --- | --- | --- |
| `open` | `open [url]` | `url`, `headed`, `headers`, `enableReactDevtools`, repeatable `initScript`, `restore`, `allowedDomains` | Implemented |
| `snapshot` | `snapshot` | `interactive`, `urls`, `compact`, `depth`, `selector` | Implemented |
| `click` | `click <selector>` | `newTab` | Implemented |
| `fill` | `fill <selector> <text>` | None beyond common session options | Implemented |
| `type` | `type <selector> <text>` | `clear`, `delay` | Implemented |
| `press` | `press <key>` | Key combinations | Implemented |
| `wait` | `wait <selector\|ms\|option>` | `selector`, `milliseconds`, `state`, `url`, `load`, `function`, `text`, `download`, `downloadPath`, `timeout` | Implemented |
| `scroll` | `scroll [direction] [amount]` | `direction`, `amount`, `selector` | Implemented |
| `back` | `back` | None | Implemented |
| `forward` | `forward` | None | Implemented |
| `reload` | `reload` | None | Implemented |
| `read` | `read [url]` | `raw`, `requireMd`, `llms`, `outline`, `filter`, `timeout` | Implemented |
| `screenshot` | `screenshot [selector] [path]` | `full`, `annotate`, `screenshotDir`, `screenshotQuality`, `screenshotFormat` | Implemented |
| `get` | `get <what> [selector] [name]` | `text`, `html`, `value`, `attr`, `title`, `url`, `count`, `box`, `styles`, `cdp-url` | Implemented |
| `state` | `state <operation> [path]` | Common `allowedDomains` | Implemented |
| `close` | `close [--all]` | `all` | Implemented |
| `doctor` | `doctor` | `offline`, `quick`, `webgpu`, `headed`, `debug`, `fix` | Implemented |

## Orca backend

The Orca adapter always requests JSON output and targets a dedicated extension-owned tab.
It supports the common navigation and interaction operations, with these deliberate differences:

- `screenshot` and `full-screenshot` are supported.
  Image payloads are normalized to Pi file results.
  Selector crops, annotations, screenshot quality, and custom screenshot directories are unsupported.
- `read` and atomic `state` operations return structured `unsupported` errors.
- `snapshot` supports the base accessibility snapshot only.
  Filtering, depth, compact output, URL output, and disabling interactive refs return structured `unsupported` errors.
- Scoped `get text`, `html`, `value`, `count`, and `box` are supported.
  Unscoped `get text` is normalized from the accessibility snapshot.
  Unscoped `html`, `value`, `count`, and `box`, plus `attr`, `styles`, and `cdp-url`, are unsupported by the stable Orca CLI contract.
- `doctor` maps to Orca runtime status rather than Chrome or WebGPU diagnostics.
  Agent-browser diagnostic flags return structured `unsupported` errors.
- Selector-based `type` is composed from Orca `get` and `fill` operations because the installed Orca `type --input` command reports success without updating standard text inputs.
  `clear` and append semantics are supported, but per-character key events and the agent-browser delay option are not preserved.
  This means `type` with `clear: false` appends to the existing element value via a `get`/`fill` round-trip, while `clear: true` replaces the value directly.
  The composition skips the get step for `clear: true` to avoid an unnecessary network round-trip.
- Scrolling is viewport-scoped and supports only `up` and `down`.
  Horizontal and selector-scoped scrolling return structured `unsupported` errors.
- Download waiting and detached-state waiting return structured `unsupported` errors.
- `headed` is runtime-managed because Orca's embedded browser is headed from the user's perspective.
  Explicit headless requests are unsupported.

Orca ownership records are stored under `<state-root>/orca-ownership` and contain only opaque worktree/page identifiers.
Shutdown cleanup closes only tabs recorded as owned by the current Pi session.
Stale records are preserved for conservative manual recovery rather than closing a potentially reused page ID.

The installed CLI help was captured before implementation in `/tmp/web-browser-agent-browser-help.txt`.

The upstream parser confirms `back`, `forward`, `reload`, `type`, `press`, `wait`, `scroll`, and `read` as top-level commands.

The installed CLI is the compatibility authority for this extension until its version is upgraded.

## Isolated fixed-CDP mode

When the current process is inside nono, as detected by nono's official `NONO_CAP_FILE` marker, the extension adds `--no-sandbox` only to agent-browser child environments.
The extension starts or reuses one shared Chrome process per worktree browser session by default, for Pi processes that share the same process and network namespace.
Set `WEB_BROWSER_TOOL_CDP_MODE=daemon` only to explicitly opt out.
Nono and `AGENT_BROWSER_ARGS=--no-sandbox` always force fixed-CDP mode.

Each worktree browser receives:

- a unique CDP port from `WEB_BROWSER_TOOL_CDP_PORT_RANGE` (default `9500-9599`),
- a shared temporary Chrome user-data directory, and
- a per-command `--cdp <port>` agent-browser connection.

This keeps browser contexts isolated across worktrees.
Agents sharing one worktree and sandbox boundary intentionally share the same browser context.
A nono sandbox may not be able to reach an unsandboxed host CDP port under the default profile, so those agents use separate browsers unless an explicit broker or network grant is configured.
Outside fixed-CDP mode, the extension preserves agent-browser's normal automatic launch behavior.
The parent Pi environment is never modified, and Chrome keeps its normal sandbox outside nono.

`open` does not implicitly close or restart an existing browser when `headed` differs from its recorded mode.
It returns `mode_conflict` with the current mode, requested mode, and close-then-open guidance.
The existing browser remains available.

## Session shutdown cleanup

The extension tracks per-Pi leases on worktree browser sessions.
The `close` tool and its `session_shutdown` handler release only the current lease, rather than calling `agent-browser close --all`.
A close request with other active leases returns `browser_in_use` and leaves the browser running.
A managed fixed-CDP browser is terminated and its temporary profile is removed when the last lease is released.
Daemon-backed sessions are closed by session name with a bounded cleanup timeout when no leases remain.
Unexpected process termination cannot deliver a lifecycle event, so the extension persists a small ownership record under the platform cache directory:
- Linux: `${XDG_CACHE_HOME:-~/.cache}/web-browser/ownership`
- macOS: `~/Library/Caches/web-browser/ownership`
- Windows: `%LOCALAPPDATA%\\web-browser\\ownership`
`WEB_BROWSER_TOOL_STATE_DIR` can override the state root.
When the same Pi session is resumed, startup reconciliation removes stale managed fixed-CDP records whose owner process is no longer alive.
Live owners and records belonging to other Pi sessions are preserved.
Stale daemon-backed records are reported for manual cleanup rather than closed by session name, because explicit names may have been reused by another process.


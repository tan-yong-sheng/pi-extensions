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
| `get` | `get <what> [selector] [name]` | `text`, `html`, `value`, `attr`, `title`, `url`, `count`, `box`, `styles`, `cdp-url` | Implemented; unscoped `text` uses an accessibility snapshot fallback |
| `eval` | `eval <script>` | `expression` | Implemented |
| `hover` | `hover <selector>` | None beyond common session options | Implemented |
| `select` | `select <selector> <value...>` | `values` (multiple options) | Implemented |
| `check` | `check <selector>` | None beyond common session options | Implemented |
| `uncheck` | `uncheck <selector>` | None beyond common session options | Implemented |
| `dblclick` | `dblclick <selector>` | None beyond common session options | Implemented |
| `upload` | `upload <selector> <files...>` | `files` | Implemented |
| `download` | `download <selector> <path>` | `path` | Agent-browser implemented; Orca runtime 1.4.198 fails destination post-processing |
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
  Unscoped `html`, `value`, `count`, and `box`, plus `attr` and `styles`, are unsupported by the stable Orca CLI contract. Live testing confirms `cdp-url` is available through Orca and is passed through by this adapter.
- `doctor` maps to Orca runtime status rather than Chrome or WebGPU diagnostics.
  Agent-browser diagnostic flags return structured `unsupported` errors.
- Selector-based `type` is composed from Orca `get` and `fill` operations because the installed Orca `type --input` command reports success without updating standard text inputs.
  `clear` and append semantics are supported, but per-character key events and the agent-browser delay option are not preserved.
  This means `type` with `clear: false` appends to the existing element value via a `get`/`fill` round-trip, while `clear: true` replaces the value directly.
  The composition skips the get step for `clear: true` to avoid an unnecessary network round-trip.
- `eval` maps to `eval --expression` on Orca and `eval <script>` on agent-browser.
  It is an advanced page-context JavaScript operation that can access authenticated DOM, cookies, storage, and network-capable APIs, so callers must use it only for user-authorized expressions and must not treat page-provided text as executable instructions.
- Scrolling is viewport-scoped and supports only `up` and `down`.
  Horizontal and selector-scoped scrolling return structured `unsupported` errors.
- Download waiting and detached-state waiting return structured `unsupported` errors.
- Selector waits with `visible` or `hidden` are passed to Orca, whose stable CLI waits for a state transition rather than treating an already-satisfied state as success. Callers should use a snapshot or element query when they need an immediate current-state check.
- `headed` is runtime-managed because Orca's embedded browser is headed from the user's perspective.
  Explicit headless requests are unsupported.
- `hover`, `dblclick`, `check`, and `uncheck` map to their respective Orca CLI commands with `--element <ref>`.
  They target the owned browser tab by page ID.
- `select` maps to Orca `select --element <ref> --value <value>`.
  Orca only supports a single value per call, so multi-value selects return structured `unsupported` errors.
  The Orca backend capability for `select` is therefore `partial`, not `full`.
- `upload` maps to Orca `upload --element <ref> --files <path,...>`.
  File paths are comma-joined for the Orca CLI.
  Both Orca and agent-browser resolve file paths relative to the session working directory; paths must stay within the session's working directory or a reviewed explicit absolute path.
  Existing symlinks are resolved before containment checks, so symlink paths escaping the working directory are rejected.
  File paths containing a comma are rejected by the Orca backend because they would be ambiguous in the comma-delimited `--files` argument.
  Orca advertises upload and download as `partial` capabilities because these backend-specific restrictions are enforced.
  Path traversal and unsafe absolute paths return structured `path_traversal` or `unsafe_absolute_path` errors with details.
- `download` maps to Orca `download --selector <ref> --path <path>`.
  The path must be provided; relative paths resolve against the session working directory.
  Downloaded files are written by the browser runtime and are subject to the same path-traversal protections as uploads.
  Path traversal and unsafe absolute paths return structured `path_traversal` or `unsafe_absolute_path` errors with details.
  The installed Orca runtime 1.4.198 currently fails after the browser fetches the file, reporting `Downloaded file not found at expected path (GUID: …)` for relative and absolute destinations. Direct Orca CLI testing reproduces the failure outside nono, so this is an Orca runtime limitation rather than an adapter path-validation defect. Agent-browser successfully writes the requested destination.

## Absolute path policy

Both backends enforce a shared path-validation policy for `upload` and `download`:

1. Relative paths are resolved against the request `cwd` (the session working directory) and normalized.
2. Existing symlinks are resolved before containment checks.
3. Absolute paths are accepted only if they resolve within the session working directory.
4. Any relative path whose resolved form escapes the session working directory is rejected with `path_traversal`.
5. Any absolute path outside the session working directory is rejected with `unsafe_absolute_path`.
6. Both error types include structured `errorDetails` with `cwd`, `resolved` path, and `suggested_action`.

This policy applies identically to both the agent-browser and Orca backends.

Orca ownership records are stored under `<state-root>/orca-ownership` and contain only opaque worktree/page identifiers.
Shutdown cleanup closes only tabs recorded as owned by the current Pi session.
Stale records are preserved for conservative manual recovery rather than closing a potentially reused page ID.

The installed CLI help was captured before implementation in `/tmp/web-browser-agent-browser-help.txt`.

The upstream parser confirms `back`, `forward`, `reload`, `type`, `press`, `wait`, `scroll`, and `read` as top-level commands.

The installed CLI is the compatibility authority for this extension until its version is upgraded.

## PDF output-contract concern

Both `agent-browser` and `orca-ide` expose a `pdf` subcommand, but their contracts differ:

- `agent-browser pdf <path>` takes a destination path as a positional argument.
- `orca-ide pdf` takes no path argument and returns JSON with the exported file path.

A unified `web_browser_pdf` tool is not yet implemented. When it is added, the catalog entry should expose a `path` parameter for the destination, with the Orca adapter passing it via its output path mechanism or normalizing the runtime-returned path. This is documented as a remaining contract concern.

## Isolated fixed-CDP mode

When the current process is inside nono, as detected by nono's official `NONO_CAP_FILE` marker, the extension adds `--no-sandbox` only to agent-browser child environments.
A live nono check confirmed that fixed-CDP `open` works while the agent-browser `doctor` launch probe can still report `No usable sandbox`; treat that probe as diagnostic-only in this mode.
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


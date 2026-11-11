# ADR-002: Headless Magpie bootstrap via curl | sh --tui

## Status
Accepted

## Date
2026-11-09

## Context
Magpie must be installed on headless cloud VMs without Homebrew, without sudo where possible, and without GUI/WebKit/GTK dependencies. The standard installer supports `--tui` for terminal-only installation.

## Decision
Install Magpie using:
```
curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui
```
Then enable the web daemon. This is the **default on a fresh install**:
`MAGPIE_DAEMON=true`, which runs `magpie daemon install --web` and
`loginctl enable-linger $USER` for background operation without an active login
session. Disable it with `--no-magpie-daemon`; an explicit flag is honored in
interactive mode too (the daemon prompt is skipped when the flag was given).
When Magpie is **already installed**, the daemon step is skipped entirely: the
existing install is left as-is rather than being reconfigured.

## Alternatives Considered

### Desktop/GUI installer
- Pros: Full Magpie feature set
- Cons: Requires GTK/WebKit/X11, which headless VMs lack; requires sudo for system packages
- Rejected: Cannot run on headless cloud VMs

### Build from source
- Pros: Full control over build flags
- Cons: Requires Rust toolchain, build time, dependencies
- Rejected: Too heavy; installer already produces the correct binary

## Consequences
- Magpie binary lands in `~/.local/bin/magpie` without sudo
- Web daemon (port 3425/3430) runs as a user systemd service via linger on
  fresh installs; pre-existing Magpie installs are not reconfigured
- No GUI/WebKit dependencies pulled onto VMs
- Version on VMs may differ from the hub machine; version drift is warned but not auto-upgraded

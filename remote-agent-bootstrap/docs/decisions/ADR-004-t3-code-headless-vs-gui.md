# ADR-004: T3 Code headless vs GUI installation split

## Status
Accepted

## Date
2026-11-09

## Context
T3 Code ships two distinct installation targets:
- Headless CLI (`t3`) via `https://t3.codes/install.sh`, binary at `~/.local/bin/t3`, serves on port 3773.
- GUI desktop app (`t3code`) via GitHub Release `.deb`, binary at `/usr/bin/t3code`, includes Chrome-based renderer.

These are not interchangeable. The preflight must detect both independently, and installation must branch on `--t3=headless` vs `--t3=gui`.

## Decision
- Headless: `curl -fsSL https://t3.codes/install.sh | bash`, optional `systemctl --user` service for `t3 serve`.
- GUI: Download latest `T3-Code-*-<arch>.deb` from GitHub releases, install via `sudo apt-get install -y`.
- Preflight detects: `command -v t3`, otherwise `command -v t3code` or `/usr/bin/t3code` (it reports the first match, preferring the headless CLI), plus the system and user `t3code` systemd units, which are checked independently of the binary.

## Alternatives Considered

### Treat T3 Code as a single "installed" state
- Pros: Simpler preflight
- Cons: Cannot distinguish CLI vs GUI; dry-run would misleadingly report "INSTALLED" when only GUI exists and the user wanted headless daemon, or vice versa
- Rejected: Loses critical distinction needed for correct deployment decisions

## Consequences
- Fleet dry-run shows `CLI (headless)`, `CLI (daemon active)`, `GUI (/usr/bin/t3code)`, or `CLI(daemon) + GUI`
- `--t3=headless` and `--t3=gui` are independent flags; both can be selected
- GUI install requires `sudo apt` (may fail in restricted environments; reported as FAILED, not blocking other apps)

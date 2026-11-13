# PLAN: Extended `status.sh` reporting

> **Status: superseded in part.** The grouped status surface landed in
> ADR-005. The overview is now organised by top-level product group
> (`tailscale`, `magpie`, `t3`, `pi`, `dotfiles`) rather than by component,
> the narrow per-component drill-downs are gone, and the deploy has no
> opt-out flags. What remains open below is marked as such.

## Goal

Expand `status.sh` (and its remote probe) to report operational details that are currently missing but useful for fleet bootstrap and ongoing maintenance:

1. **Coding agent installation** (initially Pi agent) on each target.
2. **Dotfiles/config sync status** from `~/.pi/agent/dotfiles/.config` to `~/.config` on each target.
3. **Machine provisioning provenance**: whether a target was created/managed via provider SDK/API key (e.g. InstaBox) or is a manually provisioned/traditional host, with room for future cloud hosting providers.

This document records the intended scope and design so implementation can proceed incrementally without ambiguity.

## Current state (baseline)

- `status.sh` supports:
  - `overview`: compact `HOST | SSH | MAGPIE | T3 | TAILSCALE`
  - service drill-downs: `magpie`, `tailscale`, `t3`
- `scripts/probe.sh` runs remotely and already collects:
  - Magpie presence/provider/daemon/agents/version/sync signature
  - T3 presence/version/service/mode
  - Tailscale presence/state/IP/version
  - **Pi/coding-agent presence/version/extension count/runtime** (`pi` mode exists; overview/drill-down exposure is partial/inconsistent with README hints)
- `README.md` documents `./status.sh laptop-vm coding-agent` and `dotfiles` drill-downs, but current implementation does not fully expose these modes/columns. This plan should align docs, probe, and CLI.
- Provisioning metadata today is implicit:
  - InstaBox targets use `instabox:<name>` transport and managed SSH entries in `ssh.d/`
  - Traditional hosts are bare SSH names in `ssh_config`/`vms.txt`
  - No persisted "created by API/SDK" fact is surfaced in status output

## Proposed changes

### 1) Coding agent installation status

**What to report (per host):**
- `PRESENT`: installed/missing (`pi` on PATH, initially)
- `VERSION`: `pi --version` (head line)
- `RUNTIME`: e.g. `bun <ver>` or `node <ver>` if detectable
- `EXTENSIONS`: count of entries in `$HOME/.pi/agent/extensions` (directory or `.ts/.js` files), as a lightweight signal
- Optional future-proof field: agent name/kind (`pi`) to allow multiple coding agents later

**Where:**
- `scripts/probe.sh`: keep/extend `pi|coding-agent` mode output as a stable pipe-delimited schema.
- `status.sh`:
  - Add `coding-agent` (alias `pi`) drill-down table: `HOST | PRESENT | VERSION | EXTENSIONS | RUNTIME`
  - Consider adding a `PI/AGENT` column to `overview` (or keep overview compact and rely on drill-down; decide in implementation based on table width).

**Notes:**
- Detection must be read-only and best-effort; missing tools/dirs report `MISSING`/`-`, not failure.
- Do not assume a specific install location beyond PATH and `$HOME/.pi/agent`.

### 2) Dotfiles/config sync status (`~/.pi/agent/dotfiles/.config` → `~/.config`)

**What to report (per host):**
- Source presence: does `$HOME/.pi/agent/dotfiles/.config` exist? (indicates dotfiles repo/mirror staged on host)
- Sync state summary: `IN_SYNC` / `DRIFT` / `NO_SOURCE` / `NO_TARGET` / `UNKNOWN`
- Counts/details (best-effort): number of tracked files compared, mismatched files, missing-on-target, extra-not-tracked (optional)
- Last-applied hint if cheaply available (e.g. marker file written by `dotfiles-sync.sh`, if introduced); otherwise omit

**How to determine (probe-side, cheap & deterministic):**
- Compare relative file set and content hashes under `~/.pi/agent/dotfiles/.config` vs corresponding paths in `~/.config` (same mapping `dotfiles-sync.sh` applies).
- Use portable tools available on targets (`find`, `sha256sum`/`shasum`, `sort`); degrade gracefully if hash tools unavailable (fall back to size/mtime heuristic or report `UNKNOWN`).
- Limit scope to the tracked config tree (`.config` mirror) to avoid scanning the entire home directory.

**Where:**
- `scripts/probe.sh`: add `dotfiles` mode returning a compact summary, e.g. `source_present|state|tracked|mismatched|missing|marker` (exact schema to finalize).
- `status.sh`: add `dotfiles` drill-down table, e.g. `HOST | SOURCE | STATE | TRACKED | MISMATCHED | MISSING | NOTE`
- Optional: include a terse `DOTFILES` column in overview only if width remains readable.

**Notes:**
- "Synced" means target `$HOME/.config/<path>` matches the tracked source copy; do not conflate with git cleanliness on the control machine.
- Report drift factually; remediation remains `dotfiles-sync.sh` (not auto-fixed by status).

### 3) Machine provisioning provenance (SDK/API-key created vs manual)

**What to report (per host):**
- `PROVIDER/TRANSPORT`: e.g. `ssh` (traditional), `instabox`, future providers
- `PROVISIONED_VIA`: `api/sdk` / `manual` / `unknown`
- `MANAGED`: whether lifecycle/config is provider-managed by this toolkit (e.g. InstaBox `ssh.d/<name>.conf` present) vs hand-written
- Optional identifiers when known/safe: provider resource name/id, region/image (only if already stored locally; do not require extra API calls in default status path)

**How to determine (control-machine side, no secrets leaked):**
- Parse target syntax: `<transport>:<name>` implies provider transport.
- **InstaBox**: if target resolves via `lib/instabox.sh` conventions and `ssh.d/<name>.conf` exists under `$CONFIG_DIR/ssh.d/`, treat as API/SDK-managed sandbox created through `providers/instabox.sh` flow (or at least provider-managed). Distinguish "managed config present" from "created this session" if metadata is unavailable.
- **Traditional SSH**: bare host from `ssh_config`/`vms.txt` with no provider marker → `manual/unknown` (not API-created by this toolkit).
- **Future providers**: extend the same pattern — provider transport + provider state/metadata file under config dir indicates API/SDK-managed lifecycle.

**Persisted metadata (recommended, small and explicit):**
- When a provider lifecycle CLI creates/imports a machine, record a minimal local metadata record (e.g. `~/.config/remote-agent-bootstrap/state/<provider>/<name>.json` or a single TSV) with: `provider`, `name`, `created_via=api`, `created_at`, optional remote id. Mode 0600/0700 as appropriate; no API keys.
- `status.sh` reads this local state; it must not call provider APIs by default (keeps status fast/offline-friendly and avoids credential requirements). An opt-in `--refresh-provenance` could query APIs later.

**Where:**
- `status.sh`: new `provisioning` (or `fleet`) drill-down, e.g. `HOST | TRANSPORT | PROVISIONED_VIA | MANAGED | PROVIDER_REF | NOTE`
- Optionally include `TRANSPORT/PROVISIONED` in overview if space permits.

## CLI / UX shape (proposed)

- Keep existing modes working: `overview`, `magpie`, `tailscale`, `t3`
- Add/align modes: `coding-agent` (alias `pi`), `dotfiles`, `provisioning`
- Preserve `--help` output generated from header comments; update usage block accordingly
- `README.md`/`GUIDE.md` must match actual flags/modes/columns

## Implementation phases

1. **Probe schema & collection**
   - Finalize pipe-delimited output schemas for `coding-agent` and `dotfiles` in `scripts/probe.sh` (backward-compatible where possible).
   - Add robust, portable checks and safe defaults.
2. **Status rendering**
   - Add drill-downs in `status.sh` (`coding-agent`, `dotfiles`, `provisioning`).
   - Decide overview columns (balance signal vs width); update hints.
3. **Provisioning metadata**
   - Define local state/metadata format and write it from provider lifecycle flows (starting with InstaBox create/import paths).
   - Read/display in `status.sh` without live API calls.
4. **Docs & verification**
   - Update `README.md` and `GUIDE.md` examples.
   - `bash -n` on touched scripts; manual checks against `--help`, `overview`, and each drill-down with/without reachable targets.

## Non-goals / constraints

- No auto-remediation (status is observational).
- No mandatory provider API calls during `status.sh` default runs.
- No secret material in output or committed files.
- Keep scripts small, portable bash, consistent with ADR-001 (lean bootstrap, no framework creep).
- Extensible to future providers/coding agents without redesigning the transport interface.

## Open questions (to resolve during implementation)

- ~~Should `overview` grow columns (`PI`, `DOTFILES`, `PROV`) or remain minimal with stronger drill-down hints?~~ Resolved: the overview has one column per group, and the `PROV` column is gone — provenance is not a group and the overview carries only the reachability fact.
- Exact "IN_SYNC" definition when local-only files exist in `~/.config` outside the tracked mirror (ignore vs warn).
- Whether `dotfiles-sync.sh` should emit/write a lightweight "last applied" marker/signature to improve status accuracy.
- For InstaBox, can/should we distinguish "created by this toolkit via API" vs "adopted existing sandbox" purely from local evidence? (may require metadata at create/adopt time)

## Decision record

- **Recorded:** 2026-05-29
- **Decision:** Yes — capture this plan in `PLAN.md` now, then implement in phases (probe → status UI → provenance metadata → docs) to support coding-agent install visibility, dotfiles sync visibility, and SDK/API-key provisioning provenance in `status.sh`.

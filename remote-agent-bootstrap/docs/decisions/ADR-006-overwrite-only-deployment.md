# ADR-006: Overwrite-only deployment with timestamped backups

## Status
Accepted

## Date
2026-11-09

## Context
Deployments must bring every target machine into an exact 1:1 replica of the source machine's Library, provider, and agent configuration. Re-running must be safe and idempotent. The bundle replaces the target's `library.json` wholesale, including its `projects` metadata; the pre-deploy copy is kept as `library.json.bak-<timestamp>` for recovery.

## Decision
On every Library import:
1. Back up existing `~/.config/magpie/library.json` to `library.json.bak-<timestamp>`.
2. Overwrite `library.json` and `~/.config/magpie/library/` from the bundle (the previous `library.json` is retained as `library.json.bak-<timestamp>`).
3. Run `magpie library sync` so agents reload.
4. Re-install and enable RTK hooks for Claude Code, Codex, and Pi.

On every provider setup:
1. Remove existing `hub` provider if present, then `magpie provider add remote-magpie ... id=hub`.

On every agent setup:
1. Replay all agent model/thinking/effort commands from `agents-setup.sh`.

## Alternatives Considered

### Merge / incremental sync
- Pros: Preserves target-local customizations
- Cons: Cannot guarantee exact replica; stale entries accumulate; complex merge logic
- Rejected: Goal is exact replica, not merge

### Delete everything then recreate
- Pros: Guaranteed clean state
- Cons: Destroys target-local `projects` metadata and any non-bundle data
- Rejected: the bundle is authoritative; the timestamped backup is the recovery path

## Consequences
- Every deployment is overwrite-only for bundle-controlled data
- Target-local custom skills not in the bundle are purged (they are not part of the replica)
- Backups provide rollback path if a deployment introduces bad configuration
- `projects` metadata is replaced by the bundle, not preserved; recover it from `library.json.bak-<timestamp>` if needed

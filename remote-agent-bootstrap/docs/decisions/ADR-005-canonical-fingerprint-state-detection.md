# ADR-005: Canonical SHA-256 fingerprint for Library and Agent state detection

## Status
Accepted

## Date
2026-11-09

## Context
The initial dry-run implementation checked shallow presence (e.g., `skills > 0`) to decide if Library was "SYNCED". This failed to detect when individual skills, MCPs, subagents, or instructions were edited, removed, or added on a remote machine. The Magpie CLI offers no `magpie library diff` command.

## Decision
Compute a canonical SHA-256 fingerprint over the Library's skills, mcp, subagents, and instructions (sorted by name, JSON-serialized). Compare the local fingerprint against the remote machine's fingerprint. Similarly, stamp a hash of `agents-setup.sh` during agent setup and compare on subsequent dry-runs.

## Alternatives Considered

### Magpie CLI diff command
- Pros: Native, authoritative
- Cons: Does not exist in `magpie` CLI (v0.1.3371)
- Rejected: Not available

### Full file byte comparison of library.json
- Pros: Simple
- Cons: Fragile to key ordering, whitespace, and metadata fields that don't affect semantics
- Rejected: Canonical JSON fingerprint is more robust

## Consequences
- Dry-run shows `EXACT MATCH`, `DIFFERENT`, `NEEDS IMPORT`, or `NO MAGPIE` for Library
- Dry-run shows `EXACT MATCH`, `MODIFIED`, `NEEDS REPLAY`, or `NO MAGPIE` for Agent Routing
- Remote machine must have `python3` available for fingerprint computation (standard on Linux)
- Fingerprint is stored in `~/.config/magpie/.last_agents_setup_hash` for agent routing comparison

## Amendment: Home-directory path normalization (2026-11-09)

Initial fingerprinting compared raw JSON and reported `DIFFERENT` on `target-vm`
even though all 195 skills, 12 MCPs, 6 subagents, and 3 instructions were identical.
Root cause: `library.json` contains machine-specific absolute paths (e.g.,
`/home/<user>/.local/bin/magpie` on the hub vs `/data/home/.local/bin/magpie` on
the target). These paths differ by design across machines.

Fix: normalize home-directory prefixes to `~/` before hashing. The regex
`(^|\s)(/home/[^/\s]+|/data/home|/Users/[^/\s]+)` matches home paths at the start
of a string or after whitespace, covering Linux (`/home/<user>/`), Debian
alternatives (`/data/home/`), and macOS (`/Users/<user>/`). Applied recursively
to all string values in the canonical structure before SHA-256.

This preserves semantic drift detection (skill content, MCP commands, agent
assignments) while ignoring machine-specific path differences that are expected
and harmless (`magpie library sync` re-derives agent-facing symlinks from the
extracted library tree regardless of `source.dir`).

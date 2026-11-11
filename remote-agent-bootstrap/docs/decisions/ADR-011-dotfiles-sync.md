# ADR-011: Dotfiles Sync via pi-extensions Repo

## Status

Accepted — implemented and verified live on `target-vm` (2026-11-10).

## Context

The hub's `~/.config` was originally a git clone of the private repo
`github.com/tan-yong-sheng/dotfiles-config` (dcg + nono configs). That repo
was retired in favor of `dotfiles/` inside the pi-extensions repo
(`github.com/tan-yong-sheng/pi-extensions`), which is already synced to remotes
via `pi-extensions-sync.sh`.

The pi-extensions `dotfiles/` tree is a **$HOME mirror**: `dotfiles/<rel>` maps
to `$HOME/<rel>` on the target. `dotfiles/.config/dcg/config.toml` →
`~/.config/dcg/config.toml`.

## Decision

`dotfiles-sync.sh` reads `git -C ~/.pi/agent ls-files -- dotfiles/`, packages
the tracked files preserving their `$HOME`-relative paths, streams them as a
single tarball over one SSH connection (same ControlMaster socket as
`main.sh`), and applies them on the remote under `$HOME`.

Key properties:

1. **Source:** `~/.pi/agent/dotfiles/` — the pi-extensions repo's dotfiles
   tree, already versioned and synced.
2. **Data-driven:** whatever the repo tracks under `dotfiles/` syncs
automatically. Adding `dotfiles/.config/folder-A/` requires no script change.
3. **Top-level non-dotfiles excluded:** `dotfiles/README.md` is repo
   documentation, not a `$HOME` file — filtered out by the `^[^./]` rule so it
   never lands at `~/README.md` on a remote.
4. **Remote root is `$HOME`, not `~/.config`** — the `.config/` prefix is part
   of the mirrored path. An earlier version incorrectly used `~/.config` as
   the root, producing a nested `~/.config/.config/` on the remote.
5. **Safety:** `.git` excluded; `.bak-sync` backups on overwrite; `--prune`,
   `--dry-run`, `--list`, `--exclude <path>` all supported.
6. **Wired into `main.sh --deploy`** as an unconditional step after
   pi-extensions-sync, same non-fatal error handling.

### dotfiles-config retirement

The separate `dotfiles-config` repo and the first version of `dotfiles-sync.sh`
(reading from `~/.config`) are retired. The pi-extensions `dotfiles/` tree now
carries only the nono profiles that are actually shared (`base`, `pi`).

## Consequences

- `target-vm` has the hub's `dcg` config (4 rule packs + `config.toml` with
  custom rules, plus the `.gitignore`/`.kopiaignore` bookkeeping files) and the
  2 `nono` profiles at the correct `$HOME/.config/` paths — 10 tracked files.
- Verified: `dcg --robot test "git push --force origin main"` → `decision: deny`
  with `rule_id: core.git:push-force-long` — custom packs are live.
- Idempotent: second run reports `created=0 changed=0 unchanged=10`.
- `nono` profiles are inert on remotes (nono-sandbox needs `NONO_CAP_FILE`,
  per ADR-010) — future-proofing only.
- Deploy wall time: ~84s (dotfiles payload is 16K, negligible).

## Verification

Live on `target-vm` (Debian 13, x86_64), 2026-11-10:

- `./dotfiles-sync.sh --host target-vm` → `created=1 changed=1 unchanged=8`
  (first run after fixing the $HOME root bug)
- `./dotfiles-sync.sh --list` → 10 files, all under `.config/`, README excluded
- Remote `~/.config/dcg/config.toml` + 5 pack files present
- Remote `~/.config/nono/profiles/` → 10 JSON files + `projects/` dir
- Remote `~/.config/.config` → does not exist (nested-dir bug fixed)
- `dcg --robot test "git push --force origin main"` → `decision: deny`
- Full `./main.sh --deploy` → EXIT=0, dotfiles-sync step ran inline

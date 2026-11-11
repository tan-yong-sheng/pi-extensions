# ADR-007: Pi extension source sync from host git repo

## Status
Accepted

## Date
2026-11-09

## Context
The host keeps its Pi agent extensions in a git-tracked repository at
`~/.pi/agent` (`https://github.com/tan-yong-sheng/pi-extensions.git`). It tracks
only `.gitignore`, `README.md`, `settings.json`, and `extensions/` (175 files,
~3MB). The remote machines need the same extension set, but:

- The remote has **no `gh` CLI and no GitHub credentials** — only the control
  machine may hold auth.
- The host `extensions/` tree contains a ~453MB `node_modules/` that is a
  development-only artifact. Pi supplies its own 5 runtime peer deps
  (`@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`,
  `typebox`) at install time, so copying `node_modules` would be both wasteful
  and incorrect.
- Remote `~/.pi/agent` may hold files that are **not** in the host repo
  (e.g. Magpie-managed `extensions/magpie.ts`, `models.json`,
  `settings.json.before-magpie`). These must survive a sync.
- **Some tracked files are third-party owned.** `extensions/magpie.ts` begins with
  the marker comment `// magpie: written by magpie, and written again as its
  models change.` Magpie regenerates it on each machine as that machine's own
  model catalog changes. The host's copy is therefore *not* authoritative for a
  target — it encodes the host's model list, not the target's.

## Decision
Ship `pi-extensions-sync.sh` on the control machine. It:

1. Builds the file list from **git-tracked files only**
   (`git -C ~/.pi/agent ls-files extensions`), so `node_modules`, build output,
   and any untracked scratch are never candidates.
2. Excludes any `node_modules` path component as a second, explicit guard.
3. **Excludes third-party-owned files by content marker, not by filename.** A file
   whose first five lines contain `written by magpie` is Magpie-owned and is
   skipped. Detection by marker rather than by a hardcoded filename means a
   newly Magpie-owned extension is covered automatically, with no list to
   maintain. `--include-owned` overrides the exclusion; `--exclude <path>` adds
   further ad-hoc skips. Skipped files are listed in the run output.
4. Creates a gzipped tarball and streams it over a single `ssh` connection to
   the remote, where it is extracted and applied (no `scp`, no `/tmp` archive).
5. Runs a generated apply script on the remote that, for each tracked file:
   - refuses to write through a symlink anywhere below the target directory,
   - backs up an existing differing file to `<file>.bak-sync`,
   - creates missing parent directories,
   - copies the new content,
   - counts `created` / `changed` / `unchanged`.
6. A tracked file that is absent from the local working tree is fatal **unless**
   `--prune` is given: with `--prune` it stays in the manifest, is not copied,
   and the remote copy is deleted. It never scans the remote `extensions/`
   tree, so untracked remote files are untouched.
7. Cleans up all remote temporaries.

The remote never receives a GitHub token. The control machine's `gh` auth is
used only implicitly (the repo is already checked out locally); no credential
material crosses the wire — only file contents do.

## Alternatives Considered

### `git clone` / `git pull` on the remote
- Pros: Familiar VCS workflow, natural history
- Cons: Requires the remote to authenticate to GitHub (token/SSH key), which
  violates the "host-only auth" constraint; also clones the whole repo including
  any large/untracked content
- Rejected: Auth must stay on the control machine

### `rsync` the whole `extensions/` directory
- Pros: Simple, well understood
- Cons: Would copy `node_modules` (~453MB) unless carefully excluded; `--delete`
  semantics are easy to get wrong and could destroy remote-only files
- Rejected in favour of an explicit tracked-file manifest

### Bundle extensions into the Magpie Library bundle
- Pros: Single artifact, one deploy path
- Cons: Conflates two different ownership domains (Magpie Library vs Pi agent
  extensions); the Pi repo has its own versioning and lifecycle
- Rejected: Separate concerns, separate tools

## Consequences
- The remote's extension set becomes a byte-exact replica of the host's
  **tracked, non-third-party-owned** files; verified by SHA-256 spot checks.
- Untracked remote files (Magpie-managed `models.json`, `settings.json`) and
  **third-party-owned extensions** (`magpie.ts`) are preserved.
- Overwritten files leave a `.bak-sync` sibling for rollback.
- Re-running is idempotent: second run reports
  `created=0 changed=0 unchanged=174 pruned=0`.
- A bug in remote path expansion initially created a literal `~` directory
  (`/data/home/~`) because `${var#~/}` tilde-expands its pattern in bash. Fixed
  by positional stripping (`${var:2}`) plus a guard that refuses to write into a
  literal `~` path. This is why verification of the *actual remote file count*
  matters — the apply script reported `created=175` while writing to the wrong
  place.
- **Magpie ownership is detected by content marker, not by filename.** A
  denylist of filenames would need updating every time Magpie adds an
  extension; a marker check is self-maintaining.
- **Operator decision (option 1): `magpie.ts` stays git-tracked on the host.**
  The alternative was `git rm --cached` + `.gitignore` so the repo stops owning a
  Magpie-regenerated file. Rejected as cosmetic: the sync's content-marker
  exclusion is the real fix, and untracking would change the host's extensions
  repo for no functional gain. The host's copy is simply never consumed by any
  target.

## Verification
- `--list`: 174 synced files after the Magpie-owned exclusion (175 tracked
  minus `magpie.ts`).
- `--dry-run`: 784K payload, reports `Skipped (Magpie-owned): magpie.ts`.
- Live run on `target-vm`: `created=0 changed=0 unchanged=174 pruned=0`.
- Remote `find extensions -type f` = 175 (174 synced + the remote's own
  `magpie.ts`), `node_modules` dirs = 0, no stray `~` directory, no `.bak-sync`
  leftovers.
- The remote's `magpie.ts` SHA-256 is `389b8908…` (5422 B), i.e. the target's
  own Magpie-generated file, **not** the host's `1d279d70…` (5170 B). A prior
  version of this tool did overwrite it; the remote's original was restored from
  the `.bak-sync` copy and the exclusion now prevents recurrence.
- SHA-256 of `ai-memory-pi.ts` and `task-orchestrator/index.ts` identical on
  host and remote.
- Remote `settings.json` untouched (Magpie-managed).

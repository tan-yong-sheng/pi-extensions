# Installing external binary dependencies

Pi extensions use several CLI binaries underneath. Historically the only way
to get them was Homebrew (`brew install pueue`, `brew install dcg`, …). That
works fine on a laptop with Homebrew, but on a target without Homebrew — a
remote Linux box, a Docker container, a CI runner, a minimal dev machine —
there was no documented install path at all.

This repository now ships two scripts that close that gap:

- `lib/install-deps.ts` — downloads pinned GitHub releases directly to
  `~/.local/bin/`, verifying each SHA-256 checksum before placing it on disk.
- `lib/doctor.ts` — reports which binaries are present, which are missing,
  and how severely their absence hurts.

Homebrew still works exactly as before; nothing was removed or changed in
binary resolution. This is an **alternative**, not a replacement.

## Prerequisites

- **`bun`** — these scripts run under Bun. Install from
  `https://bun.sh` if you do not already have it.
- **`git`** — required by several guards, but not installable by these
  scripts. Install it through your system package manager (`apt`, `brew`,
  `choco`, …) first.
- On **macOS**, `tar` must be available (it ships with macOS).
- On **Linux** for `.deb` packages (`nono`), `sudo` and `dpkg-deb` are
  needed. `dpkg-deb` ships with Debian/Ubuntu; install it if missing.

## Quick start

Copy the extensions you want into your Pi extensions directory, then:

```sh
# See what would be installed without changing anything
bun run lib/install-deps.ts --dry-run

# Install every required binary
bun run lib/install-deps.ts

# Also install managed binaries herdr / nono (owned by third-party tools)
bun run lib/install-deps.ts --include-managed

# Install just one binary
bun run lib/install-deps.ts --only dcg
```

Then run the doctor to confirm everything is present:

```sh
bun run lib/doctor.ts
```

Expected output looks like:

```
=== Extension binary dependencies ===
  [OK     ] pueue      /home/user/.local/bin/pueue (v4.0.4)
  [OK     ] pueued     /home/user/.local/bin/pueued (v4.0.4)
  [OK     ] dcg        /home/user/.local/bin/dcg
  [MISSING] git        -
             impact: Guards cannot measure a diff, so they allow the action and warn once at session_start.
  [absent ] gh         -
             impact: The guard falls back to the remote default branch...

  required: 1 missing
  optional: 1 absent
  managed : 2 absent (owned by a third-party tool)
```

Exit code `0` means every **required** binary is present; exit `1` means at
least one required binary is missing and a corresponding extension will
degrade.

## What each flag does

| Flag | Effect |
|---|---|
| (none) | Install all **required** binaries that are missing. |
| `--dry-run` | Print the install plan (URLs) without downloading or writing anything. |
| `--include-managed` | Also try to install managed binaries (`herdr`, `nono`). Normally these are skipped because a third-party tool owns them. |
| `--only <name>` | Install just one binary by name (e.g. `--only pueue`). Resolves against the full contract, not just the required set. |
| `--help`, `-h` | Print usage. |

Unknown flags exit with code `2` before anything is installed.

## Where binaries go

Required binaries are installed to:

```
~/.local/bin/pueue
~/.local/bin/pueued
~/.local/bin/dcg
~/.local/bin/…
```

Pi resolves binaries lazily: an environment-variable override wins, then
known bin directories (including `~/.local/bin`), then `PATH`. So once
`~/.local/bin/` is on your `PATH` (it usually is), Pi picks them up
automatically.

| Binary | Env override | Default search path |
|---|---|---|
| `pueue` | `BG_TASKS_PUEUE_BIN` | `~/.local/bin`, then `PATH` |
| `pueued` | `BG_TASKS_PUEUED_BIN` | `~/.local/bin`, then `PATH` |
| `dcg` | `DCG_BIN` | `~/.local/bin`, then `PATH` |
| `gh` | `GH_BIN` | `PATH` only |
| `git` | `GIT_BIN` | `PATH` only |

## Homebrew vs direct install — which to use

**Use Homebrew** if you already have it (`brew install pueue` /
`brew install dicklesworthstone/tap/dcg`). Nothing about that path changed.

**Use `install-deps`** when Homebrew is not an option: Linux servers, CI,
Docker, or any machine where installing Homebrew itself is undesired.

## Verifying after install

1. `bun run lib/doctor.ts` — required binaries all `OK`.
2. Copy the extension files into `~/.pi/agent/extensions/` (see
   [extensions/README.md](README.md#install)).
3. Start Pi and run `/reload`.
4. Trigger each extension you copied (e.g. a `git commit` on `main` for the
   commit guard, or a destructive shell command for `dcg-guard.ts`).

A missing binary produces a startup warning, not a crash — if an extension
seems to do nothing, run the doctor first.

## Platform support

Direct install ships GitHub-release assets for:

| Platform | pueue | pueued | dcg | herdr | nono |
|---|---|---|---|---|---|
| macOS Intel (darwin-x86_64) | ✅ | ✅ | ✅ | — | — |
| macOS Apple Silicon (darwin-aarch64) | ✅ | ✅ | ✅ | — | — |
| Linux x86_64 | ✅ | ✅ | ✅ | ✅ | ✅ (.deb) |
| Linux ARM64 (aarch64) | ✅ | ✅ | ✅ | ✅ | ✅ (.deb) |

Where an asset does not exist for a platform, the doctor reports
`installable: false` for that binary and `install-deps` skips it.

## Security

- Every download is verified against a pinned SHA-256 before it is written.
  A mismatch aborts that binary and leaves any existing one untouched.
- Archives are extracted into a private `mkdtemp` staging directory under
  `/tmp`, not a predictable shared path. No other user can swap the archive
  between checksum verification and extraction.
- `.deb` packages are extracted and handed to `sudo dpkg -i`; `install-deps`
  never writes outside its own staging directory plus the final install
  location.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `doctor` reports `MISSING` after install | `~/.local/bin` not on `PATH`, or binary under a different name | Add `~/.local/bin` to `PATH`, or set the env override (table above) |
| SHA-256 mismatch | Downloaded bytes do not match the pin; possible transient corruption | Re-run `install-deps`; if it repeats, file an issue with the platform and binary name |
| `dpkg -i failed (needs sudo)` | `nono` deb requires root | Run with `sudo`, or install `nono` through your package manager instead |
| `no release asset for platform` | Your OS/arch has no pinned asset | Install manually from the upstream project named in `DEPENDENCIES.md` |
| Extension still inactive after install | `lib/` not copied alongside the extension | Copy the whole `lib/` directory (see [extensions/README.md](README.md#install)) |

## See also

- `extensions/DEPENDENCIES.md` — human-readable map of which binary each extension needs.
- `extensions/lib/binary-deps.ts` — the machine-readable contract (the source of truth these scripts read).
- `extensions/lib/resolve-bin.ts` — how Pi resolves binaries at runtime.

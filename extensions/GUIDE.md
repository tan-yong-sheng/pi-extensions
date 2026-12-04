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
- **`tar` with xz support** — needed to extract `dcg` on **both** macOS and
  Linux. It ships with macOS and is usually present on Linux; without xz
  support the extraction fails.
- **`sudo`, `dpkg-deb` and `dpkg`** are only needed if a dependency ships
  as a `.deb` package — none of the current binaries do; the installer
  still supports that path (`dpkg-deb -x` extracts, `sudo dpkg -i`
  installs) for managed binaries added later.

## Quick start

Copy the extensions you want into your Pi extensions directory. The scripts
live in `lib/` alongside them, so run them **from that directory** — the one
containing `lib/`:

```sh
# See what would be installed without changing anything
bun lib/install-deps.ts --dry-run

# Install every required binary
bun lib/install-deps.ts

# --include-managed installs binaries marked `managed` in the contract;
# none are defined today, so the flag currently changes nothing

# Install just one binary
bun lib/install-deps.ts --only dcg
```

Then run the doctor to confirm everything is present:

```sh
bun lib/doctor.ts
```

Inside this repository the same scripts are also registered as `package.json`
scripts, so `bun run install-deps` and `bun run doctor` work when you are in
this repository's `extensions/` directory. Use the `bun lib/...` form above
when you have copied the files to your own Pi extensions directory, where
there is no `package.json`.

Expected output looks like:

```
=== Extension binary dependencies ===
  [OK     ] pueue      /home/user/.local/bin/pueue (v4.0.4)
  [OK     ] pueued     /home/user/.local/bin/pueued (v4.0.4)
  [OK     ] dcg        /home/user/.local/bin/dcg
  [MISSING] git        -
             impact: Guards cannot measure a diff, so they allow the action and warn once at session_start.
  [absent ] node       -
             impact: A background subagent is refused at dispatch: install Node.js (>=22.19) or Bun and ensure one is on PATH. ...

  required: 1 missing
  optional: 1 absent
  managed : 0 absent (owned by a third-party tool)
```

Exit code `0` means every **required** binary is present; exit `1` means at
least one required binary is missing and a corresponding extension will
degrade.

## What each flag does

| Flag | Effect |
|---|---|
| (none) | Install all **required** binaries that are missing. |
| `--dry-run` | Print the install plan (URLs) without downloading or writing anything. |
| `--include-managed` | Also try to install binaries marked `managed` in the dependency contract. None are defined today — a third-party tool owns both the binary and the extension file when one is added, so they are skipped by default. |
| `--only <name>` | Act on just one binary by name (e.g. `--only pueue`). Resolves against the full contract, not just the required set. A **non-required** name with no automated install recipe (`node`, `gh`) is reported as skipped — the installer cannot fetch those. A missing **required** dependency such as `git` is reported as failed, because the contract promises the required set is present. |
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
known bin directories, then `PATH`. `~/.local/bin` is one of the known
directories, so binaries placed there are found whether or not that
directory is on your `PATH`.

| Binary | Env override | How it is found |
|---|---|---|
| `pueue` | `BG_TASKS_PUEUE_BIN` | Known bin directories, then `PATH` |
| `pueued` | `BG_TASKS_PUEUED_BIN` | Known bin directories, then `PATH` |
| `dcg` | `DCG_BIN` | Known bin directories, then `PATH` |
| `git` | `GIT_BIN` | Known bin directories, then `PATH` |

The known directories are `~/.local/bin` and `~/bin` everywhere, plus
`/opt/homebrew/bin` and `/usr/local/bin` on macOS, and
`/home/linuxbrew/.linuxbrew/bin`, `/usr/local/bin` and `/usr/bin` on Linux.

## Homebrew vs direct install — which to use

**Use Homebrew** if you already have it (`brew install pueue` /
`brew install dicklesworthstone/tap/dcg`). Nothing about that path changed.

**Use `install-deps`** when Homebrew is not an option: Linux servers, CI,
Docker, or any machine where installing Homebrew itself is undesired.

## Verifying after install

1. `bun lib/doctor.ts` — required binaries all `OK`.
2. Copy the extension files into `~/.pi/agent/extensions/` (see
   [extensions/README.md](README.md#install)).
3. Start Pi and run `/reload`.
4. Trigger each extension you copied (e.g. a `git commit` on `main` for the
   commit guard, or a destructive shell command for `dcg-guard.ts`).

A missing binary does not crash Pi, but how it shows up depends on the
extension. Most warn at startup. **`dcg-guard.ts` does not** — it fails
open by design, so without `dcg` it silently allows every command and
nothing tells you the destructive-command protection is off. Check the
doctor first whenever an extension seems to do nothing.

## Platform support

Direct install ships GitHub-release assets for:

| Platform | pueue | pueued | dcg |
|---|---|---|---|
| macOS Intel (darwin-x86_64) | ✅ | ✅ | ✅ |
| macOS Apple Silicon (darwin-aarch64) | ✅ | ✅ | ✅ |
| Linux x86_64 | ✅ | ✅ | ✅ |
| Linux ARM64 (aarch64) | ✅ | ✅ | ✅ |

Where an asset does not exist for a platform, the doctor reports
`installable: false` for that binary and `install-deps` skips it.

## Security

- Every download is verified against a pinned SHA-256 before it is written.
  A mismatch aborts that binary and leaves any existing one untouched.
- Archives are extracted into a private `mkdtemp` staging directory under
  `/tmp`, not a predictable shared path. No other user can swap the archive
  between checksum verification and extraction.
- `.deb` packages are extracted into the private staging directory and then
  handed to `sudo dpkg -i`. That install is **system-wide**: `dpkg` places
  the package's files and updates the system package database, so it
  writes beyond the single binary path. `install-deps` itself only writes
  inside its staging directory; the rest is dpkg's doing, which is why
  it needs root.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `doctor` reports `MISSING` after install | The file is not in a known bin directory, is not runnable, or has a different name | `~/.local/bin` is searched directly, so being on `PATH` is not the issue — check the file name and permissions, or set the env override (table above) |
| SHA-256 mismatch | Downloaded bytes do not match the pin; possible transient corruption | Re-run `install-deps`; if it repeats, file an issue with the platform and binary name |
| `dpkg -i failed (needs sudo)` | a `.deb`-packaged dependency requires root | Run with `sudo`, or install the binary through your package manager instead |
| `no release asset for platform` | Your OS/arch has no pinned asset | Install manually from the upstream project named in `DEPENDENCIES.md` |
| Extension still inactive after install | `lib/` not copied alongside the extension | Copy the whole `lib/` directory (see [extensions/README.md](README.md#install)) |

## See also

- `DEPENDENCIES.md` — human-readable map of which binary each extension needs.
- `lib/binary-deps.ts` — the machine-readable contract (the source of truth these scripts read).
- `lib/resolve-bin.ts` — how Pi resolves binaries at runtime.
- `README.md` — which extensions to copy and what each one does.

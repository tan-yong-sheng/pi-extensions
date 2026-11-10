# ADR-010: Extension Binary Dependencies

## Status

Accepted — implemented and verified live on `target-vm` (2026-11-10).

## Context

The Pi extensions synced to remote targets depend on external CLI binaries that
Pi itself does not provide. Before this change a remote could receive a complete,
byte-identical copy of the extension sources and still have silently degraded
behaviour, because nothing checked whether the binaries those extensions shell
out to were present.

Measured on `target-vm` before the fix: `git`, `gh`, `bash`, `node` and `rtk`
were present; `pueue`, `pueued`, `dcg`, `ai-memory`, `herdr` and `nono` were not.

Two of those absences matter:

- **`dcg-guard.ts` fails open.** With no `dcg` binary the extension returns
  `{blocked:false}` for every command, so a remote had *no* destructive-command
  protection at all while appearing configured.
- **`task-orchestrator/` needs `pueue`.** Without it, background task delegation
  has no backend.

`nono-sandbox.ts` and `herdr-agent-state.ts` are different in kind: both are inert
unless an environment variable that only their own host sets is present
(`NONO_CAP_FILE`, `HERDR_ENV=1` + `HERDR_SOCKET_PATH`). Installing those binaries
on a remote does not make the extensions active, so treating them as install
requirements would be misleading.

## Decision

### 1. One machine-readable contract

`lib/binary-deps.ts` in the extensions repo holds a `BINARY_DEPENDENCIES` array.
Each entry carries: `name`, `label`, `purpose`, `consumers`, `severity`,
`envVar`, and an `install` block (`kind`, per-platform `assets` with pinned
versions and SHA-256 digests, `envOverride`).

Severity is a closed vocabulary:

| Severity | Meaning | Doctor behaviour |
| --- | --- | --- |
| `required` | Extension is broken or unsafe without it | missing → exit 1 |
| `optional` | Feature degrades, nothing breaks | reported, exit unaffected |
| `managed` | Owned by a third-party tool that also overwrites the extension | reported only under `--all` |

`required` today: `pueue`, `pueued`, `dcg`, `git`.
`optional`: `gh`. `managed`: `herdr`, `nono`, `rtk`.

This deliberately mirrors the existing `MANAGED_BY_THIRD_PARTY` /
`HOST_PACKAGES` pattern in `lib/managed.ts` rather than inventing a second
mechanism. `lib/binary-deps.test.ts` pins `DEPENDENCIES.md` to the contract so
the prose and the code cannot drift.

### 2. `package.json` `dependencies` stays untouched

These are **binaries**, not npm packages. The repo's existing warning — that host
packages must remain in `peerDependencies`/`devDependencies` only — still holds.
Adding them to `dependencies` would make `bun install` try to fetch them as
packages and would break the deliberate no-`node_modules` sync.

### 3. `doctor` is read-only, `install-deps` is the only writer

- `bun run doctor` resolves each binary through the **same `resolveExecutable`
  seam the extensions use**, so its answer matches runtime behaviour instead of
  guessing at PATH rules. Exits 1 when a `required` binary is missing.
- `bun run install-deps` downloads pinned GitHub releases, verifies SHA-256
  **before** installing, and stages via rename so a partial download can never
  appear as a complete binary.

### 4. Install recipes must not assume Homebrew

Debian targets have no Homebrew. Every recipe is a pinned release URL plus
SHA-256, installed to `~/.local/bin`. This is why `DEPENDENCIES.md`'s previous
`brew install ...` instructions were useless on targets and are now generated
from the contract instead.

### 5. `main.sh` stages the installer out-of-band

`pi-extensions-sync.sh` syncs **git-tracked files only** (`git ls-files`). The
installer therefore cannot rely on being synced. `main.sh` copies
`install-deps.ts`, `binary-deps.ts`, `resolve-bin.ts` and `doctor.ts` directly
from the host working tree to `/tmp/deps/lib` on the target and runs
`bun run install-deps` there during bootstrap (step 10, `--deps`, default on).

Failure is loud but non-fatal: the deploy reports
`Extension Deps: MISSING (pueue, dcg) — task-orchestrator and dcg-guard will not work`
rather than claiming success.

## Consequences

- A fresh remote now gets working `pueue`/`dcg` without manual steps.
- `dcg-guard` no longer silently fails open on targets.
- **Gap:** until the new `lib/*.ts` files are committed, `pi-extensions-sync.sh`
  will not carry `doctor.ts`/`binary-deps.ts` to targets, so `bun run doctor`
  is unavailable there. The *installer* is unaffected because `main.sh` stages it
  directly. Committing closes this.
- `herdr` and `nono` remain uninstalled on remotes by design; their extensions
  are inert there regardless.
- Adding a future binary dependency is a one-entry change to
  `BINARY_DEPENDENCIES` plus its consumers — no new installer code.

## Verification

Live on `target-vm` (Debian 13, x86_64), 2026-11-10:

- Binaries removed, then `./main.sh --deploy` → `Extension Deps: OK`,
  `installed: 3, failed: 0` (`pueue`, `pueued`, `dcg`).
- `pueue 4.0.4` / `pueued 4.0.4` / `dcg 0.16.0`.
- `dcg --robot test` returns exit 1 for a destructive command and 0 for a benign
  one — matching the contract `dcg-guard.ts` depends on.
- `pueue status --json` returns parseable JSON, confirming the daemon contract
  `task-orchestrator/backend/pueue-process.ts` uses.
- `bun test` in the extensions repo: 1557 pass, 0 fail.
- `fallow dead-code`: clean.

Not verified: the `sdk-gate` (`bun run gate`) fails in this environment because
the `pi` shim cannot execute under the sandbox (`/usr/bin/env: bad interpreter:
Permission denied`). Confirmed pre-existing by reproducing on the unmodified
tree.

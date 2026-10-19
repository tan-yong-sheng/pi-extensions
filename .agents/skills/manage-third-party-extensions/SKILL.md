---
name: manage-third-party-extensions
description: Maintain the third-party-managed Pi extension list (MANAGED_BY_THIRD_PARTY in lib/managed.ts) and keep every derived exclusion in sync. Use when adding or removing a repo-root .ts owned by an external tool (Orca, herdr, vp, nono, dcg, ...) that is overwritten on reinstall, or when lib/managed-coverage.test.ts reports an uncovered or stale path.
---

# Managed extensions

Third-party tools (Orca IDE, herdr, vision-proxy, nono, dcg) generate or own
extension files at the repo root and overwrite them on reinstall. Those files
must stay out of typecheck, the SDK gate, `ocr` review, and fallow.
`lib/managed.ts` `MANAGED_BY_THIRD_PARTY` is the single source of truth; every
other list is derived from it. A second hand-maintained copy is how a managed
file silently drifts out of an exclusion set.

Do not hand-edit a managed file to fix a bug — a fix goes to the owning project
(the `upstream` field). This skill is about the *list* and its exclusions, not
the managed code.

## The sync surface (all derived from `lib/managed.ts`)

| where | what | how kept in sync |
|---|---|---|
| `lib/managed.ts` | `MANAGED_BY_THIRD_PARTY` entry `{ path, owner, upstream }` | **edit this first** — source of truth |
| `.fallowrc.json` | add to `entry` **and** `ignorePatterns` | hand-edit; the coverage test pins union membership (path in `entry` ∪ `ignorePatterns`) |
| `.opencodereview/rule.json` | path in `exclude` (exact, or extend a glob like `orca-*.ts`) | hand-edit; test-pinned |
| `tsconfig.generated.json` | `exclude` (typecheck) | **generated** — `bun run gate`; never hand-edit, not committed |
| `DEPENDENCIES.md` | one row: dependency / source / install + "managed by X, do not hand-edit" | keep consistent |

Managed files are tracked in git, so no `.gitignore` edit is needed. Only
`rule.json` `exclude` uses a glob (`orca-*.ts`) that auto-covers a new Orca
file; `lib/managed.ts`, `.fallowrc.json` (both `entry` and `ignorePatterns`),
and the generated tsconfig are exact lists, so a new `orca-*` file still needs
explicit entries in each of those three.

## Add a managed path

1. `lib/managed.ts`: add `{ path: "new-file.ts", owner, upstream }` to
   `MANAGED_BY_THIRD_PARTY`.
2. `.fallowrc.json`: add `new-file.ts` to **both** `entry` and
   `ignorePatterns` (`unused-files: error` reports unlisted files and
   `fallow fix` may delete them; the existing managed entries live in both).
   The coverage test pins only union membership, so the path must be in at
   least one list — keep both, as the existing entries do.
3. `.opencodereview/rule.json` `exclude`: add `new-file.ts`, or confirm an
   existing glob (e.g. `orca-*.ts`) already covers it.
4. `bun run gate` — regenerates `tsconfig.generated.json` from `lib/managed.ts`.
   Do not add `exclude` to `tsconfig.json`: a child `exclude` replaces the
   parent's and drops every managed exclusion.
5. `DEPENDENCIES.md`: add the doc row.
6. Verify: `bun test lib/managed-coverage.test.ts` (all asserts must pass),
   then `bun run validate` before pushing.

## Remove a managed path

Reverse the steps: drop it from `lib/managed.ts`, `.fallowrc.json`
(entry + ignorePatterns), `.opencodereview/rule.json` `exclude`, and the
`DEPENDENCIES.md` row; delete the file; `bun run gate`. If a config still lists
a removed path, the test's "resolves on disk" direction fails — that is the
drift catch. Fix the config, not the test.

## The guard

`lib/managed-coverage.test.ts` pins both directions:
- every `MANAGED_BY_THIRD_PARTY` path is covered by `.fallowrc.json`, the
  generated tsconfig, **and** `.opencodereview/rule.json`;
- every plain config path resolves on disk (no stale entries).

Run it to finish any add or remove. Never edit it to make a run pass.

## Commands

- `bun test lib/managed-coverage.test.ts` — fast sync check
- `bun run gate` — regenerate `tsconfig.generated.json` from `lib/managed.ts`
  and typecheck the SDK seam
- `bun run validate` — full pre-push gate (typecheck + gate + watch-sdk + test)

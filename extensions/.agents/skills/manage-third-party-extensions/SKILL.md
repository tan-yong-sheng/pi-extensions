---
name: manage-third-party-extensions
description: Maintain the third-party-managed Pi extension list (MANAGED_BY_THIRD_PARTY in lib/managed.ts) and keep every derived exclusion in sync. Use when adding or removing a repo-root .ts owned by an external tool (Orca, herdr, vp, nono, dcg, ...) that is overwritten on reinstall, or when lib/managed-coverage.test.ts reports an uncovered or stale path.
---

# Managed extensions

Third-party tools (Orca IDE, herdr, vision-proxy, nono, dcg, rtk, ai-memory)
generate or own extension files at the repo root and overwrite them on
reinstall. Those files must stay out of typecheck, the SDK gate, `ocr` review,
and fallow.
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
| repo-root `.opencodereview/rule.json` | path in `exclude` — repo-root-relative, so prefix `extensions/` (exact, or extend a glob like `extensions/orca-*.ts`) | hand-edit; test-pinned |
| `tsconfig.generated.json` | `exclude` (typecheck) | **generated** — `bun run gate`; never hand-edit, not committed |
| `DEPENDENCIES.md` | one row: dependency / source / install + "managed by X, do not hand-edit" | keep consistent |

Managed files stay **tracked** in git, so no `.gitignore` edit is needed for
them — and they must stay tracked, because a fresh clone has to contain the
extensions `README.md` and `DEPENDENCIES.md` describe. Only `rule.json`
`exclude` uses a glob (`orca-*.ts`) that auto-covers a new Orca file;
`lib/managed.ts`, `.fallowrc.json` (both `entry` and `ignorePatterns`), and the
generated tsconfig are exact lists, so a new `orca-*` file still needs explicit
entries in each of those three.

## Local edits are hidden: `skip-worktree`

The managed files carry `git update-index --skip-worktree`, so a local edit to
one produces **no `git status` entry and no diff**. That is deliberate —
the tools rewrite these files, so their contents are not ours to review — but it
means an edit can be silently lost from a commit.

    git ls-files -v | grep '^S '      # which paths are marked
    git update-index --no-skip-worktree orca-prefill.ts   # to see it again
    git update-index --skip-worktree   orca-prefill.ts    # to hide it again

Two consequences worth knowing:

- The flag lives in `.git/index`, not in history. A fresh clone, and every
  additional worktree, does **not** inherit it; re-run the `--skip-worktree`
  command there if you want the same silence.
- A merge that genuinely changes a marked file refuses with "would be
  overwritten by merge". Clear it with `--no-skip-worktree` first, merge, then
  re-apply. Prefer `skip-worktree` over `assume-unchanged`: the latter is a
  performance hint git is free to ignore, and does not survive an index refresh
  reliably.

`rtk.ts` was a different case once: it was removed (`1cdba96`) and kept on
disk without re-entering the repo, which is why it was untracked and ignored.
It came back as a managed extension (`55d9f3c`), so it is tracked like the
rest — do not add the tracked managed files to `.gitignore`, which has no
effect on a tracked path and would be a misleading no-op.

## Add a managed path

1. `lib/managed.ts`: add `{ path: "new-file.ts", owner, upstream }` to
   `MANAGED_BY_THIRD_PARTY`.
2. `.fallowrc.json`: add `new-file.ts` to **both** `entry` and
   `ignorePatterns` (`unused-files: error` reports unlisted files and
   `fallow fix` may delete them; the existing managed entries live in both).
   The coverage test pins only union membership, so the path must be in at
   least one list — keep both, as the existing entries do.
3. repo-root `.opencodereview/rule.json` `exclude`: add `extensions/new-file.ts`,
   or confirm an existing glob (e.g. `extensions/orca-*.ts`) already covers it.
4. `bun run gate` — regenerates `tsconfig.generated.json` from `lib/managed.ts`.
   Do not add `exclude` to `tsconfig.json`: a child `exclude` replaces the
   parent's and drops every managed exclusion.
5. `DEPENDENCIES.md`: add the doc row.
6. Verify: `bun test lib/managed-coverage.test.ts` (all asserts must pass),
   then `bun run validate` before pushing.

## Remove a managed path

Reverse the steps: drop it from `lib/managed.ts`, `.fallowrc.json`
(entry + ignorePatterns), repo-root `.opencodereview/rule.json` `exclude`, and the
`DEPENDENCIES.md` row; delete the file; `bun run gate`. If a config still lists
a removed path, the test's "resolves on disk" direction fails — that is the
drift catch. Fix the config, not the test.

## The guard

`lib/managed-coverage.test.ts` pins both directions:
- every `MANAGED_BY_THIRD_PARTY` path is covered by `.fallowrc.json`, the
  generated tsconfig, **and** the repo-root `.opencodereview/rule.json`;
- every plain config path resolves on disk (no stale entries).

Run it to finish any add or remove. Never edit it to make a run pass.

## Commands

- `bun test lib/managed-coverage.test.ts` — fast sync check
- `bun run gate` — regenerate `tsconfig.generated.json` from `lib/managed.ts`
  and typecheck the SDK seam
- `bun run validate` — full pre-push gate (typecheck + gate + watch-sdk + test)

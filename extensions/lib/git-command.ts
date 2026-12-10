// lib/git-command.ts
//
// Shared Git command models, directory tracking, and alias resolution.
// Central seam for git-trunk-commit-guard and git-branch-move-guard so
// feature extensions do not depend horizontally on each other.

import { isAbsolute, resolve } from "node:path";
import { base } from "./shell-command-name.ts";
import { splitTokens } from "./shell-tokenize.ts";

/**
 * Read-only view over the protected trunk branch names.
 *
 * A bare `Set` behind a `ReadonlySet` annotation is not enough: the type is
 * erased at runtime, so any importer (or a `Set<string>` cast) could still call
 * `add`/`delete`/`clear` and silently change which branches every guard
 * protects. This view keeps the members in a private field and exposes only
 * the reading half of the interface, so the mutators do not exist on the
 * object at all.
 */
class ProtectedBranches implements ReadonlySet<string> {
  readonly #members: ReadonlySet<string> = new Set([
    "main",
    "master",
    "release",
    "production",
  ]);

  get size(): number {
    return this.#members.size;
  }

  has(value: string): boolean {
    return this.#members.has(value);
  }

  forEach(
    callbackfn: (value: string, value2: string, set: ReadonlySet<string>) => void,
    thisArg?: unknown,
  ): void {
    // Never hand the backing set out as the callback's third argument:
    // `Set.prototype.forEach` passes the real `Set` there, and a cast of that
    // value would reach `add`/`delete`/`clear`. Callers get this read-only
    // view instead, so the policy stays closed even through a cast.
    this.#members.forEach((value) => {
      callbackfn.call(thisArg, value, value, this);
    });
  }

  entries() {
    return this.#members.entries();
  }

  keys() {
    return this.#members.keys();
  }

  values() {
    return this.#members.values();
  }

  [Symbol.iterator]() {
    return this.#members.values();
  }
}

/** Canonical protected trunk branches across git guards. */
export const PROTECTED_BRANCHES: ReadonlySet<string> = new ProtectedBranches();

/** Values we cannot resolve statically → fail closed. */
export function isUnresolvableTarget(val: string): boolean {
  if (!val) return false;
  return val.includes("$") || val.includes("`") || val.includes("*") || val.includes("?");
}

export function homeDir(): string | null {
  return process.env.HOME || process.env.USERPROFILE || null;
}

/** Cwd state threaded through a command: the best statically-resolved path. */
export interface CwdState {
  path: string;
  unresolved?: string;
  /** `pushd`-pushed directories, newest last. */
  stack?: string[];
}

/**
 * Executable name of a token: last `/` segment, with a trailing `.exe`
 * dropped so `cd.exe`/`git.exe` read as `cd`/`git`.
 *
 * One owner for command recognition: `applyCd` decides pushd/popd behaviour
 * from exactly this answer, so a divergent second copy would make the tracked
 * cwd (and therefore which repo a guard looks up) disagree with the caller's
 * own gate. That gate is what decides whether a guarded command is blocked.
 *
 * Re-exported from `shell-command-name.ts`, which owns it: `rtk-command`
 * needs the same answer, and it sits on the other side of an import chain
 * that would otherwise close into a cycle through this module.
 */
export { base };

/** True when a token carries shell syntax the scanner cannot resolve: a
 * substitution, glob, or expansion the shell fills in at run time. */
export function isOpaque(token: string): boolean {
  return /[`$<(~*?\[]/.test(token);
}

/** The cwd a wrapped command's payload runs under once carried `env -C`
 * dirs are applied. Opaque dirs fail closed; an already-unresolved base
 * stays unresolved. */
export function cwdWithWorkDir(cwd: CwdState, workDir: string | undefined): CwdState {
  if (workDir === undefined) return cwd;
  if (isOpaque(workDir)) {
    return { path: cwd.path, unresolved: cwd.unresolved ?? "unresolvable repository target" };
  }
  if (cwd.unresolved !== undefined) return cwd;
  if (cwd.path === "") return { path: workDir };
  return { path: resolve(cwd.path, workDir) };
}

/**
 * Resolve `cd`/`pushd`/`popd` to a new cwd, skipping options (`-L`/`-P`/`-e`,
 * `--`, `pushd +N`). Bare `cd` → `$HOME`; `cd -` / bare `pushd` (previous
 * dir / stack rotation) are unknowable — the cwd is left unchanged.
 */
/**
 * Resolve `cd`/`pushd`/`popd` to a new cwd, skipping options (`-L`/`-P`/`-e`,
 * `--`, `pushd +N`). Bare `cd` → `$HOME`; `cd -` / bare `pushd` (previous
 * dir / stack rotation) are unknowable — the cwd is left unchanged, a
 * documented ceiling. A destination the shell would expand (`$VAR`,
 * `$(...)`, glob) cannot be resolved here; guessing a path makes the
 * branch lookup error out and wrongly allow the commit, so the destination
 * is marked unresolved and guarded sites under it fail closed. A no-op cd
 * (`cd ""`, which fails in a real shell) preserves the previous marker: the
 * cwd did not change. `pushd <dir>` pushes the current path and cds; `popd`
 * restores the newest pushed entry, or marks unresolved when the stack is
 * empty or a `+N` rotation reorders entries the scanner never saw pushed.
 */
export function applyCd(toks: string[], cur: CwdState): CwdState {
  const cmd = base(toks[0]);
  const isPushd = cmd === "pushd";
  const isPopd = cmd === "popd";
  const stack = cur.stack === undefined ? [] : [...cur.stack];
  if (isPopd) {
    // `popd [+N] [dir]`: any argument form reorders or names entries the
    // scanner may never have seen pushed — unknowable, fail closed. Bare
    // `popd` restores the newest pushed entry, or fails closed on an empty
    // stack (it would pop the real shell's stack, which we lack).
    const args = toks.slice(1).filter((a) => a !== "--" && a !== "-L" && a !== "-P" && a !== "-e" && a !== "-n");
    if (args.length > 0) return { path: cur.path, unresolved: "popd with arguments", stack };
    const prev = stack.pop();
    if (prev === undefined) return { path: cur.path, unresolved: "popd on an empty directory stack", stack };
    return { path: prev, stack };
  }
  let i = 1;
  let sawRotation = false;
  while (i < toks.length) {
    const a = toks[i];
    if (a === "--") {
      i++;
      break;
    }
    if (isPushd && /^\+[0-9]+$/.test(a)) {
      // `pushd +N`: rotates entries the scanner never saw pushed —
      // unknowable even with a destination, so fail closed below.
      sawRotation = true;
      i++;
      continue;
    }
    if (a === "-L" || a === "-P" || a === "-e" || a === "-n") {
      i++;
      continue;
    }
    break;
  }
  const dest = toks[i];
  // `pushd +N` rotates entries the scanner never saw pushed — unknowable
  // even with a destination, so fail closed before resolving anything.
  if (isPushd && sawRotation) {
    return { path: cur.path, unresolved: "pushd rotation", stack };
  }
  // No argument (bare `cd`) → $HOME. An empty *quoted* argument (`cd ""`)
  // fails in a real shell and leaves cwd unchanged — not $HOME.
  if (dest === undefined) {
    if (!isPushd) {
      const home = homeDir();
      if (home) return { path: home, stack };
    }
    return { ...cur, stack };
  }
  if (dest === "" || dest === "-") return { ...cur, stack };
  if (isUnresolvableTarget(dest)) return { path: cur.path, unresolved: `${cmd} ${dest}`, stack };
  if (cur.unresolved !== undefined && !isAbsolute(dest) && !dest.startsWith("~")) {
    // Relative destination on an unresolved base (`cd "$X" && cd sub`):
    // the result is relative to the unexpanded `$X`, not the recorded path —
    // keep the marker so guarded sites under it fail closed. Only an absolute
    // destination (or `~`, which anchors at $HOME) re-establishes a known cwd.
    return { path: cur.path, unresolved: cur.unresolved, stack };
  }
  if (dest.startsWith("~")) {
    const home = homeDir();
    if (home && (dest === "~" || dest.startsWith("~/"))) {
      const path = resolve(home, dest.slice(dest.startsWith("~/") ? 2 : 1));
      if (isPushd) stack.push(cur.path);
      return { path, stack };
    }
    return { ...cur, stack };
  }
  const path = resolve(cur.path, dest);
  if (isPushd) stack.push(cur.path);
  return { path, stack };
}

/**
 * Extract `alias.name=body` from `-c` globals in order of occurrence.
 *
 * Not exported: the returned Map is mutable, and a caller holding it could
 * rewrite the aliases a guard resolves against. Only `expandCommandAlias`
 * in this module consumes it.
 */
function commandAliases(globals: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < globals.length - 1; i++) {
    if (globals[i] !== "-c") continue;
    const m = /^alias\.([^=]+)=([\s\S]*)$/.exec(globals[i + 1]);
    if (m) out.set(m[1], m[2]);
  }
  return out;
}

/** Real git subcommand names an in-command alias can never replace: git
 * ignores an alias that shadows a builtin and runs the builtin instead
 * (so `git -c alias.status=commit status` still runs `status`). Best-effort
 * porcelain-plus-common-plumbing list; a missing obscure name degrades to
 * expanding an alias git would ignore — a false block, never a bypass.
 *
 * Deliberately NOT exported: this set decides whether alias expansion runs,
 * so a caller able to delete a name would quietly weaken the guard's view of
 * the command. Only `expandCommandAlias` in this module reads it. */
const GIT_BUILTINS = new Set([
  "add", "am", "apply", "archive", "bisect", "blame", "branch",
  "bugreport", "bundle", "checkout", "cherry", "cherry-pick", "citool",
  "clean", "clone", "column", "commit", "commit-graph", "commit-tree",
  "config", "count-objects", "credential", "describe", "diff", "difftool",
  "fast-export", "fast-import", "fetch", "filter-branch", "fmt-merge-msg",
  "for-each-ref", "format-patch", "fsck", "gc", "get-tar-commit-id",
  "gitk", "grep", "gui", "hash-object", "help", "init", "instaweb",
  "log", "ls-files", "ls-remote", "ls-tree", "maintenance", "merge",
  "merge-base", "mergetool", "mv", "notes", "prune", "pull", "push",
  "range-diff", "rebase", "reflog", "remote", "repack", "replace",
  "request-pull", "reset", "restore", "revert", "rev-list", "rev-parse",
  "rm", "send-email", "shortlog", "show", "show-branch", "show-index",
  "show-ref", "sparse-checkout", "stash", "status", "stripspace",
  "submodule", "switch", "symbolic-ref", "tag", "update-index",
  "update-ref", "var", "verify-commit", "verify-tag", "whatchanged",
  "worktree",
]);

/**
 * Expand in-command `-c alias.name=body` definitions.
 */
export function expandCommandAlias(
  subcommand: string | null,
  rest: string[],
  globals: string[],
): { subcommand: string | null; rest: string[] } {
  const aliases = commandAliases(globals);
  const seen = new Set<string>();
  while (subcommand !== null && !GIT_BUILTINS.has(subcommand) && !seen.has(subcommand) && aliases.has(subcommand)) {
    seen.add(subcommand);
    const body = splitTokens(aliases.get(subcommand) as string);
    if (body.length === 0) return { subcommand: null, rest: [] };
    if (body[0].startsWith("!")) break;
    rest = [...body.slice(1), ...rest];
    subcommand = body[0];
  }
  return { subcommand, rest };
}

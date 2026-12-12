/**
 * Branch move guard: refuses `git switch`, `git checkout`, `git symbolic-ref`
 * and `git update-ref` commands that move a checkout OFF a protected branch
 * (main, master, release, production). The policy, the pinned-worktree
 * exception and the deliberate limits live in `decideBranchGuard`.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execGit, isBashToolCall, type GitCommandRunner } from "./lib/bash-tool-call.ts";
import { readBranchFromHead } from "./lib/git-branch-fast.ts";
import { shellQuote } from "./lib/shell-quote.ts";
import { baseName, isAssignment } from "./lib/shell-command-name.ts";
import { splitSegments, splitTokens } from "./lib/shell-tokenize.ts";
import {
  checkoutWorktreeCommand,
  createWorktreeCommand,
  genericWorktreeRecipe,
} from "./lib/worktree-recipe.ts";
import {
  applyCd,
  cwdWithWorkDir,
  type CwdState,
  expandCommandAlias,
  isOpaque,
  PROTECTED_BRANCHES,
} from "./lib/git-command.ts";
import { extractInnerCommands, redirectTail } from "./lib/shell-tokenize.ts";
import { expandRtk } from "./lib/rtk-command.ts";
import {
  execCommandIndex,
  execExitsShell,
  execHasCommand,
  runsInCurrentShell,
  shellExecfail,
  shoptExecfail,
} from "./lib/exec-scope.ts";

export { PROTECTED_BRANCHES };

/** The body of a branch move, without the repo it runs in. `target` is the
 * human-readable label kept for display in refusal text. */
export type BranchMoveBody = { target: string } & (
  | {
      /** A switch or checkout onto an existing branch. */
      kind: "switch";
      /** The branch short name the checkout lands on. */
      to: string;
      /** The raw ref a `checkout <ref>` named, checked against the index. */
      pathTarget?: string;
    }
  | {
      /** A switch or checkout back to the previous branch (`switch -`). The
       * destination is shell state, unknowable statically. */
      kind: "previous";
    }
  | {
      /** A detach (`switch --detach`, or `checkout` of a full ref path). */
      kind: "detach";
      /** The raw ref a `checkout refs/...` named, checked against the index:
       * when it is a tracked path the command restores a file instead. */
      pathTarget?: string;
    }
  | {
      /** A creation that switches (`switch -c`, `checkout -b`,
       * `checkout --orphan`). */
      kind: "create";
      /** The branch that would be created, in full. */
      name: string;
      /** The commit-ish it would start from, when the command named one. */
      from?: string;
      /** An orphan creation starts with no history. */
      orphan?: boolean;
      /** A force-create resets the branch to the start point when it
       * already exists. */
      forced?: boolean;
    }
  | {
      /** A rename (`git branch -m`). The checkout follows the rename, so it
       * is judged by where it lands. */
      kind: "rename";
      /** The new name. */
      to: string;
      /** The branch being renamed, when the command named one. */
      from?: string;
      /** True when the rename names no source branch (`git branch -m new`),
       * which renames the branch HEAD is on. */
      current?: boolean;
      /** A force-rename (`-M`) overwrites an existing destination. */
      forced?: boolean;
    }
  | {
      /** A delete (`git branch -d`, `git update-ref -d`). A delete of HEAD,
       * or of the branch the checkout is on, destroys the branch identity
       * the guard protects. */
      kind: "delete";
      /** The operands being deleted. Zero refs means they cannot be resolved
       * at all (an indirect name or an unrecognized option); several refs
       * are all kept so a refusal can name them. The decision treats any
       * count other than one as opaque and fails closed. */
      refs: string[];
    }
  | {
      /** A move whose target the scanner cannot resolve. */
      kind: "opaque";
    }
);

/** A branch move a command performs (or attempts). */
export type BranchMove = { repo: { cwd: string; gitDir?: string }; unresolvedCwd?: string } & BranchMoveBody;

/** What the scanner knows about one wrapper command. */
interface WrapperSpec {
  /** The wrapper runs the wrapped command as a child process, so a `cd`
   * reached through it is an external command lookup (`cd` is a shell
   * builtin, so there is no `cd` binary) and cannot move the parent shell's
   * cwd. `command`, `builtin` and `time` run in the current shell. */
  child: boolean;
  /** The wrapper takes its own positional before the command
   * (`flock <lockfile> cmd`, `taskset <mask> cmd`); the scan continues at
   * the command slot. */
  slot?: boolean;
  /** Flags that consume a following value token. Per wrapper, not shared:
   * `sudo -n` is boolean while `nice -n` takes a value, so a shared set
   * mis-skips. */
  valueFlags: ReadonlySet<string>;
  /** Flags whose value IS the wrapper's positional slot. `taskset -c 0`
   * writes the cpu mask into the positional, so the token after it is the
   * wrapped command; `flock -w 0` writes a timeout into a value slot, and
   * the lockfile positional is still unfilled — treating it as filled would
   * stop the walk one token early and lose the wrapped command. */
  slotFillingFlags?: ReadonlySet<string>;
}

const WRAPPERS: Record<string, WrapperSpec> = {
  sudo: { child: true, valueFlags: new Set(["-u", "--user", "-g", "--group", "-D", "--chdir", "-r", "--role", "-t", "--type", "-p", "--prompt", "-C", "--close-from", "-h", "--host"]) },
  env: { child: true, valueFlags: new Set(["-u", "--unset", "-C", "--chdir", "--argv0", "-S", "--split-string"]) },
  time: { child: false, valueFlags: new Set() },
  exec: { child: true, valueFlags: new Set(["-a"]) },
  command: { child: false, valueFlags: new Set() },
  builtin: { child: false, valueFlags: new Set() },
  nohup: { child: true, valueFlags: new Set() },
  nice: { child: true, valueFlags: new Set(["-n", "--adjustment"]) },
  setsid: { child: true, valueFlags: new Set() },
  doas: { child: true, valueFlags: new Set(["-u", "-a", "-C"]) },
  stdbuf: { child: true, valueFlags: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]) },
  ionice: { child: true, valueFlags: new Set(["-c", "--class", "-n", "--classdata", "--class-data", "-p", "--pid"]) },
  flock: { child: true, slot: true, valueFlags: new Set(["-w", "--timeout", "-E", "--conflict-exit-code"]) },
  taskset: { child: true, slot: true, valueFlags: new Set(["-p", "-c", "--cpus"]), slotFillingFlags: new Set(["-c", "--cpus"]) },
};

/** Value-taking flags of the shells the payload walk understands. Without
 * an entry the payload walk stops at the first non-dash token, so
 * `bash -O extglob -c 'git switch feat'` never reaches the `-c` whose
 * payload is the command. `-O` takes an *optional* argument, so it is
 * deliberately absent: consuming the next token would eat the `-c` itself
 * when the shell was given bare. */
const SHELL_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  bash: new Set(["-o", "--option", "--rcfile", "--init-file", "--tty-start", "--exec-opt", "-O"]),
  sh: new Set(["-o", "--option", "--rcfile", "--init-file"]),
  dash: new Set(["-o"]),
  zsh: new Set(["-o", "--option"]),
  ksh: new Set(["-o"]),
};

const PAYLOAD_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-S", "--split-string"]),
  flock: new Set(["-c"]),
  bash: new Set(["-c"]),
  sh: new Set(["-c"]),
  dash: new Set(["-c"]),
  zsh: new Set(["-c"]),
  ksh: new Set(["-c"]),
  csh: new Set(["-c"]),
  tcsh: new Set(["-c"]),
  ash: new Set(["-c"]),
  eval: new Set([""]),
};

const GIT_GLOBALS_WITH_VALUE = new Set([
  "-c",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

/** Strip `refs/heads/` to the local short name. `~`/`^`/`@{`/`^{...}`
 * suffixes are NOT stripped: they resolve to a commit, so real git rejects
 * `switch 'refs/heads/main^{}'` with "a branch is expected" — leaving the
 * target a plain (blocking) move is the fail-closed posture. `~`/`^`/`@{`
 * can never appear in a literal branch name (check-ref-format forbids
 * them), so no real landing is missed. The raw target text is kept for
 * display; this feeds the protected comparison and the effective-branch
 * tracker only. */
function shortBranchName(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

/** True when the move creates a branch and leaves the current one. A rename
 * is judged by where it lands instead, like a switch. */
function isCreation(move: BranchMove): boolean {
  return move.kind === "create";
}

/** The protected branch a move lands on, creates, or renames to, or null. */
function protectedLanding(move: BranchMoveBody): string | null {
  if (move.kind === "switch") return PROTECTED_BRANCHES.has(move.to) ? move.to : null;
  if (move.kind === "create") {
    const short = shortBranchName(move.name);
    return PROTECTED_BRANCHES.has(short) ? short : null;
  }
  if (move.kind === "rename") return PROTECTED_BRANCHES.has(move.to) ? move.to : null;
  return null;
}

/**
 * The worktree command that replaces a refused move: the create form for a
 * branch that does not exist yet, the checkout form for one that does, and
 * both forms when the target carries no name to substitute. The two git
 * forms are not interchangeable — `-b` fails on an existing branch ("a
 * branch named 'x' already exists") and the checkout form fails on a
 * missing one ("invalid reference") — so the recipe follows the intent the
 * move expressed.
 */
function worktreeRecipe(move: BranchMove, startPoint?: string): string {
  if (move.kind === "create" || move.kind === "rename") {
    // A start point the scanner could not resolve (`"$BASE"`) cannot be
    // printed as a literal: quoting it would name a ref that does not
    // exist. The recipe shows where the start point goes instead.
    // A creation with no start point in the command starts where the
    // checkout stands, so the caller names the branch it is on when the
    // recipe is run from another checkout.
    const from = move.from ?? startPoint;
    const opaque = from !== undefined && isOpaque(from);
    return createWorktreeCommand(move.kind === "create" ? move.name : move.to, {
      from: opaque ? undefined : from,
      fromPlaceholder: opaque,
      orphan: move.kind === "create" && move.orphan === true,
      forced: move.forced === true,
    });
  }
  if (move.kind === "switch") {
    return checkoutWorktreeCommand(move.to);
  }
  return genericWorktreeRecipe();
}

function flagParts(a: string): { name: string; attached: string; hasAttached: boolean } {
  const eq = a.indexOf("=");
  if (eq !== -1) {
    return { name: a.slice(0, eq), attached: a.slice(eq + 1), hasAttached: a.length > eq + 1 };
  }
  if (a.startsWith("-") && !a.startsWith("--") && a.length > 2) {
    return { name: a.slice(0, 2), attached: a.slice(2), hasAttached: a.length > 2 };
  }
  return { name: a, attached: "", hasAttached: false };
}

/**
 * Locate the command payload for `head` inside one token: `-c`, an attached
 * `-cSTR`/`--split-string=STR`, or a short cluster such as `bash -ec`.
 * Returns the attached payload, null when the payload is the next token, or
 * undefined when `tok` names no payload flag for `head`.
 */
function payloadSlot(
  head: string,
  tok: string,
  valueFlags: ReadonlySet<string>,
): string | null | undefined {
  const flags = PAYLOAD_FLAGS[head];
  if (flags === undefined) return undefined;
  const { name, attached, hasAttached } = flagParts(tok);
  if (flags.has(name)) return hasAttached ? attached : null;
  if (tok.length > 2 && tok.startsWith("-") && !tok.startsWith("--")) {
    const cluster = tok.slice(1);
    for (let k = 0; k < cluster.length; k++) {
      const short = `-${cluster[k]}`;
      if (flags.has(short)) {
        const inline = cluster.slice(k + 1);
        return inline.length > 0 ? inline : null;
      }
      if (valueFlags.has(short)) return undefined;
    }
  }
  return undefined;
}

/**
 * The options `git switch` accepts, apart from the ones the parser reads a
 * value from itself. git 2.43 prints each with a `[no-]` prefix, so both
 * spellings are listed.
 *
 * An option outside this set is refused: a parser that treats an unknown
 * option as valueless reads the wrong token as the branch when the option
 * turns out to take a value, and the move it judges is then the wrong one.
 */
const SWITCH_OPTIONS = new Set([
  "-c", "-C", "-d", "-f", "-m", "-q", "-t",
  "--create", "--no-create",
  "--force-create", "--no-force-create",
  "--guess", "--no-guess",
  "--discard-changes", "--no-discard-changes",
  "--detach", "--no-detach",
  "--force", "--no-force",
  "--merge", "--no-merge",
  "--quiet", "--no-quiet",
  "--track", "--no-track",
  "--orphan", "--no-orphan",
  "--conflict", "--no-conflict",
  "--progress", "--no-progress",
  "--recurse-submodules", "--no-recurse-submodules",
  "--overwrite-ignore", "--no-overwrite-ignore",
  "--ignore-other-worktrees", "--no-ignore-other-worktrees",
  "--help",
]);

const CHECKOUT_OPTIONS = new Set([
  "-b", "-B", "-d", "-f", "-l", "-m", "-p", "-q", "-t", "-2", "-3",
  "--branch", "--no-branch",
  "--force-create", "--no-force-create",
  "--guess", "--no-guess",
  "--overlay", "--no-overlay",
  "--detach", "--no-detach",
  "--force", "--no-force",
  "--merge", "--no-merge",
  "--quiet", "--no-quiet",
  "--track", "--no-track",
  "--orphan", "--no-orphan",
  "--conflict", "--no-conflict",
  "--progress", "--no-progress",
  "--recurse-submodules", "--no-recurse-submodules",
  "--overwrite-ignore", "--no-overwrite-ignore",
  "--ignore-other-worktrees", "--no-ignore-other-worktrees",
  "--ours", "--theirs",
  "--patch", "--no-patch",
  "--ignore-skip-worktree-bits", "--no-ignore-skip-worktree-bits",
  "--pathspec-from-file", "--no-pathspec-from-file",
  "--pathspec-file-nul", "--no-pathspec-file-nul",
  "--help", "-h",
]);

const SWITCH_VALUE_OPTIONS = new Set(["--conflict"]);
const CHECKOUT_VALUE_OPTIONS = new Set(["--conflict", "--pathspec-from-file"]);

/**
 * Analyze `git switch <rest>`; returns a move, or null when HEAD does not
 * move (usage, in-place refresh, or landing on a protected branch — which
 * still reports the landing so the decision step can track the effective
 * branch through ordered moves). A `--` separator ends option parsing:
 * the operand after it is the target even when it starts with `-`
 * (`switch -- -feature` is valid; dash-leading names need the separator).
 */
function switchMove(rest: string[]): BranchMoveBody | null {
  let newBranch: string | null = null;
  let newBranchLabel = "new branch";
  let newBranchPending = false;
  let createsOrphan = false;
  let createsForced = false;
  let startPoint: string | null = null;
  let detached = false;
  let pendingOptionValue = false;
  let ref: string | null = null;
  let endOfOptions = false;
  for (const a of rest) {
    if (!endOfOptions && a === "--") {
      endOfOptions = true;
      continue;
    }
    if (newBranchPending) {
      newBranch = a;
      newBranchPending = false;
      continue;
    }
    if (pendingOptionValue) {
      pendingOptionValue = false;
      continue;
    }
    if (!endOfOptions && a.startsWith("-") && a !== "-") {
      const { name, attached, hasAttached } = flagParts(a);
      if (name === "-d" || name === "--detach") {
        detached = true;
      } else if (name === "-c" || name === "--create") {
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      } else if (name === "-C" || name === "--force-create") {
        createsForced = true;
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      } else if (name === "--orphan") {
        // `git switch --orphan <branch>` starts an unborn branch: a
        // creation, not a landing. The form takes no start point — git
        // rejects one — but the first positional after the name is read
        // as one anyway, so the recipe keeps the intended starting point
        // when a newer git accepts the form.
        newBranchLabel = "orphan branch";
        createsOrphan = true;
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      } else if (SWITCH_VALUE_OPTIONS.has(name)) {
        if (!hasAttached) pendingOptionValue = true;
      } else if (!SWITCH_OPTIONS.has(name)) {
        // An option git does not take may take a value in a future git,
        // and a parser that treats it as valueless reads the wrong token
        // as the branch. Fail closed rather than judge the wrong move.
        return { kind: "opaque", target: "opaque target (indirection)" };
      }
      continue;
    }
    if (newBranch !== null) {
      if (startPoint === null) startPoint = a;
      continue;
    }
    if (a === "-") {
      return { kind: "previous", target: "previous branch (-)" };
    }
    if (ref === null) ref = a;
  }
  if (newBranch !== null) {
    if (isOpaque(newBranch)) return { kind: "opaque", target: "opaque target (indirection)" };
    return {
      kind: "create",
      name: newBranch,
      from: startPoint ?? undefined,
      orphan: createsOrphan || undefined,
      forced: createsForced || undefined,
      target: `${newBranchLabel} '${newBranch}'`,
    };
  }
  if (detached) return { kind: "detach", target: "detached HEAD" };
  if (ref === null) return null;
  if (ref === "HEAD") return null;
  if (isOpaque(ref)) return { kind: "opaque", target: "opaque target (indirection)" };
  const short = shortBranchName(ref);
  return { kind: "switch", to: short, target: PROTECTED_BRANCHES.has(short) ? `'${ref}'` : ref };
}

function checkoutMove(rest: string[]): BranchMoveBody | null {
  const takesName = new Set(["-b", "-B", "--branch", "--force-create", "--orphan"]);
  let newBranch: string | null = null;
  let newBranchLabel = "new branch";
  let newBranchPending = false;
  let createsOrphan = false;
  let createsForced = false;
  let patchMode = false;
  let detached = false;
  let pendingOptionValue = false;
  let sawDashDash = false;
  let pathspecsAfterDashDash = 0;
  const refs: string[] = [];
  for (const a of rest) {
    // Everything after `--` is a pathspec for checkout (unlike `switch`,
    // `checkout -- <branch>` never switches — it restores that path).
    if (sawDashDash) {
      pathspecsAfterDashDash++;
      continue;
    }
    if (a === "--") {
      sawDashDash = true;
      continue;
    }
    if (newBranchPending) {
      newBranch = a;
      newBranchPending = false;
      continue;
    }
    if (pendingOptionValue) {
      pendingOptionValue = false;
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      const { name, attached, hasAttached } = flagParts(a);
      if (takesName.has(name)) {
        if (name === "--orphan") {
          newBranchLabel = "orphan branch";
          createsOrphan = true;
        }
        if (name === "-B" || name === "--force-create") {
          createsForced = true;
        }
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      } else if (name === "-p" || name === "--patch") {
        patchMode = true;
      } else if (name === "--detach" || name === "-d") {
        detached = true;
      } else if (CHECKOUT_VALUE_OPTIONS.has(name)) {
        if (!hasAttached) pendingOptionValue = true;
      } else if (!CHECKOUT_OPTIONS.has(name)) {
        // An option git does not take may take a value in a future git,
        // and a parser that treats it as valueless reads the wrong token
        // as the branch. Fail closed rather than judge the wrong move.
        return { kind: "opaque", target: "opaque target (indirection)" };
      }
      continue;
    }
    refs.push(a);
  }
  if (patchMode) return null;
  if (newBranch !== null) {
    if (isOpaque(newBranch)) return { kind: "opaque", target: "opaque target (indirection)" };
    return {
      kind: "create",
      name: newBranch,
      // `checkout --orphan <new> [<start-point>]` starts the unborn branch
      // at that point, so the start point carries over; `checkout -b`/`-B`
      // take one the same way.
      from: refs[0] ?? undefined,
      orphan: createsOrphan || undefined,
      forced: createsForced || undefined,
      target: `${newBranchLabel} '${newBranch}'`,
    };
  }
  if (detached) return { kind: "detach", target: "detached HEAD" };
  if (refs.length === 0) return null;
  // `checkout <ref> -- <paths>`: file restore; but `checkout <ref> --` (no
  // paths after `--`) is still a branch switch, per git 2.43.
  if (sawDashDash && pathspecsAfterDashDash === 0) {
  } else if (sawDashDash) {
    return null;
  }
  if (refs.length >= 2) return null;
  const ref = refs[0];
  if (ref === "HEAD") return null;
  if (ref === ".") return null;
  if (ref === "-") return { kind: "previous", target: "previous branch (-)" };
  if (isOpaque(ref)) return { kind: "opaque", target: "opaque target (indirection)" };
  // A full ref path names a commit-ish, not a branch: git's checkout looks
  // the argument up as a branch name (refs/heads/<name>) and, failing that,
  // takes it as the ref it is — `git checkout refs/heads/main` detaches
  // HEAD at that commit (checked against real git: "Note: switching to
  // 'refs/heads/main'" and then "You are in 'detached HEAD' state").
  // Reading the path as the branch it ends in would call the landing
  // "main" and let a protected checkout leave the branch by detaching.
  if (ref.startsWith("refs/")) return { kind: "detach", target: "detached HEAD", pathTarget: ref };
  const short = shortBranchName(ref);
  return { kind: "switch", to: short, target: PROTECTED_BRANCHES.has(short) ? `'${ref}'` : ref, pathTarget: ref };
}

/**
 * Analyze `git symbolic-ref <rest>`; returns a move when it rewrites HEAD
 * to point at a different branch. `git symbolic-ref HEAD` (read-only, no
 * new value) returns null. Only HEAD moves are in scope — other refs don't
 * move the checkout.
 *
 * Options come before the ref, and one of them carries a value: `git
 * symbolic-ref -m reason HEAD refs/heads/feature` rewrites HEAD exactly as
 * the bare form does. Reading the ref positionally would take `-m` (or the
 * reason behind it) for the ref and miss the rewrite entirely — a bypass of
 * both the protected-branch rule and the worktree pin. So the options are
 * parsed first. An option this parser does not know fails closed: git may
 * grow one that shifts which token is the ref, and a missed rewrite is the
 * one failure mode the guard cannot recover from.
 */
function symbolicRefMove(rest: string[]): BranchMoveBody | null {
  const positional: string[] = [];
  let endOfOptions = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!endOfOptions && a === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && a.startsWith("-") && a !== "-") {
      const { name, attached, hasAttached } = flagParts(a);
      if (name === "-m") {
        if (!hasAttached) i++;
        continue;
      }
      if (
        name === "-q" || name === "--quiet" || name === "--short" ||
        name === "--recurse" || name === "--no-recurse"
      ) {
        continue;
      }
      if (name === "-d" || name === "--delete") {
        // git refuses to delete HEAD ("deleting 'HEAD' is not allowed"), and
        // deleting another ref does not move the checkout.
        return null;
      }
      return { kind: "opaque", target: "opaque target (indirection)" };
    }
    positional.push(a);
  }
  if (positional.length < 2) return null;
  const [name, newValue] = positional;
  if (name !== "HEAD") return null;
  if (isOpaque(newValue)) {
    return { kind: "opaque", target: "opaque target (indirection)" };
  }
  return { kind: "switch", to: shortBranchName(newValue), target: PROTECTED_BRANCHES.has(shortBranchName(newValue)) ? `'${newValue}'` : newValue };
}

/**
 * Analyze `git branch <rest>` for a rename. `git branch -m <old> <new>`
 * moves HEAD when it renames the branch HEAD is on: the checkout follows
 * the renamed branch, so this checkout changes branch without a switch.
 * `git branch -m <new>` renames the current branch. A copy (`-c`), a
 * delete (`-d`) and a listing move no branch.
 */
function branchMove(rest: string[]): BranchMoveBody | null {
  const positionals: string[] = [];
  let rename = false;
  let forced = false;
  let deleteMode = false;
  // An option the parser does not know may take a value, and that value
  // would shift the names a rename reads. The names cannot be trusted then.
  let unknownOption = false;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === "--") {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (t.startsWith("-") && t !== "-") {
      const { name, attached, hasAttached } = flagParts(t);
      if (name === "-m" || name === "--move") {
        rename = true;
        continue;
      }
      if (name === "-M" || name === "--force-move") {
        rename = true;
        forced = true;
        continue;
      }
      if (
        name === "-c" || name === "--copy" || name === "-C"
      ) {
        return null;
      }
      if (name === "-d" || name === "--delete" || name === "-D") {
        deleteMode = true;
        forced = name === "-D";
        continue;
      }
      if (
        name === "--set-upstream-to" || name === "-u" || name === "--contains" ||
        name === "--no-contains" || name === "--points-at" || name === "--format" ||
        name === "--sort" || name === "--merged" || name === "--no-merged"
      ) {
        if (!hasAttached) i++;
        continue;
      }
      unknownOption = true;
      continue;
    }
    positionals.push(t);
  }
  if (deleteMode) {
    // Fail closed on an unrecognized option that may have shifted operands.
    // The result keeps its delete nature so the decision step cannot read
    // it as a landing move and let it through on an unpinned checkout.
    if (unknownOption) {
      return { kind: "delete", refs: [], target: "an indirect ref name" };
    }
    // `git branch -D` accepts multiple operands, but the guard judges
    // one deletion per move. Two or more operands cannot be reduced to
    // that one, so the ref the decision step judges is opaque: the command
    // may delete a protected or pinned branch the guard never looks at.
    // Every operand is kept so a refusal can name them.
    if (positionals.length > 1) {
      return { kind: "delete", refs: positionals, target: `deleted branch(es) \`${positionals.join("', '")}\'` };
    }
    const deleted = positionals[0];
    if (deleted === undefined) return null;
    if (isOpaque(deleted)) {
      return { kind: "delete", refs: [], target: "an indirect ref name" };
    }
    return { kind: "delete", refs: [deleted], target: `deleted branch \`${deleted}\'` };
  }
  if (!rename || positionals.length === 0) return null;
  if (unknownOption) {
    // The option may have swallowed the name of the branch being renamed,
    // so the rename cannot be judged by the names it read.
    return { kind: "opaque", target: "opaque target (indirection)" };
  }
  const newName = positionals[positionals.length - 1];
  const oldName = positionals.length >= 2 ? positionals[positionals.length - 2] : null;
  if (isOpaque(newName) || (oldName !== null && isOpaque(oldName))) {
    return { kind: "opaque", target: "opaque target (indirection)" };
  }
  return {
    kind: "rename",
    to: newName,
    from: oldName ?? undefined,
    current: oldName === null ? true : undefined,
    forced: forced || undefined,
    target: `renamed branch '${newName}'`,
  };
}

function updateRefMove(rest: string[]): BranchMoveBody | null {
  const positional: string[] = [];
  let noDeref = false;
  let deleteMode = false;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t.startsWith("-") && t !== "-") {
      const { name, attached, hasAttached } = flagParts(t);
      if (name === "-d" || name === "--delete") {
        if (hasAttached) {
          return { kind: "opaque", target: "opaque target (indirection)" };
        }
        deleteMode = true;
        continue;
      }
      if (name === "-m" || name === "--message") {
        if (!hasAttached) i++;
        continue;
      }
      if (name === "--no-deref") {
        noDeref = true;
        continue;
      }
      if (
        name === "--deref" || name === "-z" ||
        name === "--null" || name === "--no-stdin" ||
        name === "--create-reflog" || name === "--no-create-reflog"
      ) {
        continue;
      }
      if (name === "--stdin") {
        // The transaction arrives on stdin, where the scanner cannot see
        // it. On this git, `option no-deref` plus `update HEAD <sha>`
        // detaches HEAD that way. The transaction is invisible here, so
        // the move cannot be judged: fail closed.
        return { kind: "opaque", target: "opaque target (indirection)" };
      }
      return { kind: "opaque", target: "opaque target (indirection)" };
    }
    positional.push(t);
  }
  if (deleteMode) {
    const deleted = positional[0];
    if (deleted === undefined) {
      return null;
    }
    if (isOpaque(deleted)) {
      return { kind: "delete", refs: [], target: "an indirect ref name" };
    }
    return { kind: "delete", refs: [deleted], target: deleted === "HEAD" ? "HEAD" : `'${deleted}'` };
  }
  if (positional.length < 2) return null;
  const ref = positional[0];
  const newValue = positional[1];
  // The all-zero object ID is the deletion sentinel:
  // `git update-ref refs/heads/feat 000...000` deletes the branch
  // (probed against git 2.43), leaving HEAD pointing at nothing.
  // SHA-1 uses 40 hex digits; SHA-256 uses 64. Recognize both.
  const ALL_ZERO_SHA1 = /^0{40}$/;
  const ALL_ZERO_SHA256 = /^0{64}$/;
  if (newValue !== undefined && (ALL_ZERO_SHA1.test(newValue) || ALL_ZERO_SHA256.test(newValue))) {
    if (isOpaque(ref)) {
      return { kind: "delete", refs: [], target: "an indirect ref name" };
    }
    return { kind: "delete", refs: [ref], target: ref === "HEAD" ? "HEAD" : `'${ref}'` };
  }
  // "HEAD" in the second or third position is a value, not a ref —
  // `git update-ref --no-deref refs/heads/topic HEAD <old-oid>` writes
  // the branch and leaves HEAD attached (probed against git 2.43), so a
  // parser that looked for HEAD anywhere in the operands would read that
  // as a detach and block ordinary ref maintenance.
  if (ref !== "HEAD") return null;
  if (!noDeref) {
    // The write dereferences HEAD: the branch HEAD points at is updated
    // and HEAD stays on it. The branch identity does not change.
    return null;
  }
  // `--no-deref`: HEAD itself is replaced, so the checkout detaches and
  // the branch it was on is left. Whether the value names a branch or a
  // commit makes no difference — git resolves it to an object id either
  // way, and HEAD is no longer a symref.
  if (isOpaque(newValue)) {
    return { kind: "opaque", target: "opaque target (indirection)" };
  }
  return { kind: "detach", target: "detached HEAD" };
}

/** The context a wrapper invocation inherits from the segment it sits in. */
interface WrapperContext {
  /** The shell cwd the wrapped command runs under (after `cd`/`pushd`
   * tracking), so payload scans resolve `cd` against the right base. */
  segmentCwd: CwdState;
  /** The segment's `GIT_DIR=` prefix. */
  envGitDir: string | undefined;
  /** Context accumulated across nested wrappers. `env` assignments seen in
   * the wrapper prefix are carried: `GIT_DIR=` applies to the nested git
   * call (`sudo env GIT_DIR=/x git switch feat` targets /x), and other
   * assignments are dropped (they cannot redirect git). `env -C <dir>` is
   * carried through to the git parsing as `workDir`. The carry also reaches
   * a wrapped `rtk` payload, which runs in the same environment. */
  carry: CarryCtx;
}

/** Skip a wrapper invocation; return the index of its command slot. Recurses
 * into command-payload flags, appending any moves found. */
function skipWrapper(
  toks: string[],
  i: number,
  head: string,
  movesOut: BranchMove[],
  ctx: WrapperContext,
): number {
  const { segmentCwd, envGitDir, carry } = ctx;
  const valueFlags = WRAPPERS[head]?.valueFlags ?? SHELL_VALUE_FLAGS[head] ?? new Set<string>();
  let j = i + 1;
  let wrappedGitDir = carry.envGitDir;
  let gitDirUnset = carry.gitDirUnset === true;
  let workDir = carry.workDir;
  // True once a value-taking flag has consumed the positional that a slot
  // wrapper would otherwise eat. `taskset -c 0` fills the mask slot with `0`,
  // so the token after it is the wrapped command, not another positional.
  let slotFilled = false;
  const captureEnv = head === "env";
  if (head === "exec") {
    const cmd = execCommandIndex(toks, i);
    if (cmd < 0 || cmd >= toks.length) return toks.length;
    if (isEnvAssignment(toks[cmd] ?? "")) return toks.length;
    const carried = gitDirUnset ? undefined : wrappedGitDir ?? envGitDir;
    if (baseName(toks[cmd] ?? "") === "git") {
      parseGitCallWithWorkDir(toks, cmd, movesOut, {
        envGitDir: carried,
        envWorkDir: workDir,
        segmentCwd,
      });
      return toks.length;
    }
    carry.envGitDir = wrappedGitDir;
    carry.gitDirUnset = gitDirUnset;
    carry.workDir = workDir;
    return cmd;
  }
  while (j < toks.length) {
    const a = toks[j];
    if (a === "--") {
      j++;
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      const gitDir = (): string | undefined =>
        gitDirUnset ? undefined : wrappedGitDir ?? envGitDir;
      if (captureEnv && a.length > 2 && !a.startsWith("--")) {
        const chars = a.slice(1);
        let ok = true;
        let k = 0;
        while (k < chars.length) {
          const ch = chars[k];
          if (ch === "i") {
            wrappedGitDir = undefined;
            gitDirUnset = true;
            k++;
            continue;
          }
          if (ch === "0" || ch === "v") {
            k++;
            continue;
          }
          if (ch === "u" || ch === "C" || ch === "S") {
            const attachedVal = chars.slice(k + 1);
            const value = attachedVal !== "" ? attachedVal : toks[j + 1];
            if (value === undefined) {
              ok = false;
              break;
            }
            if (ch === "u") {
              if (value === "GIT_DIR") {
                wrappedGitDir = undefined;
                gitDirUnset = true;
              }
            } else if (ch === "C") {
              if (!isOpaque(value)) {
                workDir = workDir === undefined || isAbsolute(value) ? value : `${workDir}/${value}`;
              } else {
                workDir = value;
              }
            } else {
              const tail = attachedVal === "" ? toks.slice(j + 2) : toks.slice(j + 1);
              const payload = tail.length > 0 ? `${value} ${tail.join(" ")}` : value;
              movesOut.push(
                ...evalPayloadMoves(payload, cwdWithWorkDir(segmentCwd, workDir), gitDir()),
              );
              return toks.length;
            }
            if (attachedVal === "") j++;
            k = chars.length;
            continue;
          }
          ok = false;
          break;
        }
        if (ok) {
          j++;
          continue;
        }
      }
      const { name, attached, hasAttached } = flagParts(a);
      j++;
      const slot = payloadSlot(head, a, valueFlags);
      if (slot !== undefined && slot !== null) {
        const tail = hasAttached ? toks.slice(j) : toks.slice(j + 1);
        const payload = head === "env" && tail.length > 0 ? `${slot} ${tail.join(" ")}` : slot;
        movesOut.push(...findBranchMovesIn(payload, cwdWithWorkDir(segmentCwd, workDir), gitDir()));
        return toks.length;
      } else if (slot === null) {
        const payloadWord = toks[j] ?? "";
        const tail = head === "env" ? toks.slice(j + 1) : [];
        const payload = tail.length > 0 ? `${payloadWord} ${tail.join(" ")}` : payloadWord;
        movesOut.push(...findBranchMovesIn(payload, cwdWithWorkDir(segmentCwd, workDir), gitDir()));
        return toks.length;
      } else if (captureEnv && (name === "-u" || name === "--unset")) {
        // `env -u GIT_DIR` removes the variable for the wrapped command,
        // overriding anything an outer wrapper or prefix carried in.
        const unset = hasAttached ? attached : toks[j];
        if (unset === "GIT_DIR") {
          wrappedGitDir = undefined;
          gitDirUnset = true;
        }
        if (!hasAttached) j++;
      } else if (captureEnv && (name === "-i" || name === "--ignore-environment")) {
        // `env -i` starts the wrapped command from an empty environment.
        wrappedGitDir = undefined;
        gitDirUnset = true;
      } else if (captureEnv && (name === "-C" || name === "--chdir")) {
        // `env -C <dir>` sets the working directory for the command.
        const dir = hasAttached ? a.slice(a.indexOf("=") + 1) : toks[j++];
        if (dir !== undefined && !isOpaque(dir)) {
          workDir = workDir === undefined || isAbsolute(dir) ? dir : `${workDir}/${dir}`;
        } else if (dir !== undefined) {
          workDir = dir;
        }
      } else if (valueFlags.has(name) && !hasAttached) {
        j++;
        // Only a flag whose value *is* the wrapper's positional fills the
        // slot. `taskset -c 0` puts the mask in the positional, so the next
        // token is the command. `flock -w 0` puts a timeout there and the
        // lockfile positional is still unfilled, so marking the slot filled
        // would stop the walk before it and lose the wrapped command.
        if (WRAPPERS[head]?.slotFillingFlags?.has(name) === true) slotFilled = true;
      }
      continue;
    }
    if (WRAPPERS[head]?.slot === true) {
      // A slot wrapper takes one positional — a lockfile, a cpu mask, a pid —
      // before its command. A value-taking flag already consumed that
      // positional (`taskset -c 0 git switch feat`), so the slot is filled
      // and the next token is the command. Eating another one would consume
      // `git` itself and leave the switch unscanned.
      if (!slotFilled) {
        j++;
      }
      // `flock -c <script>` runs a shell script, so the token after the
      // positional is a flag whose payload is a command, not the command
      // itself. The walk above stops at the first positional, so a `-c`
      // after it is read here: `flock /tmp/l -c 'git switch feat'` runs the
      // switch, and leaving it unread let the move through unseen.
      if (head === "flock" && (toks[j] === "-c" || toks[j] === "--command")) {
        const script = toks[j + 1];
        if (script !== undefined) {
          movesOut.push(...evalPayloadMoves(script, cwdWithWorkDir(segmentCwd, workDir), gitDirUnset ? undefined : wrappedGitDir ?? envGitDir));
        }
        return toks.length;
      }
      break;
    }
    if (captureEnv && isEnvAssignment(a)) {
      if (a.startsWith("GIT_DIR=")) {
        wrappedGitDir = a.slice("GIT_DIR=".length);
        gitDirUnset = false;
      }
      j++;
      continue;
    }
    break;
  }
  const carried = gitDirUnset ? undefined : wrappedGitDir ?? envGitDir;
  if (baseName(toks[j] ?? "") === "git") {
    parseGitCallWithWorkDir(toks, j, movesOut, {
      envGitDir: carried,
      envWorkDir: workDir,
      segmentCwd,
    });
    return toks.length;
  }
  carry.envGitDir = wrappedGitDir;
  carry.gitDirUnset = gitDirUnset;
  carry.workDir = workDir;
  return j;
}

function isEnvAssignment(t: string): boolean {
  return isAssignment(t);
}

/** The context a git invocation inherits from the segment it sits in. */
interface GitCallContext {
  /** A `GIT_DIR=` prefix seen earlier in the segment; an explicit
   * `-C`/`--git-dir` wins over it. */
  envGitDir: string | undefined;
  /** An `env -C` chain carried through wrappers. */
  envWorkDir: string | undefined;
  /** The shell cwd the move runs under (after `cd`/`pushd` tracking). */
  segmentCwd: CwdState;
}

/** Parse the git invocation starting at toks[i]; append its branch move, if any.
 * The alias table comes from the call's own `-c alias.name=...` globals
 * (shared helper: same expansion as the trunk guard, so
 * `git -c alias.co='checkout feat' co` is seen as a move). */
function parseGitCallWithWorkDir(
  toks: string[],
  i: number,
  out: BranchMove[],
  ctx: GitCallContext,
): void {
  const { envGitDir, envWorkDir, segmentCwd } = ctx;
  let j = i + 1;
  let workDir = envWorkDir;
  let gitDirGlobal: string | undefined;
  const globals: string[] = [];
  while (j < toks.length) {
    const t = toks[j];
    if (!t.startsWith("-") || t === "-") break;
    if (t === "-C") {
      const val = toks[j + 1];
      if (val !== undefined && !isOpaque(val)) {
        workDir = workDir === undefined || isAbsolute(val) ? val : `${workDir}/${val}`;
      } else if (val !== undefined) {
        workDir = val;
      }
      globals.push("-C", ...(val !== undefined ? [val] : []));
      j += 2;
      continue;
    }
    if (t === "--git-dir") {
      gitDirGlobal = toks[j + 1];
      globals.push("--git-dir", ...(gitDirGlobal !== undefined ? [gitDirGlobal] : []));
      j += 2;
      continue;
    }
    if (t.startsWith("--git-dir=")) {
      gitDirGlobal = t.slice("--git-dir=".length);
      globals.push(t);
      j++;
      continue;
    }
    if (t === "--exec-path") {
      return;
    }
    if (GIT_GLOBALS_WITH_VALUE.has(t)) {
      globals.push(t, ...(j + 1 < toks.length ? [toks[j + 1]] : []));
      j += 2;
      continue;
    }
    globals.push(t);
    j++;
  }
  const sub = j < toks.length ? toks[j] : undefined;
  let subcommand: string | null;
  let rest: string[];
  let extraGlobals: string[] = [];
  const isBranchMoveSubcommand = (
    s: string | null | undefined,
  ): s is "switch" | "checkout" | "symbolic-ref" | "update-ref" | "branch" =>
    s === "switch" || s === "checkout" || s === "symbolic-ref" || s === "update-ref" || s === "branch";
  if (isBranchMoveSubcommand(sub) || sub === undefined) {
    subcommand = sub ?? null;
    rest = j < toks.length ? toks.slice(j + 1) : [];
  } else {
    const expanded = expandCommandAlias(sub, toks.slice(j + 1), globals);
    if (isBranchMoveSubcommand(expanded.subcommand)) {
      subcommand = expanded.subcommand;
      rest = expanded.rest;
    } else {
      const all = expanded.subcommand === null ? expanded.rest : [expanded.subcommand, ...expanded.rest];
      const re = parseExpandedGlobals(all);
      subcommand = re.subcommand;
      rest = re.rest;
      extraGlobals = re.globals;
    }
  }
  if (subcommand === "switch" || subcommand === "checkout") {
    const move = subcommand === "switch" ? switchMove(rest) : checkoutMove(rest);
    if (move === null) return;
    out.push(attachRepo(move, workDir, gitDirGlobal, envGitDir, segmentCwd, extraGlobals));
    return;
  }
  if (subcommand === "symbolic-ref") {
    const move = symbolicRefMove(rest);
    if (move === null) return;
    out.push(attachRepo(move, workDir, gitDirGlobal, envGitDir, segmentCwd, extraGlobals));
    return;
  }
  if (subcommand === "update-ref") {
    const move = updateRefMove(rest);
    if (move === null) return;
    out.push(attachRepo(move, workDir, gitDirGlobal, envGitDir, segmentCwd, extraGlobals));
    return;
  }
  if (subcommand === "branch") {
    const move = branchMove(rest);
    if (move === null) return;
    out.push(attachRepo(move, workDir, gitDirGlobal, envGitDir, segmentCwd, extraGlobals));
    return;
  }
}

function parseExpandedGlobals(toks: string[]): { globals: string[]; subcommand: string | null; rest: string[] } {
  const globals: string[] = [];
  let j = 0;
  while (j < toks.length) {
    const t = toks[j];
    if (!t.startsWith("-") || t === "-") break;
    if ((t === "-C" || t === "--git-dir") && j + 1 < toks.length) {
      globals.push(t, toks[j + 1]);
      j += 2;
      continue;
    }
    if (t.startsWith("--git-dir=")) {
      globals.push(t);
      j++;
      continue;
    }
    if (GIT_GLOBALS_WITH_VALUE.has(t)) {
      globals.push(t, ...(j + 1 < toks.length ? [toks[j + 1]] : []));
      j += 2;
      continue;
    }
    if (t === "--") {
      j++;
      break;
    }
    if (/^--?[a-z][a-z-]*$/i.test(t)) {
      globals.push(t);
      j++;
      continue;
    }
    break;
  }
  return { globals, subcommand: j < toks.length ? toks[j] : null, rest: j < toks.length ? toks.slice(j + 1) : [] };
}

/**
 * Fill in where the move runs: a `-C` chain resolves against the segment
 * cwd; else a `--git-dir`/GIT_DIR lookup runs through git globals against
 * the segment cwd; else the segment cwd itself. Opaque or unresolvable
 * values keep the segment path with an unresolved marker so the decision
 * step fails closed rather than skipping.
 *
 * Precedence: an explicit `-C` chain (from the call or an expanded alias
 * body) resolves against the segment cwd; a `--git-dir`/GIT_DIR (call,
 * alias body, or `GIT_DIR=` prefix) is carried alongside — even combined
 * with `-C`, matching git, which applies both.
 */
/**
 * The repository a command targets, resolved from the `-C`, `--git-dir`
 * and `GIT_DIR` sources. `unresolved` names the repository the command
 * targets when it cannot be placed, so the move fails closed instead of
 * being judged against the session's repository.
 */
type RepoAttachment =
  | { kind: "resolved"; cwd: string; gitDir?: string }
  | { kind: "unresolved"; cwd: string; gitDir?: string; unresolved: string };

/**
 * Resolve the repository a git invocation targets.
 *
 * Precedence: `-C` on the command line, then `--git-dir`, then `GIT_DIR`
 * from the environment. A directory or git dir that cannot be resolved
 * yields an unresolved attachment rather than a guess.
 */
function resolveRepo(
  workDir: string | undefined,
  gitDirGlobal: string | undefined,
  envGitDir: string | undefined,
  segmentCwd: CwdState,
  extraGlobals: string[] = [],
): RepoAttachment {
  let aliasWorkDir: string | undefined;
  let aliasGitDir: string | undefined;
  for (let k = 0; k < extraGlobals.length; k++) {
    const g = extraGlobals[k];
    if (g === "-C" && k + 1 < extraGlobals.length) {
      const val = extraGlobals[++k];
      if (!isOpaque(val)) {
        aliasWorkDir = aliasWorkDir === undefined || isAbsolute(val) ? val : `${aliasWorkDir}/${val}`;
      } else {
        aliasWorkDir = val;
      }
    } else if (g === "--git-dir" && k + 1 < extraGlobals.length) {
      aliasGitDir = extraGlobals[++k];
    } else if (g.startsWith("--git-dir=")) {
      aliasGitDir = g.slice("--git-dir=".length);
    }
  }
  if (aliasWorkDir !== undefined && !isOpaque(aliasWorkDir)) {
    workDir = workDir === undefined || isAbsolute(aliasWorkDir)
      ? aliasWorkDir
      : `${workDir}/${aliasWorkDir}`;
  } else if (aliasWorkDir !== undefined) {
    workDir = aliasWorkDir;
  }
  gitDirGlobal = aliasGitDir ?? gitDirGlobal;
  const segCwd = segmentCwd.unresolved !== undefined ? undefined : segmentCwd.path;
  const unresolved = segmentCwd.unresolved;
  const gitDir = gitDirGlobal !== undefined && !isOpaque(gitDirGlobal)
    ? gitDirGlobal
    : envGitDir !== undefined && !isOpaque(envGitDir)
      ? envGitDir
      : undefined;
  const gitDirOpaque = (gitDirGlobal !== undefined && isOpaque(gitDirGlobal)) ||
    (envGitDir !== undefined && isOpaque(envGitDir));
  let repo: { cwd: string; gitDir?: string } | undefined;
  if (workDir !== undefined && !isOpaque(workDir)) {
    if (segCwd !== undefined) {
      repo = gitDir === undefined
        ? { cwd: resolve(segCwd, workDir) }
        : { cwd: resolve(segCwd, workDir), gitDir };
    }
  } else if (workDir !== undefined) {
    // Opaque -C/env -C dir: the repository the command targets cannot be
    // resolved, so fail closed rather than judging the session's repo.
    if (segCwd !== undefined) repo = { cwd: segCwd };
    return {
      kind: "unresolved",
      cwd: repo?.cwd ?? segmentCwd.path,
      unresolved: unresolved ?? "unresolvable repository target",
    };
  } else if (gitDir !== undefined) {
    if (segCwd !== undefined) repo = { cwd: segCwd, gitDir };
  } else if (gitDirOpaque) {
    // The repository the command targets cannot be resolved, so the
    // branch it would move is unknown. Judging the move against the
    // session's repository would be judging the wrong checkout: fail
    // closed instead.
    if (segCwd !== undefined) repo = { cwd: segCwd };
    return {
      kind: "unresolved",
      cwd: repo?.cwd ?? segmentCwd.path,
      unresolved: "unresolvable repository target",
    };
  } else if (segCwd !== undefined) {
    repo = { cwd: segCwd };
  }
  if (gitDirOpaque) {
    return {
      kind: "unresolved",
      cwd: repo?.cwd ?? segmentCwd.path,
      gitDir: repo?.gitDir,
      unresolved: "unresolvable repository target",
    };
  }
  if (repo === undefined) {
    return {
      kind: "unresolved",
      cwd: segmentCwd.path,
      unresolved: unresolved ?? "unresolvable repo location",
    };
  }
  if (unresolved !== undefined) {
    return { kind: "unresolved", cwd: repo.cwd, gitDir: repo.gitDir, unresolved };
  }
  return repo.gitDir === undefined
    ? { kind: "resolved", cwd: repo.cwd }
    : { kind: "resolved", cwd: repo.cwd, gitDir: repo.gitDir };
}

function attachRepo(
  move: BranchMoveBody,
  workDir: string | undefined,
  gitDirGlobal: string | undefined,
  envGitDir: string | undefined,
  segmentCwd: CwdState,
  extraGlobals: string[] = [],
): BranchMove {
  const attachment = resolveRepo(workDir, gitDirGlobal, envGitDir, segmentCwd, extraGlobals);
  if (attachment.kind === "unresolved") {
    const repo = attachment.gitDir === undefined
      ? { cwd: attachment.cwd }
      : { cwd: attachment.cwd, gitDir: attachment.gitDir };
    return { ...move, repo, unresolvedCwd: attachment.unresolved };
  }
  const repo = attachment.gitDir === undefined
    ? { cwd: attachment.cwd }
    : { cwd: attachment.cwd, gitDir: attachment.gitDir };
  return { ...move, repo };
}

const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi",
  "while", "until", "do", "done",
  "for", "case", "esac", "!",
]);

/**
 * The moves an `eval` payload performs.
 *
 * A payload with unresolved expansion (`$CMD`, `$(...)`, backticks) is a stub
 * the shell fills in at run time, so recursing into it sees an unrelated
 * command and emits no move — the switch it will perform goes unseen. Such
 * a payload is reported as an unknown landing: the decision step blocks a
 * move off a protected branch and poisons the effective-branch tracker, so
 * a later move in the same command fails closed too.
 *
 * Quoting does not need to be reconstructed by hand. `splitTokens` strips
 * only the quoting that scopes the payload and keeps the quoting inside it,
 * so `eval 'echo "#"; git switch feat'` reaches the recursion as
 * `echo "#"; git switch feat`, where the `#` is still inside double quotes
 * and the `;` still separates two commands. The shell parses that text the
 * same way, so the switch at the end is a move the guard sees. Rewriting
 * the payload from raw text would be worse: the outer quotes span the whole
 * payload, so they would hide the `;` and the move with it.
 *
 * Both the top-level scanner and the inner scanner used for payloads and
 * `$(...)` route through here, so neither path can skip the check.
 */
interface CarryCtx {
  envGitDir?: string;
  gitDirUnset?: boolean;
  workDir?: string;
}

function carriedGitDir(carry: CarryCtx, envGitDir: string | undefined): string | undefined {
  return carry.gitDirUnset === true ? undefined : carry.envGitDir ?? envGitDir;
}

function evalPayloadMoves(payload: string, cwd: CwdState, inheritedGitDir?: string, execfail = false): BranchMove[] {
  if (isOpaque(payload)) {
    return [
      {
        kind: "opaque",
        target: "an eval payload with unresolved expansion",
        repo: { cwd: cwd.path, gitDir: inheritedGitDir },
        // An already-unresolved location stays unresolved: the payload
        // could land the move anywhere, so the decision step fails closed.
        ...(cwd.unresolved !== undefined ? { unresolvedCwd: cwd.unresolved } : {}),
      },
    ];
  }
  return findBranchMovesIn(payload, cwd, inheritedGitDir, execfail);
}

/**
 * `rtk <tool> …` runs the command behind its subcommand, so the wrapped
 * command must be scanned like a bare one — the same expansion the shared
 * `unwrapPrefixes` applies. Proxy subcommands and executor argv forms
 * splice the inner tokens back into `toks` for the walk to continue at;
 * executor `-c`/`--shell` payloads are rescanned as shell text like
 * `eval`. Help/version flags print and exit, ending the scan.
 */
function expandRtkMove(
  toks: string[],
  i: number,
  moves: BranchMove[],
  cur: CwdState,
  envGitDir: string | undefined,
  carry: CarryCtx,
): { i: number; childScope: boolean } {
  const expanded = expandRtk(toks.slice(i));
  if (expanded === null) return { i: toks.length, childScope: false };
  if ("scan" in expanded) {
    moves.push(
      ...evalPayloadMoves(
        expanded.scan,
        cwdWithWorkDir(cur, carry.workDir),
        carriedGitDir(carry, envGitDir),
      ),
    );
    return { i: toks.length, childScope: false };
  }
  if (expanded.tokens.length === 0) return { i: toks.length, childScope: false };
  // Executor argv splices back into the walk so wrappers and nested rtk
  // inside it still dispatch — but it runs as rtk's child process, so a
  // `cd`/env assignment in it cannot move the parent shell's cwd. The
  // caller marks the rest of the segment child-scoped.
  toks.splice(i, toks.length - i, ...expanded.tokens);
  return { i, childScope: true };
}

type ExitStatus = "success" | "failure" | "unknown";

interface GitDirState {
  value: string | undefined;
  exported: boolean;
}

/** AND-OR/pipeline flow used to tell whether a state-changing segment really
 * runs. `pipeOpen` defers the list update until a pipeline's last stage so the
 * pipeline's exit status (not its first stage's) feeds the next `&&`/`||`. */
interface FlowState {
  list: ExitStatus;
  pipeOpen: boolean;
  pipePrevSep: string;
  pipeStatus: ExitStatus;
}

function freshFlow(): FlowState {
  return { list: "success", pipeOpen: false, pipePrevSep: "", pipeStatus: "unknown" };
}

function negateStatus(status: ExitStatus): ExitStatus {
  if (status === "success") return "failure";
  if (status === "failure") return "success";
  return "unknown";
}

function segmentExitStatus(toks: string[]): ExitStatus {
  if (toks.length === 0) return "success";
  if (toks[0] === "!") return negateStatus(segmentExitStatus(toks.slice(1)));
  if (SHELL_KEYWORDS.has(toks[0])) return "unknown";
  const cmd = baseName(toks[0]);
  if (cmd === "true" || cmd === ":") return "success";
  if (cmd === "false") return "failure";
  if (cmd === "export" || cmd === "unset") return "success";
  if (toks.every((t) => isEnvAssignment(t))) return "success";
  return "unknown";
}

function combineStatus(prevSep: string, before: ExitStatus, status: ExitStatus): ExitStatus {
  if (prevSep === "&&") {
    if (before === "failure" || status === "failure") return "failure";
    if (before === "success" && status === "success") return "success";
    return "unknown";
  }
  if (prevSep === "||") {
    if (before === "success" || status === "success") return "success";
    if (before === "failure" && status === "failure") return "failure";
    return "unknown";
  }
  return status;
}

function exportedGitDir(state: GitDirState): string | undefined {
  return state.exported ? state.value : undefined;
}

function applyExportUnset(toks: string[], i: number, state: GitDirState, isExport: boolean): void {
  if (isExport) {
    let unexport = false;
    for (let k = i + 1; k < toks.length; k++) {
      const a = toks[k];
      if (a === "--") continue;
      if (a.startsWith("-") && a !== "-") {
        for (const ch of a.slice(1)) if (ch === "n") unexport = true;
        continue;
      }
      if (a === "GIT_DIR") {
        state.exported = !unexport;
      } else if (a.startsWith("GIT_DIR=")) {
        state.value = a.slice("GIT_DIR=".length);
        state.exported = !unexport;
      }
    }
    return;
  }
  let functionOnly = false;
  let variableOnly = false;
  for (let k = i + 1; k < toks.length; k++) {
    const a = toks[k];
    if (a === "--") continue;
    if (a.startsWith("-") && a !== "-") {
      for (const ch of a.slice(1)) {
        if (ch === "f") functionOnly = true;
        if (ch === "v") variableOnly = true;
      }
      continue;
    }
    if (a === "GIT_DIR" && (!functionOnly || variableOnly)) {
      state.value = undefined;
      state.exported = false;
    }
  }
}

export function findBranchMoves(command: string, sessionCwd?: string): BranchMove[] {
  return findBranchMovesIn(command, { path: sessionCwd ?? "" });
}

function findBranchMovesIn(command: string, start: CwdState, inheritedGitDir?: string, execfail = false): BranchMove[] {
  const out: BranchMove[] = [];
  let cur: CwdState = { ...start };
  const stack: CwdState[] = [];
  let execfailOn = execfail;
  const execfailStack: boolean[] = [];
  const flowStack: FlowState[] = [];
  const gitDirStack: GitDirState[] = [];
  let flow = freshFlow();
  let shellGitDir: GitDirState = { value: inheritedGitDir, exported: inheritedGitDir !== undefined };
  const seps: string[] = [];
  const segments = splitSegments(command, seps);
  for (const [si, seg] of segments.entries()) {
    if (seg === "(") {
      stack.push(cur);
      execfailStack.push(execfailOn);
      flowStack.push(flow);
      flow = freshFlow();
      gitDirStack.push(shellGitDir);
      shellGitDir = { ...shellGitDir };
      continue;
    }
    if (seg === ")") {
      if (stack.length > 0) {
        cur = stack.pop() as CwdState;
        execfailOn = execfailStack.pop() as boolean;
        flow = flowStack.pop() ?? freshFlow();
        shellGitDir = gitDirStack.pop() ?? shellGitDir;
      }
      continue;
    }
    if (seg === "{") continue;
    for (const inner of extractInnerCommands(seg)) {
      const saved = cur;
      for (const move of findBranchMovesIn(inner, cur, exportedGitDir(shellGitDir), execfailOn)) out.push(move);
      cur = saved;
    }
    const toks = splitTokens(seg);
    const prevSep = seps[si];
    const nextSep = seps[si + 1];
    const status = segmentExitStatus(toks);
    if (flow.pipeOpen && prevSep !== "|" && prevSep !== "|&") {
      flow.list = combineStatus(flow.pipePrevSep, flow.list, flow.pipeStatus);
      flow.pipeOpen = false;
    }
    const condRuns =
      prevSep === "&&"
        ? flow.list === "success"
          ? true
          : flow.list === "failure"
            ? false
            : "unknown"
        : prevSep === "||"
          ? flow.list === "failure"
            ? true
            : flow.list === "success"
              ? false
              : "unknown"
          : true;
    // `inShell` is the parent-shell test for execfail; `stateShell` is the
    // same pipeline/background test scoped to the innermost `( )`, so GIT_DIR
    // changes persist within a subshell but still not across `|`/`&`.
    const inShell = runsInCurrentShell(seps, si, stack.length);
    const stateShell = runsInCurrentShell(seps, si, 0);
    const canPersist = stateShell && condRuns === true;
    if (prevSep === "|" || prevSep === "|&") {
      flow.pipeStatus = status;
    } else if (nextSep === "|" || nextSep === "|&") {
      flow.pipeOpen = true;
      flow.pipePrevSep = prevSep;
      flow.pipeStatus = status;
    } else {
      flow.list = combineStatus(prevSep, flow.list, status);
    }
    if (toks.length > 0 && toks.every((t) => isEnvAssignment(t))) {
      if (canPersist) {
        for (const t of toks) {
          if (t.startsWith("GIT_DIR=")) shellGitDir.value = t.slice("GIT_DIR=".length);
        }
      }
      continue;
    }
    let i = 0;
    let envGitDir: string | undefined = exportedGitDir(shellGitDir);
    const carry: CarryCtx = {};
    let exitsShell = false;
    // rtk executor argv runs as a child process: its cd/env-assign head
    // cannot move the parent shell, so the rest of the segment is scoped.
    let childScope = false;
    // A wrapper that spawns a child (`sudo cd`, `env cd`) cannot move the
    // parent shell's cwd either; sticky for the rest of the segment.
    let childCommand = false;
    while (i < toks.length) {
      const t = toks[i];
      if (isEnvAssignment(t)) {
        if (childScope) break;
        if (t.startsWith("GIT_DIR=")) envGitDir = t.slice("GIT_DIR=".length);
        i++;
        continue;
      }
      if (SHELL_KEYWORDS.has(t)) {
        i++;
        continue;
      }
      if ((baseName(t) === "export" || baseName(t) === "unset") && !childScope && !childCommand && stateShell) {
        // `export`/`unset` change the shell variable for later commands in
        // this shell; a conditional or pipeline/background occurrence may not
        // run, so only a definitely-running segment updates the tracked state.
        if (canPersist) applyExportUnset(toks, i, shellGitDir, baseName(t) === "export");
        break;
      }
      if (baseName(t) === "shopt" && !childScope && !childCommand && inShell) {
        execfailOn = shoptExecfail(toks, i) ?? execfailOn;
        break;
      }
      if (baseName(t) === "cd" || baseName(t) === "pushd" || baseName(t) === "popd") {
        if (childScope || childCommand) break;
        cur = applyCd(toks.slice(i), cwdWithWorkDir(cur, carry.workDir));
        break;
      }
      if (baseName(t) === "git") {
        // Route the carried `env -C` chain through the cwd state, exactly as
        // the rtk script path does, so an opaque dir fails closed instead of
        // being judged against the session cwd.
        parseGitCallWithWorkDir(toks, i, out, {
          envGitDir: carriedGitDir(carry, envGitDir),
          envWorkDir: undefined,
          segmentCwd: cwdWithWorkDir(cur, carry.workDir),
        });
        break;
      }
      if (baseName(t) === "rtk") {
        const rtk = expandRtkMove(toks, i, out, cur, envGitDir, carry);
        i = rtk.i;
        if (rtk.childScope) childScope = true;
        continue;
      }
      if (t in WRAPPERS) {
        if (t === "exec" && !childScope && !childCommand) exitsShell = execHasCommand(toks, i);
        if (WRAPPERS[t].child) childCommand = true;
        i = skipWrapper(toks, i, t, out, { segmentCwd: cur, envGitDir, carry });
        continue;
      }
      const payloadFlags = PAYLOAD_FLAGS[t];
      if (payloadFlags !== undefined) {
        if (t === "eval") {
          const rest = toks.slice(i + 1).join(" ");
          const saved = cur;
          for (const move of evalPayloadMoves(rest, cwdWithWorkDir(cur, carry.workDir), carriedGitDir(carry, envGitDir), execfailOn)) out.push(move);
          cur = saved;
          break;
        }
        const valueFlags = WRAPPERS[t]?.valueFlags ?? SHELL_VALUE_FLAGS[t] ?? new Set<string>();
        for (let k = i + 1; k < toks.length; k++) {
          const a = toks[k];
          const slot = payloadSlot(t, a, valueFlags);
          if (slot !== undefined) {
            const saved = cur;
            const payloadWord = slot ?? toks[k + 1] ?? "";
            const tail = t === "env" ? toks.slice(slot === null ? k + 2 : k + 1) : [];
            const payload = tail.length > 0 ? `${payloadWord} ${tail.join(" ")}` : payloadWord;
            for (const move of findBranchMovesIn(payload, cwdWithWorkDir(cur, carry.workDir), carriedGitDir(carry, envGitDir), t === "bash" ? shellExecfail(toks, i + 1, k) : false)) out.push(move);
            cur = saved;
            break;
          }
          if (a.startsWith("-") && a !== "-") {
            // A value-taking flag of this shell consumes the token after it,
            // so the walk does not stop there: `bash -o posix -c 'git switch
            // feat'` and `bash -O extglob -c '...'` both reach the `-c`
            // whose payload is the command. A value that is itself a flag
            // (`bash -O -c '...'`, where `-O`'s argument is optional) is not
            // consumed, and the walk continues past it as a flag.
            const { name, hasAttached } = flagParts(a);
            if (!hasAttached && valueFlags.has(name)) {
              const next = toks[k + 1];
              if (next !== undefined && !(next.startsWith("-") && next !== "-")) k++;
            }
            continue;
          }
          break;
        }
        break;
      }
      break;
    }
    if (
      exitsShell &&
      execExitsShell(seps, si, stack.length, execfailOn, redirectTail(seg) !== "")
    )
      break;
  }
  return out;
}

/**
 * The result of a pin lookup. `null` (no pin) stays outside the union: the
 * three states below are the ones the decision step cannot treat as "this
 * checkout carries no pin".
 *
 * - `unresolved`: the repository a command targets cannot be placed, so the
 *   pin it may carry cannot be read. A move into an unidentified repository
 *   fails closed: it is not judged by the caller's repository, whose pin may
 *   be a different one.
 * - `unreadable`: the registry could not be read, so the pin this checkout
 *   may carry is unknown. An unknown pin is not an absent pin: a move that
 *   cannot be checked fails closed.
 * - `branch`: the branch this checkout is pinned to.
 */
export type PinLookup =
  | { kind: "branch"; name: string }
  | { kind: "unresolved" }
  | { kind: "unreadable" };

/**
 * The effective branch of a repository during one command.
 *
 * - `on`: HEAD is on the named branch.
 * - `none`: HEAD names no branch (a detached head, or a lookup that failed).
 * - `unknown`: a landing the scanner cannot resolve (`switch -`, opaque
 *   targets that may expand to trunk). Later moves in the same command fail
 *   closed, since they cannot be proven to start off trunk.
 */
export type EffectiveBranch =
  | { kind: "on"; name: string }
  | { kind: "none" }
  | { kind: "unknown" };

/**
 * Tracks the effective branch per repo location, seeded from the
 * pre-command lookup and updated by protected landings as the command
 * executes.
 *
 * Keys sharing a path-prefix relation resolve to the same worktree (a
 * subdirectory and its root are one repo), so state is shared across them:
 * the longest already-seen key that prefixes (or is prefixed by) this repo's
 * cwd - with equal gitDir - wins over a fresh lookup, which would otherwise
 * see only the pre-command branch.
 */
class EffectiveBranchTracker {
  private readonly state = new Map<string, EffectiveBranch>();

  private static keyOf(repo: { cwd: string; gitDir?: string }): string {
    return `${repo.cwd}${repo.gitDir === undefined ? "" : `\0${repo.gitDir}`}`;
  }

  /** The key whose state covers this repo, or undefined when none does. */
  sharedKey(repo: { cwd: string; gitDir?: string }): string | undefined {
    let best: string | undefined;
    for (const key of this.state.keys()) {
      const sep = key.indexOf("\0");
      const keyCwd = sep === -1 ? key : key.slice(0, sep);
      const keyGitDir = sep === -1 ? undefined : key.slice(sep + 1);
      if (keyGitDir !== repo.gitDir) continue;
      if (keyCwd === repo.cwd || repo.cwd.startsWith(keyCwd + "/") || keyCwd.startsWith(repo.cwd + "/")) {
        if (best === undefined || keyCwd.length > (best.indexOf("\0") === -1 ? best.length : best.indexOf("\0"))) best = key;
      }
    }
    return best;
  }

  get(key: string): EffectiveBranch | undefined {
    return this.state.get(key);
  }

  /** Records the state for this repo, reusing the shared key when one covers it. */
  set(repo: { cwd: string; gitDir?: string }, branch: EffectiveBranch): void {
    this.state.set(this.sharedKey(repo) ?? EffectiveBranchTracker.keyOf(repo), branch);
  }
}

const RECIPE_ROOT_NOTE = " (run from the repository's main checkout)";

/**
 * Why a delete is refused. Each case names what the delete would destroy;
 * the refusal text is looked up in `DELETE_REASONS`.
 */
type DeleteReason =
  | { kind: "opaque" }
  | { kind: "pin-elsewhere"; branch: string }
  | { kind: "protected"; branch: string }
  | { kind: "pin"; branch: string }
  | { kind: "head" }
  | { kind: "current"; branch: string };

/**
 * Why a rename is refused.
 *
 * - `protected-source`: the rename removes a protected branch.
 * - `forced-overwrites-pin`: a forced rename overwrites a pinned branch.
 * - `forced-overwrites-protected`: a forced rename overwrites a protected one.
 * - `destroys-pin-elsewhere`: the rename removes a branch another worktree
 *   is pinned to.
 * - `destroys-pin`: the rename removes the branch this worktree is pinned to.
 */
type RenameReason =
  | { kind: "protected-source"; from: string }
  | { kind: "forced-overwrites-pin"; to: string; whose: string }
  | { kind: "forced-overwrites-protected"; to: string }
  | { kind: "destroys-pin-elsewhere"; from: string }
  | { kind: "destroys-pin"; from: string; pinned: string };

/** Fills `{name}` placeholders in a refusal template. */
function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);
}

/** The refused target and the advice, per delete case. */
const DELETE_REASONS: Record<DeleteReason["kind"], { label: string; advice: string }> = {
  opaque: {
    label: "an opaque ref that may be protected or pinned",
    advice: "Use a literal branch name",
  },
  "pin-elsewhere": {
    label: 'the branch "{branch}" another worktree is pinned to',
    advice: 'Keep the branch "{branch}"',
  },
  protected: {
    label: 'the protected branch "{branch}"',
    advice: 'Keep the protected branch "{branch}"',
  },
  pin: {
    label: 'the branch "{branch}" this worktree is pinned to',
    advice: 'Keep this checkout on "{branch}"',
  },
  head: {
    label: "this checkout's HEAD",
    advice: "Keep this checkout as it is",
  },
  current: {
    label: 'the branch "{branch}"',
    advice: 'Keep this checkout on "{branch}"',
  },
};

/**
 * Names the case a delete falls into, or null when the delete touches
 * nothing the guard protects.
 *
 * The guard only speaks for the branches it protects: the protected set,
 * the pin, and any branch pinned elsewhere in the registry. An opaque
 * delete cannot be proven safe, so it fails closed.
 */
function classifyDelete(c: {
  opaque: boolean;
  destroysPinElsewhere: boolean;
  destroysPin: boolean;
  destroysProtected: boolean;
  destroysCurrent: boolean;
  destroysHead: boolean;
  deleted: string;
  pinned: string | null;
  branch: string | null;
}): DeleteReason | null {
  // A delete that destroys nothing the guard protects is not its business.
  if (!c.destroysHead && !c.destroysCurrent && !c.destroysPin && !c.destroysPinElsewhere && !c.destroysProtected) {
    return null;
  }
  // The guard only speaks for the branches it protects: the protected set,
  // the pin, and any branch pinned elsewhere in the registry. An opaque
  // delete cannot be proven safe, so it fails closed.
  const guarded = c.opaque || c.pinned !== null ||
    c.destroysPinElsewhere || c.destroysProtected ||
    (c.branch !== null && PROTECTED_BRANCHES.has(c.branch));
  if (!guarded) return null;
  if (c.opaque) return { kind: "opaque" };
  if (c.destroysPinElsewhere && !c.destroysPin) {
    return { kind: "pin-elsewhere", branch: c.deleted };
  }
  if (c.destroysProtected && !c.destroysCurrent && !c.destroysPin) {
    return { kind: "protected", branch: c.deleted };
  }
  if (c.destroysPin && !c.destroysHead) {
    return { kind: "pin", branch: c.pinned ?? c.deleted };
  }
  if (c.branch === null) return { kind: "head" };
  return { kind: "current", branch: c.branch };
}

/**
 * Names the case a rename falls into, or null when the rename is allowed.
 *
 * A rename removes the source ref, whichever branch is being renamed and
 * whatever the destination is. Git recreates only the destination:
 * `git branch -m main backup` leaves no `main`, and neither does
 * `git branch -m main release` even though `release` is protected. That is
 * not a move the protected set tolerates - switching to `release` keeps
 * both refs - so a protected source is refused whether or not it is this
 * checkout's branch.
 */
function classifyRename(c: {
  from: string | undefined;
  to: string;
  current: boolean;
  forced: boolean;
  branch: string | null;
  pinned: string | null;
  isPinnedBranch: (branch: string) => boolean;
}): RenameVerdict {
  const renamesHere = c.current || c.from === c.branch;
  const renamesPinned = c.pinned !== null && c.from === c.pinned;
  const renamesPinnedElsewhere = !renamesPinned && c.from !== undefined && c.isPinnedBranch(c.from);
  if (c.from !== undefined && PROTECTED_BRANCHES.has(c.from)) {
    return { kind: "block", reason: { kind: "protected-source", from: c.from } };
  }
  // A forced rename can overwrite the destination branch:
  // `git branch -M old pinned-branch` deletes `pinned-branch` and renames
  // `old` to it, and `git branch -M main release` replaces the protected
  // branch `release` with `main`. This check runs regardless of whether the
  // rename touches this checkout's branch.
  if (c.forced) {
    const destPinned = c.pinned !== null && c.to === c.pinned;
    const destPinnedElsewhere = !destPinned && c.isPinnedBranch(c.to);
    const destProtected = PROTECTED_BRANCHES.has(c.to);
    if (destPinned || destPinnedElsewhere) {
      return {
        kind: "block",
        reason: {
          kind: "forced-overwrites-pin",
          to: c.to,
          whose: destPinnedElsewhere ? "another worktree's pin" : "this worktree's pin",
        },
      };
    }
    if (destProtected) {
      return { kind: "block", reason: { kind: "forced-overwrites-protected", to: c.to } };
    }
  }
  // Not a move here - the rename targets another branch, so this checkout
  // stays where it is and the rest of the move is not judged.
  if (!renamesHere && !renamesPinned && !renamesPinnedElsewhere) return { kind: "skip" };
  if (renamesPinnedElsewhere && !renamesHere) {
    return { kind: "block", reason: { kind: "destroys-pin-elsewhere", from: c.from ?? "" } };
  }
  if (renamesPinned && !renamesHere) {
    return { kind: "block", reason: { kind: "destroys-pin", from: c.from ?? "", pinned: c.pinned ?? "" } };
  }
  return { kind: "proceed" };
}

/**
 * The verdict on a rename: `block` refuses it, `skip` means the rename
 * targets another branch so this checkout does not move and the rest of
 * the move is not judged, `proceed` means the rename is a move here that
 * the rest of the decision handles.
 */
type RenameVerdict =
  | { kind: "block"; reason: RenameReason }
  | { kind: "skip" }
  | { kind: "proceed" };

/** The refusal text, per rename case. */
const RENAME_REASONS: Record<RenameReason["kind"], string> = {
  "protected-source":
    'Renaming the protected branch "{from}" would remove it, ' +
    "so it is not allowed. Keep the protected branch name, or open a worktree " +
    `under .worktrees/ for any other branch${RECIPE_ROOT_NOTE}: `,
  "forced-overwrites-pin":
    'Forced rename to "{to}" would overwrite {whose} on "{to}", ' +
    "so it is not allowed. Keep the branch name, or unpin that worktree " +
    `first${RECIPE_ROOT_NOTE}: `,
  "forced-overwrites-protected":
    'Forced rename to "{to}" would overwrite the protected branch "{to}", ' +
    `so it is not allowed. Keep the protected branch name${RECIPE_ROOT_NOTE}: `,
  "destroys-pin-elsewhere":
    'Renaming branch "{from}" would leave another worktree\'s pin pointing at nothing, ' +
    "so it is not allowed. Keep the branch name, or unpin that worktree " +
    `first${RECIPE_ROOT_NOTE}: `,
  "destroys-pin":
    'Renaming branch "{from}" would leave the pin on "{pinned}" pointing at nothing, ' +
    "so it is not allowed. Keep the pinned branch name, or unpin this worktree " +
    `first${RECIPE_ROOT_NOTE}: `,
};

export async function decideBranchGuard(
  moves: BranchMove[],
  branchAt: (repo: { cwd: string; gitDir?: string }) => string | null | Promise<string | null>,
  cwd: string,
  expectedAt: (
    repo: { cwd: string; gitDir?: string },
  ) => PinLookup | null | Promise<PinLookup | null> = () => null,
  pathAt: (
    repo: { cwd: string; gitDir?: string },
    path: string,
  ) => boolean | Promise<boolean> = () => false,
  isPinnedBranch: (branch: string) => boolean = () => false,
): Promise<{ blocked: true; reason: string } | { blocked: false }> {
  const tracker = new EffectiveBranchTracker();
  for (const move of moves) {
    const targetLabel =
      move.target === "previous branch (-)" ||
      move.target === "detached HEAD" ||
      move.target.startsWith("new branch") ||
      move.target.startsWith("orphan branch") ||
      move.target.startsWith("renamed branch") ||
      move.target.startsWith("opaque") ||
      move.target.startsWith("'")
        ? move.target
        : `'${move.target}'`;
    const landingProtected = protectedLanding(move);
    const landsOn = move.kind === "switch" ? move.to : undefined;
    if (move.unresolvedCwd !== undefined) {
      return {
        blocked: true,
        reason:
          `Command switches branches in an unresolvable location ("${move.unresolvedCwd}"). ` +
          `Keep this checkout on trunk and work in an isolated worktree under .worktrees/ ` +
          `instead of switching branches here (run from the repository root): ` +
          worktreeRecipe(move),
      };
    }
    const repo = move.repo ?? { cwd };
    // `git checkout <path>` restores a file from the index; it does not move
    // HEAD. Git resolves the argument to a ref first, though: a branch of
    // that name wins over a tracked path of the same name, and a tag or a
    // commit detaches HEAD. So the argument counts as a path only when git
    // says no ref resolves it and the index has it. Anything else is
    // treated as a branch, and the move is judged as one.
    const pathTarget = move.kind === "switch" || move.kind === "detach" ? move.pathTarget : undefined;
    if (pathTarget !== undefined && await pathAt(repo, pathTarget)) continue;
    const lookupKey = tracker.sharedKey(repo);
    let branch: string | null;
    let unknownLanding = false;
    const known = lookupKey === undefined ? undefined : tracker.get(lookupKey);
    if (known === undefined) {
      branch = await branchAt(repo);
      tracker.set(repo, branch === null ? { kind: "none" } : { kind: "on", name: branch });
    } else if (known.kind === "unknown") {
      branch = null;
      unknownLanding = true;
    } else {
      branch = known.kind === "on" ? known.name : null;
    }
    if (unknownLanding) {
      const quoted = move.target.startsWith("'") ? move.target : `'${move.target}'`;
      return {
        blocked: true,
        reason:
          `Command switches branches to an unresolvable destination and then to ${quoted}; ` +
          `the intermediate branch cannot be proven off trunk. ` +
          `Keep this checkout on trunk and work in an isolated worktree under .worktrees/ ` +
          `instead of switching branches here (run from the repository root): ` +
          worktreeRecipe(move),
      };
    }
    // A force-create onto the branch HEAD is already on does not change the
    // branch identity: `git switch -C main` on `main` resets the tip and
    // stays on `main`. That is a tip rewrite, not a move.
    //
    // A forced *rename* is excluded even when its destination names the
    // current branch: `git branch -M feature main` on `main` replaces the
    // protected `main` ref with `feature`'s history, so it is not the
    // harmless tip rewrite the shortcut covers. The rename path below
    // judges that destination.
    //
    // A tree that has already left its pin is an invalid pinned state, and
    // it fails closed rather than being waved through: a pin on
    // `feature-task` with HEAD on `main` is not "no move" just because the
    // force-create lands on the branch HEAD happens to name. The pin is read
    // here so the shortcut cannot skip that state.
    const pinLookup = await expectedAt(repo);
    if (pinLookup?.kind === "unresolved") {
      return {
        blocked: true,
        reason:
          `The repository this command targets cannot be identified, so the branch ` +
          `it is on cannot be checked. Refusing to move it. Run the command in the ` +
          `repository it belongs to, or open a worktree under .worktrees/ for the ` +
          `branch you want: ` +
          worktreeRecipe(move),
      };
    }
    if (pinLookup?.kind === "unreadable") {
      return {
        blocked: true,
        reason:
          `The worktree registry could not be read, so the branch this checkout is ` +
          `pinned to cannot be checked. Refusing to move it. Repair or remove the ` +
          `registry, or run the command in a checkout the registry does not ` +
          `pin${RECIPE_ROOT_NOTE}: ` +
          worktreeRecipe(move),
      };
    }
    if (move.kind === "create" && move.forced === true && move.name === branch) {
      const shortcutPin = pinLookup?.kind === "branch" ? pinLookup.name : null;
      if (shortcutPin !== null && shortcutPin !== branch) {
        return {
          blocked: true,
          reason:
            `This worktree is pinned to "${shortcutPin}" but HEAD is on "${branch}"; ` +
            `switching to ${targetLabel} is not allowed. ` +
            `Return with \`git switch ${shellQuote(shortcutPin)}\`, or open a new worktree ` +
            `under .worktrees/ instead of switching branches here ` +
            `(run from the repository's main checkout): ` +
            worktreeRecipe(move, branch ?? undefined),
        };
      }
      continue;
    }
    const poisons = move.kind === "previous" || move.kind === "opaque";
    const pinned = pinLookup?.kind === "branch" ? pinLookup.name : null;
    if (move.kind === "rename") {
      const renameReason = classifyRename({
        from: move.from,
        to: move.to,
        current: move.current === true,
        forced: move.forced === true,
        branch,
        pinned,
        isPinnedBranch,
      });
      if (renameReason.kind === "skip") continue;
      if (renameReason.kind === "block") {
        const reason = renameReason.reason;
        return {
          blocked: true,
          reason:
            fill(RENAME_REASONS[reason.kind], {
              from: reason.kind === "forced-overwrites-pin" || reason.kind === "forced-overwrites-protected"
                ? ""
                : reason.from,
              to: reason.kind === "forced-overwrites-pin" || reason.kind === "forced-overwrites-protected"
                ? reason.to
                : "",
              whose: reason.kind === "forced-overwrites-pin" ? reason.whose : "",
              pinned: reason.kind === "destroys-pin" ? reason.pinned : "",
            }) +
            worktreeRecipe(move),
        };
      }
    }
    // A delete of the branch this checkout is on destroys the branch
    // identity the guard protects: `git update-ref -d HEAD` removes the
    // branch HEAD points at, and `--no-deref -d HEAD` removes HEAD
    // itself, which leaves the checkout in no repository at all. A
    // delete of another branch does not touch this checkout.
    if (move.kind === "delete") {
      const opaque = move.refs.length !== 1;
      const rawDeleted = move.refs.length === 1 ? move.refs[0] : undefined;
      const deleted = rawDeleted === undefined ? "" : rawDeleted === "HEAD" ? "HEAD" : shortBranchName(rawDeleted);
      const destroysHead = deleted === "HEAD" || opaque;
      const destroysCurrent = branch !== null && deleted === branch;
      // The pinned branch must survive too: a worktree whose HEAD no
      // longer names it (a detach, a broken lookup) is an invalid pinned
      // state, and deleting the branch it was pinned to would leave the
      // pin pointing at nothing.
      const destroysPin = pinned !== null && deleted === pinned;
      const destroysPinElsewhere = !opaque && !destroysPin && isPinnedBranch(deleted);
      const destroysProtected = !opaque && PROTECTED_BRANCHES.has(deleted);
      const reason = classifyDelete({
        opaque,
        destroysPinElsewhere,
        destroysPin,
        destroysProtected,
        destroysCurrent,
        destroysHead,
        deleted,
        pinned,
        branch,
      });
      if (reason === null) continue;
      const texts = DELETE_REASONS[reason.kind];
      const vars = { branch: reason.kind === "opaque" || reason.kind === "head" ? "" : reason.branch };
      const where = fill(texts.label, vars);
      const keep = fill(texts.advice, vars);
      return {
        blocked: true,
        reason:
          `Deleting ${move.target} ${opaque ? "could" : "would"} destroy ${where}, so it is not allowed. ` +
          `${keep} and open a separate worktree under .worktrees/ for any other ` +
          `branch${RECIPE_ROOT_NOTE}: ` +
          worktreeRecipe(move),
      };
    }
    if (branch === null) {
      // A pinned worktree whose HEAD names no branch lost its pin (a detach
      // or a broken lookup): the branch the tree exists for cannot be
      // proven, so fail closed. Without a pin there is nothing to protect —
      // the lookup may simply have failed outside a repo.
      if (pinned !== null) {
        // Landing back on the pin is the way back into the pinned state, so
        // it is the one move allowed from here — and a later move in the
        // same command must see that state.
        if (landsOn === pinned && !isCreation(move)) {
          tracker.set(repo, { kind: "on", name: pinned });
          continue;
        }
        return {
          blocked: true,
          reason:
            `This worktree is pinned to "${pinned}" but HEAD is not on it; ` +
            `switching to ${targetLabel} is not allowed. ` +
            `Return with \`git switch ${shellQuote(pinned)}\`, or open a new worktree ` +
            `under .worktrees/ instead of switching branches here ` +
            `(run from the repository's main checkout): ` +
            // The worktree is detached, so the recipe cannot read a start
            // point off HEAD here. The pin still names the branch the tree
            // exists for, which is the start point the refused move would
            // have used, so the recipe carries it rather than silently
            // falling back to the main checkout's tip.
            worktreeRecipe(move, pinned),
        };
      }
      if (landingProtected !== null) tracker.set(repo, { kind: "on", name: landingProtected });
      else if (poisons) tracker.set(repo, { kind: "unknown" });
      continue;
    }
    // With a record: the pinned branch replaces the protected set. HEAD
    // must be on that branch, so the only landing that is not a move off
    // the pin is one back onto it. A tree that is already off the pin (a
    // stale record, a prior bypass) is an invalid pinned state: it fails
    // closed instead of falling back to the protected-set rule, which would
    // leave the pin unprotected exactly when it stopped holding.
    if (pinned !== null) {
      if (landsOn === pinned && !isCreation(move)) {
        tracker.set(repo, { kind: "on", name: pinned });
        continue;
      }
      return {
        blocked: true,
        reason:
          (branch === pinned
            ? `On branch "${branch}", the branch this worktree is pinned to; ` +
              `switching to ${targetLabel} is not allowed. ` +
              `Keep this worktree on ${branch} and open a new one under .worktrees/ ` +
              `instead of switching branches here (run from the repository's main checkout): `
            : `This worktree is pinned to "${pinned}" but HEAD is on "${branch}"; ` +
              `switching to ${targetLabel} is not allowed. ` +
              `Return with \`git switch ${shellQuote(pinned)}\`, or open a new worktree ` +
              `under .worktrees/ instead of switching branches here ` +
              `(run from the repository's main checkout): `) +
          worktreeRecipe(move, branch ?? undefined),
      };
    }
    if (PROTECTED_BRANCHES.has(branch)) {
      const landsBack = landingProtected !== null;
      if (landsBack && !isCreation(move)) {
        tracker.set(repo, { kind: "on", name: landingProtected });
        continue;
      }
      return {
        blocked: true,
        reason:
          `On protected branch "${branch}"; switching to ${targetLabel} is not allowed. ` +
          `Keep this checkout on ${branch} and work in an isolated worktree under .worktrees/ ` +
          `instead of switching branches here (run from the repository root): ` +
          worktreeRecipe(move),
      };
    }
    if (landingProtected !== null) tracker.set(repo, { kind: "on", name: landingProtected });
    else if (poisons) tracker.set(repo, { kind: "unknown" });
  }
  return { blocked: false };
}

export interface PinnedWorktree {
  path: string;
  branch: string;
}

/**
 * The outcome of a registry read. An empty record list means the registry
 * holds no records; `unreadable` means it could not be read, which is not
 * the same thing. A missing file is the normal case for a session that owns
 * no worktrees, but a file that exists and cannot be read or parsed may hold
 * live pins, and a checkout that is pinned must not look unpinned because
 * the guard could not read the registry. So the caller fails closed on
 * `unreadable`.
 */
export type RegistrySnapshot =
  | { status: "ok"; records: PinnedWorktree[] }
  | { status: "unreadable" };

/**
 * Worktree records written by the task orchestrator.
 */
export function readWorktreeRecords(
  dir: string = join(tmpdir(), "pi-bg-tasks"),
): RegistrySnapshot {
  const path = join(dir, "worktrees-registry.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    // No file at all (ENOENT) is "no pins".
    // ENOTDIR means a component of the registry path is not a directory,
    // which is an unreadable registry, not evidence that no registry exists.
    // A dangling symlink is a registry entry that resolves to nothing: the
    // path exists, so it is unreadable rather than absent. Check the entry
    // itself with lstat, which does not follow the final symlink, before
    // deciding.
    // Return null (unknown) for those cases so moves fail closed.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return { status: "unreadable" };
    try {
      lstatSync(path);
      return { status: "unreadable" };
    } catch (statError) {
      return (statError as NodeJS.ErrnoException).code === "ENOENT"
        ? { status: "ok", records: [] }
        : { status: "unreadable" };
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "unreadable" };
  }
  if (!Array.isArray(parsed)) return { status: "unreadable" };
  // A row that does not parse may be the pin for the checkout that is
  // moving. Dropping it would make that checkout look unpinned and judge
  // it by the protected-branch rule alone, so one malformed row makes the
  // whole registry unreadable and the guard fails closed on all of it.
  if (!parsed.every(isPinnedWorktree)) return { status: "unreadable" };
  return { status: "ok", records: parsed };
}

function isPinnedWorktree(row: unknown): row is PinnedWorktree {
  if (typeof row !== "object" || row === null) return false;
  const r = row as PinnedWorktree;
  return (
    typeof r.path === "string" &&
    r.path.length > 0 &&
    typeof r.branch === "string" &&
    r.branch.length > 0
  );
}

export function pinnedBranchIn(records: PinnedWorktree[], cwd: string): string | null {
  // Paths are compared with one separator: a Windows path uses `\`, and a
  // prefix match on `/` alone would miss the containment. They are also
  // compared without case on Windows, where `C:\\Repo` and `c:\\repo` are
  // the same directory.
  const target = comparablePath(cwd);
  let best: PinnedWorktree | null = null;
  for (const row of records) {
    if (row.branch.length === 0) continue;
    const path = comparablePath(row.path);
    if (target !== path && !target.startsWith(`${path}/`)) continue;
    if (best === null || path.length > best.path.length) best = row;
  }
  return best === null ? null : best.branch;
}

/** Whether `branch` is pinned by any worktree in the registry. */
export function isPinnedBranch(records: PinnedWorktree[], branch: string): boolean {
  return records.some((row) => row.branch === branch);
}

/**
 * The path a name points at. A symlink or a `..` segment names the same
 * directory as the path it resolves to, and a registry row or a command
 * directory may be written either way, so both sides are resolved before
 * they are compared. A path that is not absolute here is a name rather
 * than a location, and resolving it would anchor it at the process
 * directory, so it is left as written.
 */
function canonicalPath(path: string): string {
  if (!isAbsolute(path)) return path;
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * A path in the form the guard compares: one separator, no trailing one,
 * and without case when it names a Windows drive or a UNC share. A Windows
 * filesystem does not distinguish `C:\Repo` from `c:\repo`, nor
 * `\\server\share` from `\\SERVER\share`, so a registry row written with
 * different casing still names the same worktree.
 */
function comparablePath(path: string): string {
  let normalized = canonicalPath(path).replaceAll("\\", "/").replace(/\/+$/, "");
  // A UNC share keeps its two leading separators: resolving one collapses
  // them, and the share name is what the comparison is about.
  if (path.replaceAll("\\", "/").startsWith("//") && !normalized.startsWith("//")) {
    normalized = `/${normalized}`;
  }
  if (/^[A-Za-z]:\//.test(normalized)) return normalized.toLowerCase();
  if (normalized.startsWith("//")) return normalized.toLowerCase();
  return normalized;
}

/**
 * The worktree a git directory belongs to, or null when it cannot be
 * resolved. A linked worktree's git dir is `<repo>/.git/worktrees/<name>`,
 * whose `gitdir` file points at that worktree's own `.git`; a main
 * checkout's git dir is `<repo>/.git`.
 *
 * A command that targets a repository with `--git-dir` or `GIT_DIR` from
 * another directory moves *that* repository's HEAD, so the pin lookup has
 * to follow the git dir rather than the command's cwd.
 */
export function worktreePathForGitDir(gitDir: string): string | null {
  const dir = gitDir.replace(/[\\/]+$/, "");
  const normalized = dir.replaceAll("\\", "/");
  const marker = "/.git/worktrees/";
  const idx = normalized.indexOf(marker);
  if (idx !== -1) {
    try {
      const target = readFileSync(join(dir, "gitdir"), "utf8").trim();
      return target.length > 0 ? dirname(target) : null;
    } catch {
      return null;
    }
  }
  if (normalized.endsWith("/.git")) return dirname(dir);
  return null;
}

export default function protectBranchSwitching(
  pi: ExtensionAPI,
  readRecords: () => RegistrySnapshot = readWorktreeRecords,
  runGit: GitCommandRunner = execGit,
) {
  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;
    const command = event.input.command;
    if (!command.trim()) return;
    const moves = findBranchMoves(command, ctx.cwd);
    if (moves.length === 0) return;
    // argv form through the shared git seam, so no shell is involved and no
    // user text reaches an interpreter. `--git-dir` moves look the branch up
    // with the call's own global so the metadata dir resolves; otherwise the
    // lookup runs in the move's cwd.
    //
    // A plain working directory is answered from `.git/HEAD` without
    // spawning git. `readBranchFromHead` returns null in every case where
    // git has to decide, so the fast path never disagrees with the spawn.
    const branchAt = (repo: { cwd: string; gitDir?: string }): Promise<string | null> => {
      // The fast path reads the real filesystem, so it may only answer when the
      // caller is asking about the real filesystem: a test or another caller
      // that injected its own runner expects every read to go through it.
      if (runGit === execGit && repo.gitDir === undefined) {
        const fast = readBranchFromHead(repo.cwd);
        if (fast !== null) return Promise.resolve(fast);
      }
      // Ask for the FULLY QUALIFIED ref. `symbolic-ref --short` answers the
      // shortest UNAMBIGUOUS name, so a tag named `main` makes it answer
      // `heads/main`, which is not in the protected set.
      return runGit(
        { cwd: repo.cwd },
        repo.gitDir === undefined
          ? ["symbolic-ref", "--quiet", "HEAD"]
          : [`--git-dir=${repo.gitDir}`, "symbolic-ref", "--quiet", "HEAD"],
      ).then((r) => {
        if (r.code !== 0) return null;
        const ref = r.stdout.trim();
        if (!ref.startsWith("refs/heads/")) return null;
        return shortBranchName(ref) || null;
      });
    };
    // One registry read per tool call, shared across the command's moves.
    // A registry that holds no records yields no pin, never a throw: this
    // handler must not fail a tool call over its own bookkeeping. A
    // registry that could not be read yields an unknown pin, and the
    // decision fails closed on it.
    let records: RegistrySnapshot | undefined;
    let recordsRead = false;
    const pinnedBranchAt = (repo: { cwd: string; gitDir?: string }): PinLookup | null => {
      if (!recordsRead) {
        records = readRecords();
        recordsRead = true;
      }
      if (records?.status === "unreadable") return { kind: "unreadable" };
      const known = records?.status === "ok" ? records.records : [];
      // A command that targets another repository with `--git-dir` or
      // `GIT_DIR` moves that repository's HEAD, so the pin belongs to
      // the worktree the git dir names, not to the command's cwd. A
      // relative git dir is relative to that cwd.
      const gitDirPath = repo.gitDir === undefined
        ? null
        : worktreePathForGitDir(resolve(repo.cwd, repo.gitDir));
      // A git dir that resolves to no worktree names a repository the guard
      // cannot place. Its pin cannot be read, so the move fails closed
      // rather than borrowing the caller's cwd, which may be a different
      // repository whose pin says nothing about this one.
      if (repo.gitDir !== undefined && gitDirPath === null) return { kind: "unresolved" };
      const name = pinnedBranchIn(known, gitDirPath ?? repo.cwd);
      return name === null ? null : { kind: "branch", name };
    };
    // Whether a one-positional `git checkout` names a path in the index
    // rather than a ref. Git resolves the argument to a ref first: a
    // branch of that name wins over a tracked path of the same name, and
    // a tag or a commit detaches HEAD. So ask git about the ref first,
    // and call the argument a path only when no ref resolves it and the
    // index has it.
    const pathAt = async (
      repo: { cwd: string; gitDir?: string },
      path: string,
    ): Promise<boolean> => {
      const withGitDir = (args: string[]): string[] =>
        repo.gitDir === undefined ? args : [`--git-dir=${repo.gitDir}`, ...args];
      const asRef = await runGit({ cwd: repo.cwd }, withGitDir([
        "rev-parse",
        "--verify",
        "--quiet",
        path,
      ]));
      // Exit 1 is git's "not a valid object name": no ref resolves the
      // argument, so it may still name a path. Any other exit code means
      // git could not answer, and the argument stays a branch: the move
      // is then refused rather than guessed at.
      if (asRef.code !== 1) return false;
      const asPath = await runGit({ cwd: repo.cwd }, withGitDir([
        "ls-files",
        "--",
        path,
      ]));
      // The output is the matching path and a newline, so a file whose
      // name is only whitespace still counts: do not trim it away.
      return asPath.code === 0 && asPath.stdout.length > 0;
    };
    const isPinnedBranch = (branch: string): boolean => {
      if (!recordsRead) {
        records = readRecords();
        recordsRead = true;
      }
      if (records?.status !== "ok") return false;
      return records.records.some((row) => row.branch === branch);
    };
    const decision = await decideBranchGuard(
      moves,
      branchAt,
      ctx.cwd,
      pinnedBranchAt,
      pathAt,
      isPinnedBranch,
    );
    if (decision.blocked) return { block: true, reason: decision.reason };
  });
}

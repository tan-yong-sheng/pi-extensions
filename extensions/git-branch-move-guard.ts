/**
 * Branch move guard: refuses `git switch`, `git checkout`, `git symbolic-ref`,
 * and `git update-ref` commands that move a checkout OFF a protected branch
 * (main, master, release, production).
 *
 * Scope: movement away from trunk only. While the target repo's HEAD sits
 * on a protected branch, these moves are blocked and the refusal text
 * steers the model to an isolated worktree:
 *   - a branch switch or checkout (`git switch feat`, `git checkout feat`);
 *   - branch creation that switches (`checkout -b`, `switch -c`,
 *     `--orphan`);
 *   - previous-branch forms (`switch -`, `checkout -`) and detach;
 *   - low-level HEAD rewrites (`git symbolic-ref HEAD refs/heads/feat`,
 *     `git update-ref --no-deref HEAD <value>`) that bypass switch/checkout.
 *     A plain `git update-ref HEAD <value>` is not one of them: git
 *     dereferences it and rewrites the branch tip while HEAD stays on its
 *     branch, so the branch identity does not change.
 * Forms that never leave trunk pass: `git switch main`, `checkout HEAD`,
 * and every `checkout <ref> -- <path>` file restore. On a non-protected
 * branch nothing is blocked, so normal branch work off trunk stays open.
 *
 * Pinned worktrees: when a WorktreeRecord names the branch a worktree was
 * created for, that branch replaces the protected set as the thing HEAD must
 * stay on. The tree exists for one task, so any move off it is refused —
 * including a move onto `main` — while landing back on it still passes. No
 * record means no pin, and the protected-set rule above applies unchanged,
 * which keeps the session checkout and other tools' trees working.
 *
 * Verbatim examples, with the session checkout sitting on `main`, `master`, `release`, `production`:
 *
 *   blocked:  git switch feat
 *             git checkout -b feat
 *             git switch -                    (previous branch)
 *             git switch --detach
 *             git checkout --detach
 *             git symbolic-ref HEAD refs/heads/feat  (low-level bypass)
 *             git update-ref --no-deref HEAD HEAD    (low-level bypass)
 *             git update-ref -d HEAD                (deletes the branch)
 *             cd src && git checkout feat      (cd tracked per segment)
 *             git switch "$TARGET"            (indirection we cannot prove away)
 *             git -c alias.co='checkout feat' co   (in-command aliases expand)
 *             bash -c 'git switch feat'        (shell payloads are scanned)
 *
 *   allowed:  git switch main                  (lands on trunk; tracked, not blocked)
 *             git checkout main -- src/        (file restore; HEAD stays)
 *             git symbolic-ref HEAD            (read-only, no move)
 *             git update-ref HEAD abc123       (detach, not a branch switch)
 *             git switch                       (usage only; no move)
 *             git switch feat                  (only while HEAD is off trunk)
 *
 * No interactive approval: verdicts are hard blocks the model reads, the
 * same posture as git-trunk-commit-guard. The two guards are complementary.
 * That one refuses writes TO a protected branch; this one refuses
 * movement OFF it.
 *
 * Seams: command segmentation and tokenizing live in lib/shell-tokenize.ts
 * (`splitSegments`, `splitTokens`), shared with git-trunk-commit-guard.ts;
 * in-command alias expansion and `cd`/`pushd` tracking are shared with
 * git-trunk-commit-guard.ts (`expandCommandAlias`, `applyCd`);
 * bash-call narrowing and the `pi.exec` shape live in lib/bash-tool-call.ts.
 * `PROTECTED_BRANCHES` copies the set in git-trunk-commit-guard.ts; keep
 * the two in sync.
 *
 * Known limits, chosen deliberately (same class as git-trunk-commit-guard's):
 * static tokenizing cannot see through `timeout DURATION cmd`,
 * `watch`/`xargs`/`find -exec` command slots, `unshare`/`nsenter` wrappers,
 * an indirection in the command head (`$GIT switch feat`), or script files.
 * The consequences are asymmetric on purpose:
 *   - an indirection we cannot prove away fails closed on protected
 *     branches: in the branch target (`$VAR`, `$(...)`, backticks), and in
 *     the repo directory (`git -C "$REPO" switch feat`), where the branch
 *     lookup falls back to the session checkout;
 *   - a branch lookup that names no branch (detached HEAD, not a repo,
 *     git failure) fails open, because the policy is "no moving off a
 *     protected branch" and there is no protected branch to move off.
 *     A pinned worktree is the exception: losing the pin means losing the
 *     branch the tree exists for, so a detached pinned tree fails closed.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execGit, isBashToolCall, type GitCommandRunner } from "./lib/bash-tool-call.ts";
import { readBranchFromHead } from "./lib/git-branch-fast.ts";
import { shellQuote } from "./lib/shell-quote.ts";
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

/** A branch move a command performs (or attempts). */
export interface BranchMove {
  /**
   * Human-readable target: a branch name, or a label such as
   * `"new branch 'feat'"`, `"previous branch (-)"`, `"detached HEAD"`,
   * `"opaque target (indirection)"`.
   */
  target: string;
  /**
   * Static repo location the move runs against: the segment cwd (after
   * `cd`/`pushd` tracking), with a `-C` chain resolved into it, or a
   * `--git-dir`/GIT_DIR global carried for the lookup. Always set by
   * attachRepo; an unresolvable location carries `unresolvedCwd` so the
   * decision step fails closed instead of skipping.
   */
  repo: { cwd: string; gitDir?: string };
  /** Fail-closed marker when the repo location cannot be resolved
   * statically (`cd $VAR`, opaque `-C`, `GIT_DIR=$(...)`). */
  unresolvedCwd?: string;
  /**
   * Protected-branch destination this move lands on (normalized short
   * name), or null. Reported so the decision step can track the effective
   * branch through ordered moves (`switch main && switch feat`).
   */
  landsOnProtected: string | null;
  /**
   * Destination as a branch short name, when the scanner can prove one.
   * Absent for creations (the branch did not exist yet), opaque targets,
   * and the previous-branch dash. `landsOnProtected` stays the
   * protected-name specialization the trunk rule uses; a pinned worktree
   * compares against any name, so it needs this wider field.
   */
  landsOn?: string | null;
  /**
   * The argument of a one-positional `git checkout`. Git resolves it to a
   * ref first — a branch of that name wins over a tracked path of the same
   * name — and falls back to a path only when no ref resolves. The
   * decision step asks git which it is, so a file restore is not mistaken
   * for a branch switch.
   */
  pathTarget?: string;
  /**
   * The branch a creation move would create, in full. Set only for
   * `switch -c`, `checkout -b` and `checkout --orphan`; a landing leaves
   * it absent. The display label cannot carry it: a refname may contain a
   * quote (`foo'bar` is a valid branch name), so `new branch 'x'` cannot
   * be parsed back into a name.
   */
  creates?: string;
  /**
   * The commit-ish the new branch would start from, when the command named
   * one (`switch -c feat main`). A worktree recipe that drops it creates
   * the branch at the current HEAD instead, which is a different history
   * than the refused move intended.
   */
  createsFrom?: string;
  /**
   * True for an orphan creation (`checkout --orphan x`): the branch starts
   * with no history, which the plain create form cannot express.
   */
  createsOrphan?: boolean;
  /**
   * True for a force-create (`switch -C x`, `checkout -B x`): the branch is
   * created when it is missing and reset to the start point when it already
   * exists. The plain create form fails in the second case, where the
   * refused command succeeds.
   */
  createsForced?: boolean;
  /**
   * The branch the move renames, when the command renames one. A rename
   * moves HEAD only when it renames the branch HEAD is on, so the decision
   * layer compares this with the branch the checkout is on.
   */
  renames?: string;
  /**
   * True when the command renames the current branch (`git branch -m <new>`
   * with one name): the checkout follows it wherever it is.
   */
  renamesCurrent?: boolean;
  /**
   * The ref a delete form names (`git update-ref -d <ref>`). A delete of
   * HEAD, or of the branch the checkout is on, destroys the branch
   * identity the guard protects: git removes the branch HEAD points at,
   * and with `--no-deref` it removes HEAD itself, which leaves the
   * checkout in no repository at all.
   */
  deletes?: string;
  /**
   * Every ref a multi-operand delete names (`git branch -D a b c`). The
   * single-ref `deletes` field names the one the decision step judges,
   * chosen as the first operand the guard cannot read so the command fails
   * closed; `deletesAll` keeps the full list so a refusal can name all of
   * them. Absent for a single-operand delete, where it equals `deletes`.
   */
  deletesAll?: string[];
  /**
   * True for landings the scanner cannot resolve: the previous-branch dash
   * (`switch -`, `checkout -` — shell state, unknowable statically). The
   * move itself is still checked against the current effective branch, but
   * a later move in the same command fails closed: it cannot be proven to
   * start off trunk. (Opaque `$VAR`/glob/`$(...)` targets are already
   * fail-closed in the decision step via the effective-branch poisoning
   * below, so they need no separate flag.)
   */
  unknownLanding?: boolean;
}

/** Prefixes that still execute the rest of the line. */
const WRAPPERS = new Set([
  "sudo",
  "env",
  "time",
  "exec",
  "command",
  "builtin",
  "nohup",
  "nice",
  "setsid",
  "doas",
  "stdbuf",
  "ionice",
]);

/**
 * Wrappers whose own positional argument precedes the command
 * (`flock <lockfile> cmd`, `taskset <mask> cmd`); the rest of the scan
 * continues at the command slot.
 */
const SLOT_WRAPPERS = new Set(["flock", "taskset"]);

/**
 * Wrappers that run the wrapped command as a child process. A `cd` reached
 * through one of these is an external command lookup (`cd` is a shell
 * builtin, so there is no `cd` binary) and cannot move the parent shell's
 * cwd; `command`, `builtin` and `time` run in the current shell and are
 * excluded. Slot wrappers (`flock`, `taskset`) spawn a child too.
 */
const CHILD_WRAPPERS = new Set([
  "sudo",
  "env",
  "exec",
  "nohup",
  "nice",
  "setsid",
  "doas",
  "stdbuf",
  "ionice",
  "flock",
  "taskset",
]);

/** Flags whose value is the wrapper's positional slot, per slot wrapper.
 *
 * `taskset -c 0` writes the cpu mask into the positional, so the token after
 * it is the wrapped command. `flock -w 0` writes a timeout into a value
 * slot, and the lockfile positional is still unfilled — treating it as filled
 * would stop the walk one token early and lose the wrapped command. */
const SLOT_FILLING_FLAGS: Record<string, ReadonlySet<string> | undefined> = {
  taskset: new Set(["-c", "--cpus"]),
};

/** Per-wrapper flags that consume a following value token. Kept per-wrapper
 * (not shared): `sudo -n` is boolean while `nice -n` takes a value, so a
 * shared set mis-skips. */
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "--user", "-g", "--group", "-D", "--chdir", "-r", "--role", "-t", "--type", "-p", "--prompt", "-C", "--close-from", "-h", "--host"]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "--argv0", "-S", "--split-string"]),
  nice: new Set(["-n", "--adjustment"]),
  exec: new Set(["-a"]),
  doas: new Set(["-u", "-a", "-C"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "--class-data", "-p", "--pid"]),
  flock: new Set(["-w", "--timeout", "-E", "--conflict-exit-code"]),
  taskset: new Set(["-p", "-c", "--cpus"]),
  // A shell's own value-taking flags. Without an entry the payload walk
  // stops at the first non-dash token, so `bash -O extglob -c 'git switch
  // feat'` never reaches the `-c` whose payload is the command. `-O` takes an
  // *optional* argument, so it is deliberately absent: consuming the next
  // token would eat the `-c` itself when the shell was given bare.
  bash: new Set(["-o", "--option", "--rcfile", "--init-file", "--tty-start", "--exec-opt", "-O"]),
  sh: new Set(["-o", "--option", "--rcfile", "--init-file"]),
  dash: new Set(["-o"]),
  zsh: new Set(["-o", "--option"]),
  ksh: new Set(["-o"]),
};

/** Flags whose value is a command line to run (recurse into it as a command). */
const PAYLOAD_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-S", "--split-string"]),
  flock: new Set(["-c"]),
  bash: new Set(["-c"]),
  sh: new Set(["-c"]),
  dash: new Set(["-c"]),
  zsh: new Set(["-c"]),
  // Shells that take a `-c` payload but were left out, which made each one a
  // hole: `ksh -c 'git switch feat'` was allowed with no move reported while
  // bash/sh/dash/zsh were all refused.
  ksh: new Set(["-c"]),
  csh: new Set(["-c"]),
  tcsh: new Set(["-c"]),
  ash: new Set(["-c"]),
  // `eval` takes the rest of the tokens as a command (no flag needed).
  eval: new Set([""]),
};

/** git global options that consume a separate value token. */
const GIT_GLOBALS_WITH_VALUE = new Set([
  "-c",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

/** The token is shell-indirected: expansion we cannot prove away (`~`
 * counts because the shell expands a leading `~` before git sees it).
 * Glob metacharacters (`*`, `?`, `[`) count too: the shell expands them
 * before git sees the command, so `switch ma*` may land on trunk even
 * though the literal token names no protected branch. `]` alone is legal
 * in a branch name and is not treated as a glob. Mirrors the trunk guard's
 * `isUnresolvableTarget`, which flags the same class. */
/** Marker for a delete whose operands cannot be resolved to one ref. It is
 * opaque to `isOpaque`, so the decision step fails closed: the command may
 * delete a protected or pinned branch, and the guard cannot prove it does
 * not. */
export const OPAQUE_REF = "$delete-targets";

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

/**
 * The landing fields for a plain branch landing. `landsOnProtected` is the
 * protected-name specialization the trunk rule reads; `landsOn` carries the
 * name itself, which a pinned worktree compares against its own branch.
 */
function landingOn(short: string, label: string): Omit<BranchMove, "repo"> {
  if (PROTECTED_BRANCHES.has(short)) {
    return { target: `'${label}'`, landsOnProtected: short, landsOn: short };
  }
  return { target: label, landsOnProtected: null, landsOn: short };
}

/**
 * True when the move creates a branch and leaves the current one. A rename
 * also gives a branch a new name, but the checkout follows it: `git branch
 * -m main release` leaves this checkout on `release`, so it is judged by
 * where it lands, like a switch.
 *
 * A creation always leaves the current branch — even when the new name is
 * trunk-ish (`switch -c release` succeeds when the name is new and moves
 * HEAD off trunk) — so the decision step blocks it on a protected branch
 * instead of treating it as a landing. It reads the `creates` field rather
 * than the display label: the label embeds the name between quotes, and a
 * refname may itself contain a quote, so the label cannot be parsed back.
 */
function isCreation(move: BranchMove): boolean {
  if (move.renames !== undefined || move.renamesCurrent === true) return false;
  return move.creates !== undefined;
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
  if (move.creates !== undefined) {
    // A start point the scanner could not resolve (`"$BASE"`) cannot be
    // printed as a literal: quoting it would name a ref that does not
    // exist. The recipe shows where the start point goes instead.
    // A creation with no start point in the command starts where the
    // checkout stands, so the caller names the branch it is on when the
    // recipe is run from another checkout.
    const from = move.createsFrom ?? startPoint;
    const opaque = from !== undefined && isOpaque(from);
    return createWorktreeCommand(move.creates, {
      from: opaque ? undefined : from,
      fromPlaceholder: opaque,
      orphan: move.createsOrphan === true,
      forced: move.createsForced === true,
    });
  }
  if (move.landsOn !== undefined && move.landsOn !== null) {
    return checkoutWorktreeCommand(move.landsOn);
  }
  return genericWorktreeRecipe();
}

/** Split a flag into (name, attached value or ""). Handles `-bmain`, `--orphan=x`. */
function flagParts(a: string): { name: string; attached: string; hasAttached: boolean } {
  const eq = a.indexOf("=");
  if (eq !== -1) {
    return { name: a.slice(0, eq), attached: a.slice(eq + 1), hasAttached: a.length > eq + 1 };
  }
  // Attached short form: `-bmain` → name `-b`, attached `main` (only for
  // two-char shorts; longer bare words are treated as their own flag).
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
      // A value-taking short (`env -uNAME`) swallows the rest of the cluster.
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

/** The options `git checkout` accepts, in the same form. */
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

/** Options whose value is the next token rather than an attached one. */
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
function switchMove(rest: string[]): Omit<BranchMove, "repo"> | null {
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
    // A pending `-c`/`--create` value is the branch name even when
    // dash-leading (`switch -c -feature` creates `-feature`).
    if (newBranchPending) {
      newBranch = a;
      newBranchPending = false;
      continue;
    }
    if (pendingOptionValue) {
      // The value of `--conflict <style>` is a style, not a target.
      pendingOptionValue = false;
      continue;
    }
    if (!endOfOptions && a.startsWith("-") && a !== "-") {
      const { name, attached, hasAttached } = flagParts(a);
      if (name === "-d" || name === "--detach") {
        detached = true; // detach at HEAD or at an attached commit; either way: move
      } else if (name === "-c" || name === "--create") {
        // The value is the next token. A dash-leading name is a branch git
        // refuses to create ("fatal: '-feature' is not a valid branch
        // name"), so the command does nothing; the guard still reads the
        // name so the refusal names the branch the caller asked for.
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      } else if (name === "-C" || name === "--force-create") {
        // `switch -C` creates the branch, or resets it to the start point
        // when it already exists.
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
        // `--conflict <style>`: the style is the next token.
        if (!hasAttached) pendingOptionValue = true;
      } else if (!SWITCH_OPTIONS.has(name)) {
        // An option git does not take may take a value in a future git,
        // and a parser that treats it as valueless reads the wrong token
        // as the branch. Fail closed rather than judge the wrong move.
        return { target: "opaque target (indirection)", landsOnProtected: null };
      }
      // -f/-q/-v/-m/--force/--guess/--track: no positional effect on the target
      continue;
    }
    if (newBranch !== null) {
      // The first positional after the branch name is where the new branch
      // starts (`switch -c feat main`), not a landing target.
      if (startPoint === null) startPoint = a;
      continue;
    }
    if (a === "-") {
      return { target: "previous branch (-)", landsOnProtected: null, unknownLanding: true };
    }
    if (ref === null) ref = a;
    // A second bare positional is a start point (`switch feat main`);
    // only the first names the target.
  }
  if (newBranch !== null) {
    // `git switch -c <protected>` succeeds when the branch does not exist
    // yet and moves HEAD off trunk — it is a move, not a no-op. A failed
    // creation (branch already exists) never reaches the lookup anyway.
    if (isOpaque(newBranch)) return { target: "opaque target (indirection)", landsOnProtected: null };
    const short = shortBranchName(newBranch);
    return {
      target: `${newBranchLabel} '${newBranch}'`,
      landsOnProtected: PROTECTED_BRANCHES.has(short) ? short : null,
      creates: newBranch,
      createsFrom: startPoint ?? undefined,
      createsOrphan: createsOrphan || undefined,
      createsForced: createsForced || undefined,
    };
  }
  if (detached) return { target: "detached HEAD", landsOnProtected: null };
  if (ref === null) return null; // bare `git switch` prints usage; no move
  if (ref === "HEAD") return null;
  if (isOpaque(ref)) return { target: "opaque target (indirection)", landsOnProtected: null };
  const short = shortBranchName(ref);
  // Landing on trunk is still reported (with no off-trunk target) so the
  // decision step tracks the effective branch through ordered moves.
  return landingOn(short, ref);
}

/**
 * Analyze `git checkout <rest>`; returns a move, or null when HEAD does not
 * move (usage, patch mode, path-restore forms, or landing on a protected
 * branch).
 */
function checkoutMove(rest: string[]): Omit<BranchMove, "repo"> | null {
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
    // A pending `-b`/`-B`/`--orphan` value is the branch name even when
    // dash-leading (`checkout -b -feature` creates `-feature`).
    if (newBranchPending) {
      newBranch = a;
      newBranchPending = false;
      continue; // any following positionals are start points, not refs
    }
    if (pendingOptionValue) {
      // The value of `--conflict <style>` or `--pathspec-from-file
      // <file>` is not a target.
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
          // `checkout -B` resets the branch to the start point when it
          // already exists.
          createsForced = true;
        }
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      } else if (name === "-p" || name === "--patch") {
        patchMode = true;
      } else if (name === "--detach" || name === "-d") {
        detached = true; // detach at HEAD or at a named commit; either way: move
      } else if (CHECKOUT_VALUE_OPTIONS.has(name)) {
        // `--conflict <style>` and `--pathspec-from-file <file>` take
        // the next token.
        if (!hasAttached) pendingOptionValue = true;
      } else if (!CHECKOUT_OPTIONS.has(name)) {
        // An option git does not take may take a value in a future git,
        // and a parser that treats it as valueless reads the wrong token
        // as the branch. Fail closed rather than judge the wrong move.
        return { target: "opaque target (indirection)", landsOnProtected: null };
      }
      // -f/-q/-m/-M/--force/--no-track: no effect on the target
      continue;
    }
    refs.push(a);
  }
  if (patchMode) return null;
  if (newBranch !== null) {
    // Same as switch -c: creating a protected name succeeds when it does
    // not exist yet and moves HEAD off trunk.
    if (isOpaque(newBranch)) return { target: "opaque target (indirection)", landsOnProtected: null };
    const short = shortBranchName(newBranch);
    return {
      target: `${newBranchLabel} '${newBranch}'`,
      landsOnProtected: PROTECTED_BRANCHES.has(short) ? short : null,
      creates: newBranch,
      // `checkout --orphan <new> [<start-point>]` starts the unborn branch
      // at that point, so the start point carries over; `checkout -b`/`-B`
      // take one the same way.
      createsFrom: refs[0] ?? undefined,
      createsOrphan: createsOrphan || undefined,
      createsForced: createsForced || undefined,
    };
  }
  if (detached) return { target: "detached HEAD", landsOnProtected: null };
  if (refs.length === 0) return null; // usage / flags-only
  // `checkout <ref> -- <paths>`: file restore; but `checkout <ref> --` (no
  // paths after `--`) is still a branch switch, per git 2.43.
  if (sawDashDash && pathspecsAfterDashDash === 0) {
    // No pathspecs after `--`: the refs before it are the branch.
    // Fall through to the branch-landing logic below.
  } else if (sawDashDash) {
    return null; // pathspecs after `--`: file restore
  }
  if (refs.length >= 2) return null; // legacy `<ref> <paths...>` file restore
  const ref = refs[0];
  if (ref === "HEAD") return null;
  if (ref === ".") return null; // file restore: `.` cannot name a branch
  if (ref === "-") return { target: "previous branch (-)", landsOnProtected: null, unknownLanding: true };
  if (isOpaque(ref)) return { target: "opaque target (indirection)", landsOnProtected: null };
  // A full ref path names a commit-ish, not a branch: git's checkout looks
  // the argument up as a branch name (refs/heads/<name>) and, failing that,
  // takes it as the ref it is — `git checkout refs/heads/main` detaches
  // HEAD at that commit (checked against real git: "Note: switching to
  // 'refs/heads/main'" and then "You are in 'detached HEAD' state").
  // Reading the path as the branch it ends in would call the landing
  // "main" and let a protected checkout leave the branch by detaching.
  if (ref.startsWith("refs/")) return { target: "detached HEAD", landsOnProtected: null, pathTarget: ref };
  const short = shortBranchName(ref);
  // Landing on trunk is still reported so ordered moves track the
  // effective branch (`checkout main && checkout feat`).
  return { ...landingOn(short, ref), pathTarget: ref };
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
function symbolicRefMove(rest: string[]): Omit<BranchMove, "repo"> | null {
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
        // `-m <reason>` takes a value; the attached form (`-mreason`) too.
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
      return { target: "opaque target (indirection)", landsOnProtected: null };
    }
    positional.push(a);
  }
  // One positional is the read form (`symbolic-ref HEAD`); two are a write.
  if (positional.length < 2) return null;
  const [name, newValue] = positional;
  if (name !== "HEAD") return null; // another ref: the checkout does not move
  if (isOpaque(newValue)) {
    return { target: "opaque target (indirection)", landsOnProtected: null };
  }
  return landingOn(shortBranchName(newValue), newValue);
}

/**
 * Analyze `git branch <rest>` for a rename. `git branch -m <old> <new>`
 * moves HEAD when it renames the branch HEAD is on: the checkout follows
 * the renamed branch, so this checkout changes branch without a switch.
 * `git branch -m <new>` renames the current branch. A copy (`-c`), a
 * delete (`-d`) and a listing move no branch.
 */
function branchMove(rest: string[]): Omit<BranchMove, "repo"> | null {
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
        // A forced rename replaces the destination branch when it exists,
        // so the recipe has to be the one that can replace it too.
        rename = true;
        forced = true;
        continue;
      }
      if (
        name === "-c" || name === "--copy" || name === "-C"
      ) {
        // A copy moves no branch.
        return null;
      }
      if (name === "-d" || name === "--delete" || name === "-D") {
        // A delete can succeed when HEAD is detached or on another branch.
        // The decision step checks whether the deleted ref is the current
        // branch or the pinned branch.
        deleteMode = true;
        forced = name === "-D";
        continue;
      }
      if (
        name === "--set-upstream-to" || name === "-u" || name === "--contains" ||
        name === "--no-contains" || name === "--points-at" || name === "--format" ||
        name === "--sort" || name === "--merged" || name === "--no-merged"
      ) {
        if (!hasAttached) i++; // the value is not a refname
        continue;
      }
      unknownOption = true;
      continue; // a boolean flag: no positional effect
    }
    positionals.push(t);
  }
  // A delete can succeed when HEAD is detached or on another branch.
  // The decision step checks whether the deleted ref is the current branch
  // or the pinned branch.
  if (deleteMode) {
    // Fail closed on an unrecognized option that may have shifted operands.
    // The result keeps its delete nature so the decision step cannot read
    // it as a landing move and let it through on an unpinned checkout.
    if (unknownOption) {
      return { target: "an indirect ref name", landsOnProtected: null, deletes: OPAQUE_REF };
    }
    // `git branch -D` accepts multiple operands, but the guard judges
    // one deletion per move. Two or more operands cannot be reduced to
    // that one, so the ref the decision step judges is opaque: the command
    // may delete a protected or pinned branch the guard never looks at.
    // Every operand is preserved in `deletesAll` so a refusal can name
    // them.
    if (positionals.length > 1) {
      return {
        target: `deleted branch(es) \`${positionals.join("', '")}\'`,
        landsOnProtected: null,
        deletes: OPAQUE_REF,
        deletesAll: positionals,
      };
    }
    const deleted = positionals[0];
    if (deleted === undefined) return null; // no branch named
    if (isOpaque(deleted)) {
      return { target: "an indirect ref name", landsOnProtected: null, deletes: deleted };
    }
    return {
      target: `deleted branch \`${deleted}\'`,
      landsOnProtected: null,
      deletes: deleted,
    };
  }
  if (!rename || positionals.length === 0) return null;
  if (unknownOption) {
    // The option may have swallowed the name of the branch being renamed,
    // so the rename cannot be judged by the names it read.
    return { target: "opaque target (indirection)", landsOnProtected: null };
  }
  // `git branch -m <old> <new>` renames the first name; `git branch -m
  // <new>` renames the current branch.
  const newName = positionals[positionals.length - 1];
  const oldName = positionals.length >= 2 ? positionals[positionals.length - 2] : null;
  if (isOpaque(newName) || (oldName !== null && isOpaque(oldName))) {
    return { target: "opaque target (indirection)", landsOnProtected: null };
  }
  return {
    target: `renamed branch '${newName}'`,
    // Git creates the branch under refs/heads/ whatever the new name looks
    // like: `git branch -m main refs/heads/release` creates the branch
    // refs/heads/refs/heads/release, whose short name is "refs/heads/release"
    // (probed against git 2.43). The landing is therefore the new name as
    // written, not the name with a refs/heads/ prefix stripped off it —
    // stripping it would call the landing "release" and let a protected
    // checkout leave for a branch that is not protected.
    landsOnProtected: PROTECTED_BRANCHES.has(newName) ? newName : null,
    // The renamed branch carries the old branch's history, so the recipe
    // creates the new branch at the old one.
    creates: newName,
    createsFrom: oldName ?? undefined,
    createsForced: forced || undefined,
    renames: oldName ?? undefined,
    renamesCurrent: oldName === null ? true : undefined,
  };
}

/**
 * Analyze `git update-ref <rest>`; returns a move when it rewrites HEAD.
 *
 * The options come before the ref and they do not all take a value:
 * `--create-reflog` is a flag, so a parser that skips two tokens for it
 * loses the ref and misses the rewrite. `-d`/`--delete` takes the ref it
 * deletes, and that ref decides what the delete costs: deleting HEAD
 * takes the branch identity away. An option the parser does not know
 * fails closed.
 *
 * What the write does to HEAD depends on `--no-deref`, and both forms were
 * checked against real git:
 *
 * - Without it, git dereferences HEAD and updates the branch HEAD points
 *   at. `git update-ref HEAD refs/heads/feat` moves `main` to `feat`'s
 *   commit while HEAD stays symbolic on `main`: the branch identity is
 *   unchanged, so it is a tip rewrite, not a move. (A tip rewrite that
 *   keeps the branch is out of scope here, like `reset` and `rebase`.)
 * - With it, git writes the value into HEAD itself. HEAD stops being a
 *   symref and the checkout is detached — the branch identity is lost, and
 *   a pinned worktree loses its pin that way. The new value is resolved to
 *   an object id before the write, so this holds whether the value names a
 *   branch (`refs/heads/feat`) or a commit.
 * - A delete is not a rewrite at all. `git update-ref -d HEAD` removes
 *   the branch HEAD points at, leaving the checkout on a branch that no
 *   longer exists, and `git update-ref --no-deref -d HEAD` removes HEAD
 *   itself, which leaves the checkout in no repository at all.
 */
function updateRefMove(rest: string[]): Omit<BranchMove, "repo"> | null {
  const positional: string[] = [];
  let noDeref = false;
  let deleteMode = false;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t.startsWith("-") && t !== "-") {
      const { name, attached, hasAttached } = flagParts(t);
      if (name === "-d" || name === "--delete") {
        if (hasAttached) {
          // `--delete=HEAD` is not a form git accepts ("unknown option"),
          // so the command does nothing. The guard cannot rely on that
          // across git versions, so it fails closed.
          return { target: "opaque target (indirection)", landsOnProtected: null };
        }
        // The flag takes no value: the ref being deleted is the first
        // positional operand, and options may come between the flag and
        // the operand (`git update-ref -d --no-deref HEAD`). Reading the
        // token after the flag as the ref would name `--no-deref` and miss
        // the delete of HEAD, which removes HEAD itself.
        deleteMode = true;
        continue;
      }
      if (name === "-m" || name === "--message") {
        // The value is the reflog reason.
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
        return { target: "opaque target (indirection)", landsOnProtected: null };
      }
      return { target: "opaque target (indirection)", landsOnProtected: null };
    }
    positional.push(t);
  }
  if (deleteMode) {
    // A delete is not a rewrite, and the operand decides what it costs.
    // `git update-ref -d HEAD` removes the branch HEAD points at, and
    // `git update-ref --no-deref -d HEAD` removes HEAD itself, which
    // leaves the checkout in no repository at all. Both take the branch
    // identity away, so the decision step compares the operand with the
    // branch this checkout is on.
    const deleted = positional[0];
    if (deleted === undefined) {
      // No ref to delete: git fails with "missing <ref>" and nothing
      // changes.
      return null;
    }
    if (isOpaque(deleted)) {
      return { target: "an indirect ref name", landsOnProtected: null, deletes: deleted };
    }
    const label = deleted === "HEAD" ? "HEAD" : `'${deleted}'`;
    return { target: label, landsOnProtected: null, deletes: deleted };
  }
  if (positional.length < 2) return null;
  // `update-ref <ref> <newvalue> [<oldvalue>]`: only the first operand is
  // the ref being written.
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
      return { target: "an indirect ref name", landsOnProtected: null, deletes: ref };
    }
    const label = ref === "HEAD" ? "HEAD" : `\'${ref}\'`;
    return { target: label, landsOnProtected: null, deletes: ref };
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
    return { target: "opaque target (indirection)", landsOnProtected: null };
  }
  return { target: "detached HEAD", landsOnProtected: null };
}

/** Skip a wrapper invocation; return the index of its command slot. Recurses
 * into command-payload flags, appending any moves found. `segmentCwd` is
 * threaded so payload scans resolve `cd` against the right base. `env`
 * assignments seen in the wrapper prefix are carried: `GIT_DIR=` applies to
 * the nested git call (`sudo env GIT_DIR=/x git switch feat` targets /x),
 * and other assignments are dropped (they cannot redirect git). `env -C
 * <dir>` is carried through to the git parsing as `workDir`. `envGitDir` is
 * the segment's `GIT_DIR=` prefix and `carry` accumulates context across
 * nested wrappers so it also reaches a wrapped `rtk` payload, which runs in
 * the same environment. */
function skipWrapper(
  toks: string[],
  i: number,
  head: string,
  movesOut: BranchMove[],
  segmentCwd: CwdState,
  envGitDir: string | undefined,
  carry: CarryCtx,
): number {
  const valueFlags = WRAPPER_VALUE_FLAGS[head] ?? new Set<string>();
  let j = i + 1;
  // Inherit what outer wrappers already carried (`env -C /a sudo env -C /b`):
  // -C dirs accumulate onto the chain and an inner env GIT_DIR= overrides.
  let wrappedGitDir = carry.envGitDir;
  let gitDirUnset = carry.gitDirUnset === true;
  let workDir = carry.workDir;
  // True once a value-taking flag has consumed the positional that a slot
  // wrapper would otherwise eat. `taskset -c 0` fills the mask slot with `0`,
  // so the token after it is the wrapped command, not another positional.
  let slotFilled = false;
  const captureEnv = head === "env";
  if (head === "exec") {
    // `exec` has its own option grammar (`-c`/`-l` clusters, `-a name`,
    // `--`); unknown options make bash reject the call before the command
    // slot, so there is nothing to scan inside the segment.
    const cmd = execCommandIndex(toks, i);
    if (cmd < 0 || cmd >= toks.length) return toks.length;
    // `exec`'s command word is argv0 of the replacement process, not shell
    // syntax: a `NAME=value` there is a literal program name bash cannot
    // find (`exec GIT_DIR=/x git` fails), so nothing after it is a command.
    // Only `env` interprets NAME=value operands; every other wrapper —
    // exec included — passes them through as the command to run.
    if (isEnvAssignment(toks[cmd] ?? "")) return toks.length;
    const carried = gitDirUnset ? undefined : wrappedGitDir ?? envGitDir;
    if (baseName(toks[cmd] ?? "") === "git") {
      parseGitCallWithWorkDir(toks, cmd, movesOut, carried, workDir, segmentCwd);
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
      // The GIT_DIR the wrapped command sees: an explicit unset shadows
      // the carried assignment and the segment prefix alike.
      const gitDir = (): string | undefined =>
        gitDirUnset ? undefined : wrappedGitDir ?? envGitDir;
      // `env` short options cluster (`-iu GIT_DIR`, `-iC/dir`): walk the
      // letters so `-i` and a value-taking `-u`/`-C`/`-S` inside one token
      // are all honoured instead of the token ending the scan early.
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
              // env -S: all remaining operands are appended to the split
              // command, so scan the payload plus every word after it.
              const tail = attachedVal === "" ? toks.slice(j + 2) : toks.slice(j + 1);
              const payload = tail.length > 0 ? `${value} ${tail.join(" ")}` : value;
              movesOut.push(
                ...evalPayloadMoves(payload, cwdWithWorkDir(segmentCwd, workDir), gitDir()),
              );
              return toks.length;
            }
            if (attachedVal === "") j++; // the value is the next token
            k = chars.length; // a value-taking option ends the cluster
            continue;
          }
          ok = false; // unknown short — let the normal flag path see it
          break;
        }
        if (ok) {
          j++; // past the cluster token itself
          continue;
        }
      }
      const { name, attached, hasAttached } = flagParts(a);
      j++; // past the flag token itself
      const slot = payloadSlot(head, a, valueFlags);
      if (slot !== undefined && slot !== null) {
        // env -S: all remaining operands are appended to the split command.
        const tail = hasAttached ? toks.slice(j) : toks.slice(j + 1);
        const payload = head === "env" && tail.length > 0 ? `${slot} ${tail.join(" ")}` : slot;
        movesOut.push(...findBranchMovesIn(payload, cwdWithWorkDir(segmentCwd, workDir), gitDir()));
        return toks.length;
      } else if (slot === null) {
        // env -S: all remaining operands are appended to the split command.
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
        if (!hasAttached) j++; // consume the variable name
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
          workDir = dir; // opaque: fail closed later
        }
      } else if (valueFlags.has(name) && !hasAttached) {
        // The value is the next token; an attached value (`env -uNAME`) is
        // inside this token already and must not eat the command after it.
        j++;
        // Only a flag whose value *is* the wrapper's positional fills the
        // slot. `taskset -c 0` puts the mask in the positional, so the next
        // token is the command. `flock -w 0` puts a timeout there and the
        // lockfile positional is still unfilled, so marking the slot filled
        // would stop the walk before it and lose the wrapped command.
        if (SLOT_FILLING_FLAGS[head]?.has(name) === true) slotFilled = true;
      }
      continue;
    }
    if (SLOT_WRAPPERS.has(head)) {
      // A slot wrapper takes one positional — a lockfile, a cpu mask, a pid —
      // before its command. A value-taking flag already consumed that
      // positional (`taskset -c 0 git switch feat`), so the slot is filled
      // and the next token is the command. Eating another one would consume
      // `git` itself and leave the switch unscanned.
      if (!slotFilled) {
        j++; // one positional slot follows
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
    // A bare `NAME=value` inside an `env` prefix applies to the wrapped
    // command; anything else is the command slot.
    if (captureEnv && isEnvAssignment(a)) {
      if (a.startsWith("GIT_DIR=")) {
        wrappedGitDir = a.slice("GIT_DIR=".length);
        gitDirUnset = false; // an inner assignment re-sets what -u removed
      }
      j++;
      continue;
    }
    break;
  }
  // The wrapped command is `git`: parse it with the carried GIT_DIR (an
  // inner env assignment wins over the segment prefix) and the accumulated
  // `env -C` chain.
  const carried = gitDirUnset ? undefined : wrappedGitDir ?? envGitDir;
  if (baseName(toks[j] ?? "") === "git") {
    parseGitCallWithWorkDir(toks, j, movesOut, carried, workDir, segmentCwd);
    return toks.length;
  }
  // Not git: hand the accumulated context to the wrapped command — an rtk
  // payload or a nested wrapper runs in the same environment.
  carry.envGitDir = wrappedGitDir;
  carry.gitDirUnset = gitDirUnset;
  carry.workDir = workDir;
  return j;
}

function baseName(t: string): string {
  const slash = t.lastIndexOf("/");
  return slash === -1 ? t : t.slice(slash + 1);
}

function isEnvAssignment(t: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
}

/** Parse the git invocation starting at toks[i]; append its branch move, if any.
 * `envGitDir` is a `GIT_DIR=` prefix seen earlier in the segment; an explicit
 * `-C`/`--git-dir` wins over it. `envWorkDir` is an `env -C` chain carried
 * through wrappers. `segmentCwd` is the shell cwd the move runs under (after
 * `cd`/`pushd` tracking). The alias table comes from the call's own
 * `-c alias.name=...` globals (shared helper: same expansion as the trunk
 * guard, so `git -c alias.co='checkout feat' co` is seen as a move). */
function parseGitCallWithWorkDir(
  toks: string[],
  i: number,
  out: BranchMove[],
  envGitDir: string | undefined,
  envWorkDir: string | undefined,
  segmentCwd: CwdState,
): void {
  let j = i + 1;
  // A `-C` chain resolves each dir against the previous one (git
  // semantics): relative values append, absolute values reset. Only the
  // accumulated value is recorded. `--git-dir` is the metadata dir, not a
  // workdir: it is kept as a lookup global instead.
  let workDir = envWorkDir; // carried from `env -C`
  let gitDirGlobal: string | undefined;
  const globals: string[] = [];
  while (j < toks.length) {
    const t = toks[j];
    if (!t.startsWith("-") || t === "-") break;
    if (t === "-C") {
      const val = toks[j + 1];
      if (val !== undefined && !isOpaque(val)) {
        // Absolute `-C` resets (git chdirs there); relative appends.
        workDir = workDir === undefined || isAbsolute(val) ? val : `${workDir}/${val}`;
      } else if (val !== undefined) {
        workDir = val; // opaque: decideBranchGuard fails closed on it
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
      return; // no `=` value: git prints the path and exits; no subcommand runs
    }
    if (GIT_GLOBALS_WITH_VALUE.has(t)) {
      globals.push(t, ...(j + 1 < toks.length ? [toks[j + 1]] : []));
      j += 2;
      continue;
    }
    globals.push(t);
    j++; // boolean global flag
  }
  const sub = j < toks.length ? toks[j] : undefined;
  // An in-command alias may name the subcommand (`co` -> `checkout`);
  // builtins are never alias-replaced (git runs the builtin instead). An
  // alias body may itself start with globals (`-C /trunk checkout feat`),
  // which git applies — so re-parse the expansion as globals + subcommand
  // instead of reading only the first token.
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
      // Plain subcommand body (`co` -> `checkout feat`): already resolved.
      subcommand = expanded.subcommand;
      rest = expanded.rest;
    } else {
      // Body starts with globals (`-C /trunk checkout feat`): re-parse
      // the whole expansion as globals + subcommand + rest.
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
  // Low-level HEAD rewrites that bypass switch/checkout.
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
  // A branch rename moves the checkout when it renames the branch HEAD is
  // on: the branch identity changes without a switch.
  if (subcommand === "branch") {
    const move = branchMove(rest);
    if (move === null) return;
    out.push(attachRepo(move, workDir, gitDirGlobal, envGitDir, segmentCwd, extraGlobals));
    return;
  }
}

/**
 * Split expanded alias tokens into leading globals + subcommand + rest.
 * Handles `-C <dir>`, `--git-dir[=]<dir>` and boolean globals; anything
 * else ends the global run. Returns empty globals when the first token is
 * already the subcommand.
 */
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
    // A non-value global (`-q`, `--quiet`): carry it, keep scanning.
    // Anything unrecognized ends the run — the token is the subcommand.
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
function attachRepo(
  move: Omit<BranchMove, "repo">,
  workDir: string | undefined,
  gitDirGlobal: string | undefined,
  envGitDir: string | undefined,
  segmentCwd: CwdState,
  extraGlobals: string[] = [],
): BranchMove {
  // Fold alias-body globals into the same slots the call-level globals use.
  // Call-level `-C` applies first, then the alias body (git applies outer
  // globals before running the alias body in place).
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
  let repo: BranchMove["repo"] | undefined;
  if (workDir !== undefined && !isOpaque(workDir)) {
    // `-C` resolved cwd, with any `--git-dir`/GIT_DIR carried alongside:
    // git applies both (the dir selects the worktree, the global re-points
    // the metadata dir).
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
      ...move,
      repo: repo ?? { cwd: segmentCwd.path },
      unresolvedCwd: unresolved ?? "unresolvable repository target",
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
      ...move,
      repo: repo ?? { cwd: segmentCwd.path },
      unresolvedCwd: "unresolvable repository target",
    };
  } else if (segCwd !== undefined) {
    repo = { cwd: segCwd };
  }
  if (gitDirOpaque) {
    // The same, when a `-C` directory was resolved alongside an opaque
    // `--git-dir`/`GIT_DIR`: the target repository is still unknown.
    return {
      ...move,
      repo: repo ?? { cwd: segmentCwd.path },
      unresolvedCwd: "unresolvable repository target",
    };
  }
  if (repo === undefined) {
    // No resolvable repo anywhere (unresolved cd, or opaque everything):
    // carry the last-known path with a marker so the decision step fails
    // closed on protected branches rather than skipping the move.
    return { ...move, repo: { cwd: segmentCwd.path }, unresolvedCwd: unresolved ?? "unresolvable repo location" };
  }
  if (unresolved !== undefined) return { ...move, repo, unresolvedCwd: unresolved };
  return { ...move, repo };
}

/** Shell reserved words that can open a segment before the real command
 * (`if git switch feat; then`, `! git switch feat`). The tokenizer only
 * meets them in command position, where they are not commands themselves. */
const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi",
  "while", "until", "do", "done",
  "for", "case", "esac", "!",
]);

/**
 * The moves an `eval` payload performs.
 *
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
/** Repo context carried through wrapper chains (`env -C`, `env GIT_DIR=`,
 * `sudo env …`) into the command they wrap — including an rtk payload,
 * which runs in the same environment and working directory. */
interface CarryCtx {
  /** GIT_DIR= carried by an env wrapper; an inner assignment overrides. */
  envGitDir?: string;
  /** `env -u GIT_DIR`/`env -i` removed the variable for the wrapped
   * command, shadowing both the carried value and the segment prefix. */
  gitDirUnset?: boolean;
  /** Accumulated `env -C` chain; relative entries resolve against the
   * segment cwd, absolute entries reset (same rule as git `-C`). */
  workDir?: string;
}

/** The GIT_DIR a carried context resolves to: an explicit `env -u`/`-i`
 * unset shadows both the carried assignment and the segment prefix. */
function carriedGitDir(carry: CarryCtx, envGitDir: string | undefined): string | undefined {
  return carry.gitDirUnset === true ? undefined : carry.envGitDir ?? envGitDir;
}

function evalPayloadMoves(payload: string, cwd: CwdState, inheritedGitDir?: string, execfail = false): BranchMove[] {
  if (isOpaque(payload)) {
    return [
      {
        target: "an eval payload with unresolved expansion",
        landsOnProtected: null,
        unknownLanding: true,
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
    // The payload shell inherits rtk's environment: `env -C`/`GIT_DIR=`
    // carried into rtk apply inside it too.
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

/** The shell's `GIT_DIR` as a child process sees it: `value` is the shell
 * variable (set by any assignment), `exported` decides whether `git` inherits
 * it. A bare `GIT_DIR=/x` changes `value` but not `exported`. */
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

/** A conservative exit status for a simple segment: only literals and the
 * builtins this scan rewrites are known; everything else is unknown. */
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

/** Fold one completed AND-OR element into the running list status. */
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

/** Apply `export`/`unset` arguments to the tracked GIT_DIR state. Only the
 * variable matters here; other names are ignored. */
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

/**
 * Every branch move in a command. Pure: no git, no fs, no Pi. That is what
 * makes the guard auditable against plain strings. Threads shell `cd`/`pushd`
 * state per segment (shared `applyCd` helper) so each move carries the cwd
 * it actually runs under; an unresolvable `cd` marks later moves in the
 * segment fail-closed. `sessionCwd` is the cwd at the start of the command.
 */
export function findBranchMoves(command: string, sessionCwd?: string): BranchMove[] {
  return findBranchMovesIn(command, { path: sessionCwd ?? "" });
}

/** Inner scan used for payloads and `$(...)`: same segment walk, fresh entry.
 * `inheritedGitDir` is a GIT_DIR carried into the payload's environment (an
 * `env GIT_DIR=` wrapper around the shell), applying to every segment. */
function findBranchMovesIn(command: string, start: CwdState, inheritedGitDir?: string, execfail = false): BranchMove[] {
  const out: BranchMove[] = [];
  let cur: CwdState = { ...start };
  const stack: CwdState[] = [];
  let execfailOn = execfail;
  const execfailStack: boolean[] = [];
  const flowStack: FlowState[] = [];
  const gitDirStack: GitDirState[] = [];
  let flow = freshFlow();
  // `value` is the shell variable; `exported` is what child processes (git)
  // inherit. A standalone `GIT_DIR=` sets `value` only - `export GIT_DIR`
  // later is what makes it visible to git.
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
    // A segment that is only assignments sets the shell variable for the
    // rest of this shell; whether git sees it depends on `exported`.
    if (toks.length > 0 && toks.every((t) => isEnvAssignment(t))) {
      if (canPersist) {
        for (const t of toks) {
          if (t.startsWith("GIT_DIR=")) shellGitDir.value = t.slice("GIT_DIR=".length);
        }
      }
      continue;
    }
    let i = 0;
    // Only an exported GIT_DIR reaches git; a segment's own `GIT_DIR=` prefix
    // overrides it for that one command.
    let envGitDir: string | undefined = exportedGitDir(shellGitDir);
    const carry: CarryCtx = {};
    let exitsShell = false;
    // rtk executor argv runs as a child process: its cd/env-assign head
    // cannot move the parent shell, so the rest of the segment is scoped.
    let childScope = false;
    // A wrapper that spawns a child (`sudo cd`, `env cd`) cannot move the
    // parent shell's cwd either; sticky for the rest of the segment.
    let childCommand = false;
    // Option changes (`shopt`) only reach the scanned shell when this segment
    // itself runs in it, not in a subshell, pipeline stage or background job.
    while (i < toks.length) {
      const t = toks[i];
      if (isEnvAssignment(t)) {
        if (childScope) break; // argv0 `NAME=value` is a program name, not an assignment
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
        // `execfail` is a bash shopt, not a `set -o` option.
        execfailOn = shoptExecfail(toks, i) ?? execfailOn;
        break;
      }
      if (baseName(t) === "cd" || baseName(t) === "pushd" || baseName(t) === "popd") {
        if (childScope || childCommand) break; // `cd` is a shell builtin; as argv it fails
        cur = applyCd(toks.slice(i), cwdWithWorkDir(cur, carry.workDir));
        break;
      }
      if (baseName(t) === "git") {
        // Route the carried `env -C` chain through the cwd state, exactly as
        // the rtk script path does, so an opaque dir fails closed instead of
        // being judged against the session cwd.
        parseGitCallWithWorkDir(
          toks,
          i,
          out,
          carriedGitDir(carry, envGitDir),
          undefined,
          cwdWithWorkDir(cur, carry.workDir),
        );
        break;
      }
      if (baseName(t) === "rtk") {
        const rtk = expandRtkMove(toks, i, out, cur, envGitDir, carry);
        i = rtk.i;
        if (rtk.childScope) childScope = true;
        continue;
      }
      if (WRAPPERS.has(t) || SLOT_WRAPPERS.has(t)) {
        if (t === "exec" && !childScope && !childCommand) exitsShell = execHasCommand(toks, i);
        if (CHILD_WRAPPERS.has(t)) childCommand = true;
        i = skipWrapper(toks, i, t, out, cur, envGitDir, carry);
        continue;
      }
      const payloadFlags = PAYLOAD_FLAGS[t];
      if (payloadFlags !== undefined) {
        // `eval` takes the rest of the tokens as a command (no flag needed).
        if (t === "eval") {
          const rest = toks.slice(i + 1).join(" ");
          const saved = cur;
          for (const move of evalPayloadMoves(rest, cwdWithWorkDir(cur, carry.workDir), carriedGitDir(carry, envGitDir), execfailOn)) out.push(move);
          cur = saved;
          break;
        }
        const valueFlags = WRAPPER_VALUE_FLAGS[t] ?? new Set<string>();
        for (let k = i + 1; k < toks.length; k++) {
          const a = toks[k];
          const slot = payloadSlot(t, a, valueFlags);
          if (slot !== undefined) {
            const saved = cur;
            // env -S: all remaining operands are appended to the split command.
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
          break; // a positional before any payload flag: not a -c form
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
 * Decide block/allow for the moves found in a command.
 *
 * `branchAt` resolves a repo to its current branch, or null (detached,
 * not a repo, git failure). A null lookup fails open when the move names a
 * resolvable repo — the policy is "no moving off a protected branch" and
 * there is no protected branch to move off. An unresolvable move location
 * (`unresolvedCwd`) fails closed: the branch cannot be proven off-trunk.
 *
 * Moves are evaluated in command order per repo location, tracking the
 * effective branch: a move that lands on a protected branch updates the
 * tracked state, so `switch main && switch feat` blocks on the second
 * move even though the pre-command branch was off trunk. Plain-string
 * targets that resolve to a protected short name count as landings too
 * (`checkout -` / detach / opaque targets never resolve: they stay moves).
 */
/**
 * The pin lookup returns this when the repository a command targets cannot
 * be placed, so the pin it may carry cannot be read. A move into an
 * unidentified repository fails closed: it is not judged by the caller's
 * repository, whose pin may be a different one.
 */
export const UNRESOLVED_TARGET = "\0unresolved-target";

/**
 * The pin lookup returns this when the registry could not be read, so the
 * pin this checkout may carry is unknown. An unknown pin is not an absent
 * pin: a move that cannot be checked fails closed.
 */
export const UNREADABLE_REGISTRY = "\0unreadable-registry";

/** What a refused delete would destroy, phrased as the refusal's object. */
interface DeleteCase {
  opaque: boolean;
  destroysPinElsewhere: boolean;
  destroysPin: boolean;
  destroysProtected: boolean;
  destroysCurrent: boolean;
  destroysHead: boolean;
  deleted: string;
  pinned: string | null;
  branch: string | null;
}

/** Where a recipe has to be run from. The recipe's paths are relative, so a
 * caller in a linked worktree would create `.worktrees` under that checkout
 * instead of the repository's main one; saying so is the difference between a
 * runnable recipe and one that lands in the wrong place. */
const RECIPE_ROOT_NOTE = " (run from the repository's main checkout)";

function deleteTargetLabel(c: DeleteCase): string {
  if (c.opaque) return "an opaque ref that may be protected or pinned";
  if (c.destroysPinElsewhere && !c.destroysPin) {
    return `the branch "${c.deleted}" another worktree is pinned to`;
  }
  if (c.destroysProtected && !c.destroysCurrent && !c.destroysPin) {
    return `the protected branch "${c.deleted}"`;
  }
  if (c.destroysPin && !c.destroysHead) {
    return `the branch "${c.pinned}" this worktree is pinned to`;
  }
  if (c.branch === null) return "this checkout's HEAD";
  return `the branch "${c.branch}"`;
}

function deleteTargetAdvice(c: DeleteCase): string {
  if (c.opaque) return "Use a literal branch name";
  if (c.destroysPinElsewhere && !c.destroysPin) {
    return `Keep the branch "${c.deleted}"`;
  }
  if (c.destroysProtected && !c.destroysCurrent) {
    return `Keep the protected branch "${c.deleted}"`;
  }
  if (c.destroysPin && !c.destroysHead) {
    return `Keep this checkout on "${c.pinned}"`;
  }
  if (c.branch === null) return "Keep this checkout as it is";
  return `Keep this checkout on "${c.branch}"`;
}

export async function decideBranchGuard(
  moves: BranchMove[],
  branchAt: (repo: { cwd: string; gitDir?: string }) => string | null | Promise<string | null>,
  cwd: string,
  // Branch this path is pinned to, or null when nothing records one. Defaults
  // to "no pin", which is exactly the protected-set rule — a caller that omits
  // it gets today's behavior, never a silently weaker guard.
  expectedAt: (
    repo: { cwd: string; gitDir?: string },
  ) => string | null | Promise<string | null> = () => null,
  // True when the argument of a one-positional `git checkout` names a path
  // in the index and names no ref, which makes it a file restore rather
  // than a branch switch. Git resolves the argument to a ref first, so the
  // caller has to ask about the ref first: a branch of that name wins over
  // a tracked path of the same name, and a tag or a commit detaches HEAD.
  // Defaults to false, so a caller that cannot ask git treats the argument
  // as a branch and the move fails closed.
  pathAt: (
    repo: { cwd: string; gitDir?: string },
    path: string,
  ) => boolean | Promise<boolean> = () => false,
  // Whether a branch is pinned by any worktree in the registry. When a
  // delete or rename targets a pinned branch from a detached worktree,
  // the current worktree's pin is null, but the operation would destroy
  // another worktree's pin. Defaults to "no pins anywhere" so callers
  // that omit it get today's behavior (single-worktree check).
  isPinnedBranch: (branch: string) => boolean = () => false,
): Promise<{ blocked: true; reason: string } | { blocked: false }> {
  // Effective branch per repo location, seeded from the pre-command lookup
  // and updated by protected landings as the command executes. Keys sharing
  // a path-prefix relation resolve to the same worktree (a subdirectory and
  // its root are one repo), so state is shared across them: the longest
  // already-seen key that prefixes (or is prefixed by) this repo's cwd —
  // with equal gitDir — wins over a fresh lookup, which would otherwise see
  // only the pre-command branch. The UNKNOWN sentinel marks a landing the
  // scanner cannot resolve (`switch -`, opaque targets that may expand to
  // trunk): later moves in the same command fail closed, since they cannot
  // be proven to start off trunk.
  const UNKNOWN = "\0unknown-landing";
  const effective = new Map<string, string | null>();
  const keyOf = (repo: { cwd: string; gitDir?: string }): string =>
    `${repo.cwd}${repo.gitDir === undefined ? "" : `\0${repo.gitDir}`}`;
  const sharedKey = (repo: { cwd: string; gitDir?: string }): string | undefined => {
    let best: string | undefined;
    for (const key of effective.keys()) {
      const sep = key.indexOf("\0");
      const keyCwd = sep === -1 ? key : key.slice(0, sep);
      const keyGitDir = sep === -1 ? undefined : key.slice(sep + 1);
      if (keyGitDir !== repo.gitDir) continue;
      if (keyCwd === repo.cwd || repo.cwd.startsWith(keyCwd + "/") || keyCwd.startsWith(repo.cwd + "/")) {
        if (best === undefined || keyCwd.length > (best.indexOf("\0") === -1 ? best.length : best.indexOf("\0"))) best = key;
      }
    }
    return best;
  };
  for (const move of moves) {
    // The display label for this move, quoted when it is not already a
    // readable phrase. Hoisted so a refusal raised before the main decision
    // path can still name the target.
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
    if (move.pathTarget !== undefined && await pathAt(repo, move.pathTarget)) continue;
    const key = keyOf(repo);
    // Share effective state across paths in one worktree before looking up.
    // All reads and writes go through the shared key so a landing via one
    // path is visible to a later move via another.
    const lookupKey = sharedKey(repo) ?? key;
    let branch: string | null;
    if (effective.has(lookupKey)) {
      branch = effective.get(lookupKey) ?? null;
    } else {
      branch = await branchAt(repo);
      effective.set(lookupKey, branch);
    }
    if (branch === UNKNOWN) {
      // A previous move in this command landed somewhere unresolvable
      // (`switch -`, a glob/`$VAR` that may expand to trunk). This move
      // cannot be proven to start off trunk: fail closed.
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
    if (
      move.createsForced === true &&
      move.creates === branch &&
      move.renames === undefined &&
      move.renamesCurrent !== true
    ) {
      const shortcutPin = await expectedAt(repo);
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
    const poisons = move.unknownLanding === true ||
      (move.target.startsWith("opaque") && move.landsOnProtected === null);
    // The branch this path is pinned to, or null when nothing records one.
    // A null pin keeps the protected-set rule, so an unrecorded path never
    // gains protection it does not have today.
    const pinned = await expectedAt(repo);
    if (pinned === UNRESOLVED_TARGET) {
      // The command targets a repository the guard cannot place, so the
      // pin it may carry cannot be read. Borrowing the caller's cwd would
      // judge one repository by another's pin, so the move fails closed.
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
    if (pinned === UNREADABLE_REGISTRY) {
      // The registry holds the pin this checkout may carry, and it could
      // not be read. Treating that as "no pin" would judge a pinned
      // checkout by the protected-set rule alone, which is exactly the
      // state the pin exists to prevent. The move cannot be checked, so
      // it fails closed.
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
    // A rename moves the checkout only when it renames the branch HEAD is
    // on: `git branch -m main feature` leaves this checkout on "feature"
    // without a switch. Renaming another branch leaves this checkout where
    // it is, so it is not a move here — unless the renamed branch is the
    // pinned branch, in which case the pin would point at nothing.
    if (move.renames !== undefined || move.renamesCurrent === true) {
      const renamesHere = move.renamesCurrent === true || move.renames === branch;
      const renamesPinned = pinned !== null && move.renames === pinned;
      // A detached worktree can rename a branch pinned by another worktree.
      const renamesPinnedElsewhere = !renamesPinned && move.renames !== undefined && isPinnedBranch(move.renames);
      // A rename removes the source ref, whichever branch is being renamed
      // and whatever the destination is. Git recreates only the destination:
      // `git branch -m main backup` leaves no `main`, and neither does
      // `git branch -m main release` even though `release` is protected.
      // That is not a move the protected set tolerates — switching to
      // `release` keeps both refs — so a protected source is refused whether
      // or not it is this checkout's branch.
      const renamesProtected = move.renames !== undefined && PROTECTED_BRANCHES.has(move.renames);
      if (renamesProtected) {
        return {
          blocked: true,
          reason:
            `Renaming the protected branch "${move.renames}" would remove it, ` +
            `so it is not allowed. Keep the protected branch name, or open a worktree ` +
            `under .worktrees/ for any other branch${RECIPE_ROOT_NOTE}: ` +
            worktreeRecipe(move),
        };
      }
      
      // A forced rename can overwrite the destination branch.
      // `git branch -M old pinned-branch` deletes `pinned-branch` and renames `old` to it.
      // `git branch -M main release` replaces protected branch `release` with `main`.
      // This check must run regardless of `renamesHere`.
      if (move.createsForced === true && move.creates !== undefined) {
        const destPinned = pinned !== null && move.creates === pinned;
        const destPinnedElsewhere = !destPinned && isPinnedBranch(move.creates);
        const destProtected = PROTECTED_BRANCHES.has(move.creates);
        if (destPinned || destPinnedElsewhere) {
          const whose = destPinnedElsewhere ? "another worktree's pin" : "this worktree's pin";
          return {
            blocked: true,
            reason:
              `Forced rename to "${move.creates}" would overwrite ${whose} on "${move.creates}", ` +
              `so it is not allowed. Keep the branch name, or unpin that worktree ` +
              `first${RECIPE_ROOT_NOTE}: ` +
              worktreeRecipe(move),
          };
        }
        if (destProtected) {
          return {
            blocked: true,
            reason:
              `Forced rename to "${move.creates}" would overwrite the protected branch "${move.creates}", ` +
              `so it is not allowed. Keep the protected branch name${RECIPE_ROOT_NOTE}: ` +
              worktreeRecipe(move),
          };
        }
      }
      
      if (!renamesHere && !renamesPinned && !renamesPinnedElsewhere) {
        // Not a move here — the rename targets another branch.
        continue;
      }
      if (renamesPinnedElsewhere && !renamesHere) {
        // The rename destroys a pin in another worktree.
        return {
          blocked: true,
          reason:
            `Renaming branch \"${move.renames}\" would leave another worktree's pin pointing at nothing, ` +
            `so it is not allowed. Keep the branch name, or unpin that worktree ` +
            `first${RECIPE_ROOT_NOTE}: ` +
            worktreeRecipe(move),
        };
      }
      if (renamesPinned && !renamesHere) {
        // The rename destroys the pin but not the current branch.
        return {
          blocked: true,
          reason:
            `Renaming branch \"${move.renames}\" would leave the pin on "${pinned}" pointing at nothing, ` +
            `so it is not allowed. Keep the pinned branch name, or unpin this worktree ` +
            `first${RECIPE_ROOT_NOTE}: ` +
            worktreeRecipe(move),
        };
      }
    }
    // A delete of the branch this checkout is on destroys the branch
    // identity the guard protects: `git update-ref -d HEAD` removes the
    // branch HEAD points at, and `--no-deref -d HEAD` removes HEAD
    // itself, which leaves the checkout in no repository at all. A
    // delete of another branch does not touch this checkout.
    if (move.deletes !== undefined) {
      const opaque = isOpaque(move.deletes);
      const deleted = move.deletes === "HEAD" ? "HEAD" : shortBranchName(move.deletes);
      const destroysHead = deleted === "HEAD" || opaque;
      const destroysCurrent = branch !== null && deleted === branch;
      // The pinned branch must survive too: a worktree whose HEAD no
      // longer names it (a detach, a broken lookup) is an invalid pinned
      // state, and deleting the branch it was pinned to would leave the
      // pin pointing at nothing.
      const destroysPin = pinned !== null && deleted === pinned;
      // A detached worktree can delete a branch pinned by another worktree.
      // The guard must protect that pin even when this worktree's pin is null.
      // An opaque delete cannot be checked against pins, so fail closed.
      const destroysPinElsewhere = !opaque && !destroysPin && isPinnedBranch(deleted);
      // The deleted ref may itself be a protected branch (main, master, etc).
      const destroysProtected = !opaque && PROTECTED_BRANCHES.has(deleted);
      if (!destroysHead && !destroysCurrent && !destroysPin && !destroysPinElsewhere && !destroysProtected) continue;
      // The guard only speaks for the branches it protects: the protected
      // set, the pin, and any branch pinned elsewhere in the registry.
      // An opaque delete cannot be proven safe, so fail closed.
      const guarded = opaque || pinned !== null ||
        destroysPinElsewhere || destroysProtected ||
        (branch !== null && PROTECTED_BRANCHES.has(branch));
      if (!guarded) continue;
      // Named case by case rather than a nested ternary: five cases with
      // three guards each is not readable as one expression, and the
      // refusal text is what a reader checks first.
      const where = deleteTargetLabel({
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
      const keep = deleteTargetAdvice({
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
        if (move.landsOn === pinned && !isCreation(move)) {
          effective.set(lookupKey, pinned);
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
      // No branch to move off (detached, not a repo, lookup failure).
      // A protected landing still arms the tracker for later moves; an
      // unresolvable landing poisons it (see above).
      if (move.landsOnProtected !== null) effective.set(lookupKey, move.landsOnProtected);
      else if (poisons) effective.set(lookupKey, UNKNOWN);
      continue;
    }
    // With a record: the pinned branch replaces the protected set. HEAD
    // must be on that branch, so the only landing that is not a move off
    // the pin is one back onto it. A tree that is already off the pin (a
    // stale record, a prior bypass) is an invalid pinned state: it fails
    // closed instead of falling back to the protected-set rule, which would
    // leave the pin unprotected exactly when it stopped holding.
    if (pinned !== null) {
      // Branch creation always leaves the current branch — even a
      // pinned-named one (`switch -c release` succeeds when the name is new
      // and moves HEAD off it) — so it blocks rather than landing.
      if (move.landsOn === pinned && !isCreation(move)) {
        effective.set(lookupKey, pinned);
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
    // No record: HEAD must stay on a protected name, and any landing back on
    // one is fine.
    if (PROTECTED_BRANCHES.has(branch)) {
      const landsBack = move.landsOnProtected !== null;
      if (landsBack && !isCreation(move)) {
        effective.set(lookupKey, move.landsOnProtected);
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
    // Off trunk: a protected landing arms the tracker for later moves;
    // an unresolvable landing poisons it (later moves fail closed).
    // (Creation targets never reach here off trunk — they are plain moves.)
    if (move.landsOnProtected !== null) effective.set(lookupKey, move.landsOnProtected);
    else if (poisons) effective.set(lookupKey, UNKNOWN);
  }
  return { blocked: false };
}

/** Minimal shape of a registry row: the worktree path and the branch it was
 * created for. `WorktreeRecord` in task-orchestrator carries more, but the
 * guard needs only these two and must not depend on that module. */
export interface PinnedWorktree {
  path: string;
  branch: string;
}

/**
 * Worktree records written by the task orchestrator.
 *
 * An empty list means the registry holds no records; `null` means the
 * registry could not be read, which is not the same thing. A missing file
 * is the normal case for a session that owns no worktrees, but a file that
 * exists and cannot be read or parsed may hold live pins, and a checkout
 * that is pinned must not look unpinned because the guard could not read
 * the registry. So the caller fails closed on `null`.
 */
export function readWorktreeRecords(
  dir: string = join(tmpdir(), "pi-bg-tasks"),
): PinnedWorktree[] | null {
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
    if (code !== "ENOENT") return null;
    try {
      lstatSync(path);
      return null;
    } catch (statError) {
      return (statError as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  // A row that does not parse may be the pin for the checkout that is
  // moving. Dropping it would make that checkout look unpinned and judge
  // it by the protected-branch rule alone, so one malformed row makes the
  // whole registry unreadable and the guard fails closed on all of it.
  if (!parsed.every(isPinnedWorktree)) return null;
  return parsed;
}

function isPinnedWorktree(row: unknown): row is PinnedWorktree {
  if (typeof row !== "object" || row === null) return false;
  const r = row as PinnedWorktree;
  return (
    typeof r.path === "string" &&
    r.path.length > 0 &&
    typeof r.branch === "string" &&
    // An empty branch names no branch: a pin to it could never be
    // landed on, so the row is malformed rather than a pin.
    r.branch.length > 0
  );
}

/**
 * Branch the worktree containing `cwd` is pinned to, or null. The longest
 * matching path wins, so a nested worktree is never shadowed by an ancestor
 * whose path happens to prefix it.
 */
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
  // A UNC path starts with two separators: `//server/share`.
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
  // The marker is matched with one separator: a git dir may be written
  // with `/` on any platform, and a Windows path uses `\`.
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
  // Registry reader, injectable so a test can prove the wiring without
  // writing to the real one. Production always uses the default. It
  // returns null when the registry could not be read, which the decision
  // treats as an unknown pin.
  readRecords: () => PinnedWorktree[] | null = readWorktreeRecords,
  // Git runner, injectable for the same reason. `execGit` shells out through
  // the environment-scrubbed seam (issue #49), so a test cannot intercept it
  // through the Pi context any more; the handler passes it here instead, the
  // way `currentGitBranch` does.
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
        // Only a branch ref names a branch; a tag or a remote ref means HEAD
        // is not on a branch at all.
        if (!ref.startsWith("refs/heads/")) return null;
        return shortBranchName(ref) || null;
      });
    };
    // One registry read per tool call, shared across the command's moves.
    // A registry that holds no records yields no pin, never a throw: this
    // handler must not fail a tool call over its own bookkeeping. A
    // registry that could not be read yields an unknown pin, and the
    // decision fails closed on it.
    let records: PinnedWorktree[] | null | undefined;
    let recordsRead = false;
    const pinnedBranchAt = (repo: { cwd: string; gitDir?: string }): string | null => {
      if (!recordsRead) {
        records = readRecords();
        recordsRead = true;
      }
      if (records === null) return UNREADABLE_REGISTRY;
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
      if (repo.gitDir !== undefined && gitDirPath === null) return UNRESOLVED_TARGET;
      return pinnedBranchIn(records ?? [], gitDirPath ?? repo.cwd);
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
    // Whether a branch is pinned anywhere in the registry.
    const isPinnedBranch = (branch: string): boolean => {
      if (!recordsRead) {
        records = readRecords();
        recordsRead = true;
      }
      if (records === null || records === undefined) return false;
      return records.some((row) => row.branch === branch);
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

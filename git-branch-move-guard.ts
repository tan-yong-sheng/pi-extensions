/**
 * Branch move guard: refuses `git switch` and `git checkout` commands that
 * move a checkout OFF a protected branch (main, master, release,
 * production).
 *
 * Scope: movement away from trunk only. While the target repo's HEAD sits
 * on a protected branch, these moves are blocked and the refusal text
 * steers the model to an isolated worktree:
 *   - a branch switch or checkout (`git switch feat`, `git checkout feat`);
 *   - branch creation that switches (`checkout -b`, `switch -c`,
 *     `--orphan`);
 *   - previous-branch forms (`switch -`, `checkout -`) and detach.
 * Forms that never leave trunk pass: `git switch main`, `checkout HEAD`,
 * and every `checkout <ref> -- <path>` file restore. On a non-protected
 * branch nothing is blocked, so normal branch work off trunk stays open.
 *
 * Verbatim examples, with the session checkout sitting on `main`, `master`, `release`, `production`:
 *
 *   blocked:  git switch feat
 *             git checkout -b feat
 *             git switch -                    (previous branch)
 *             git switch --detach
 *             git checkout --detach
 *             cd src && git checkout feat      (any cd chain, pipeline, or command list)
 *             git switch "$TARGET"            (indirection we cannot prove away)
 *             bash -c 'git switch feat'        (shell payloads are scanned)
 *
 *   allowed:  git switch main                  (lands on trunk; no move)
 *             git checkout main -- src/        (file restore; HEAD stays)
 *             git switch                       (usage only; no move)
 *             git switch feat                  (only while HEAD is off trunk)
 *
 * No interactive approval: verdicts are hard blocks the model reads, the
 * same posture as git-trunk-commit-guard. The two guards are complementary.
 * That one refuses writes TO a protected branch; this one refuses
 * movement OFF it.
 *
 * Seams: command segmentation is delegated to git-trunk-commit-guard.ts
 * (`splitSegments`, `splitTokens`); bash-call narrowing and the `pi.exec`
 * shape live in lib/bash-tool-call.ts. `PROTECTED_BRANCHES` copies the set
 * in git-trunk-commit-guard.ts; keep the two in sync.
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
 */
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execGit, isBashToolCall } from "./lib/bash-tool-call.ts";
import { splitSegments, splitTokens } from "./git-trunk-commit-guard.ts";

/** Kept in sync with the set in git-trunk-commit-guard.ts (same trunk branches). */
export const PROTECTED_BRANCHES = new Set([
  "main",
  "master",
  "release",
  "production",
]);

/** A branch move a command performs (or attempts). */
export interface BranchMove {
  /**
   * Human-readable target: a branch name, or a label such as
   * `"new branch 'feat'"`, `"previous branch (-)"`, `"detached HEAD"`,
   * `"opaque target (indirection)"`.
   */
  target: string;
  /** Raw repo-directory value (`git -C <dir>`, `--git-dir`, or a `GIT_DIR=`
   * prefix) when the move targets another repo; else undefined. */
  gitDir?: string;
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
};

/** Flags whose value is a command line to run (recurse into it as a command). */
const PAYLOAD_FLAGS: Record<string, ReadonlySet<string>> = {
  env: new Set(["-S", "--split-string"]),
  flock: new Set(["-c"]),
  bash: new Set(["-c"]),
  sh: new Set(["-c"]),
  dash: new Set(["-c"]),
  zsh: new Set(["-c"]),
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
 * counts because the shell expands a leading `~` before git sees it). */
function isOpaque(token: string): boolean {
  return /[\`$<(~]/.test(token);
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
 * Analyze `git switch <rest>`; returns a move, or null when HEAD does not
 * move (usage, in-place refresh, or landing on a protected branch).
 */
function switchMove(rest: string[]): BranchMove | null {
  let newBranch: string | null = null;
  let newBranchPending = false;
  let skipStartPoint = false;
  let detached = false;
  let ref: string | null = null;
  for (const a of rest) {
    if (a === "--") continue;
    if (a.startsWith("-") && a !== "-") {
      const { name, attached, hasAttached } = flagParts(a);
      if (name === "-d" || name === "--detach") {
        detached = true; // detach at HEAD or at an attached commit; either way: move
      } else if (name === "-c" || name === "--create") {
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      }
      // -f/-q/-v/-m/--force/--guess/--track: no positional effect on the target
      continue;
    }
    if (newBranchPending) {
      newBranch = a;
      newBranchPending = false;
      skipStartPoint = true; // any following positional is a start point, not the target
      continue;
    }
    if (skipStartPoint) continue;
    if (a === "-") return { target: "previous branch (-)" };
    if (ref === null) ref = a;
  }
  if (newBranch !== null) {
    if (PROTECTED_BRANCHES.has(newBranch)) return null; // creating trunk-ish: git error anyway
    if (isOpaque(newBranch)) return { target: "opaque target (indirection)" };
    return { target: `new branch '${newBranch}'` };
  }
  if (detached) return { target: "detached HEAD" };
  if (ref === null) return null; // bare `git switch` prints usage; no move
  if (ref === "HEAD") return null;
  if (PROTECTED_BRANCHES.has(ref)) return null; // switch to trunk in place; no move
  if (isOpaque(ref)) return { target: "opaque target (indirection)" };
  return { target: ref };
}

/**
 * Analyze `git checkout <rest>`; returns a move, or null when HEAD does not
 * move (usage, patch mode, path-restore forms, or landing on a protected
 * branch).
 */
function checkoutMove(rest: string[]): BranchMove | null {
  const takesName = new Set(["-b", "-B", "--branch", "--force-create", "--orphan"]);
  let newBranch: string | null = null;
  let newBranchLabel = "new branch";
  let newBranchPending = false;
  let patchMode = false;
  let detached = false;
  let sawDashDash = false;
  const refs: string[] = [];
  for (const a of rest) {
    if (sawDashDash) continue; // paths: HEAD never moves in the checkout-path form
    if (a === "--") {
      sawDashDash = true;
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      const { name, attached, hasAttached } = flagParts(a);
      if (takesName.has(name)) {
        if (name === "--orphan") newBranchLabel = "orphan branch";
        if (hasAttached) newBranch = attached;
        else newBranchPending = true;
      } else if (name === "-p" || name === "--patch") {
        patchMode = true;
      } else if (name === "--detach" || name === "-d") {
        detached = true; // detach at HEAD or at a named commit; either way: move
      }
      // -f/-q/-m/-M/--force/--no-track: no effect on the target
      continue;
    }
    if (newBranchPending) {
      newBranch = a;
      newBranchPending = false;
      continue; // any following positionals are start points, not refs
    }
    refs.push(a);
  }
  if (patchMode) return null;
  if (newBranch !== null) {
    if (PROTECTED_BRANCHES.has(newBranch)) return null;
    if (isOpaque(newBranch)) return { target: "opaque target (indirection)" };
    return { target: `${newBranchLabel} '${newBranch}'` };
  }
  if (detached) return { target: "detached HEAD" };
  if (refs.length === 0) return null; // usage / flags-only
  if (refs.length === 1 && sawDashDash) return null; // `checkout <ref> -- <paths>`: file restore
  if (refs.length >= 2) return null; // legacy `<ref> <paths...>` file restore
  const ref = refs[0];
  if (ref === "HEAD") return null;
  if (ref === ".") return null; // file restore: `.` cannot name a branch
  if (ref === "-") return { target: "previous branch (-)" };
  if (PROTECTED_BRANCHES.has(ref)) return null;
  if (isOpaque(ref)) return { target: "opaque target (indirection)" };
  return { target: ref };
}

/** Skip a wrapper invocation; return the index of its command slot. Recurses
 * into command-payload flags, appending any moves found. */
function skipWrapper(toks: string[], i: number, head: string, movesOut: BranchMove[]): number {
  const valueFlags = WRAPPER_VALUE_FLAGS[head] ?? new Set<string>();
  let j = i + 1;
  while (j < toks.length) {
    const a = toks[j];
    if (a === "--") {
      j++;
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      const { name, hasAttached } = flagParts(a);
      j++; // past the flag token itself
      const slot = payloadSlot(head, a, valueFlags);
      if (slot !== undefined && slot !== null) {
        movesOut.push(...findBranchMoves(slot));
      } else if (slot === null) {
        movesOut.push(...findBranchMoves(toks[j] ?? ""));
        j++; // consume the payload token
      } else if (valueFlags.has(name) && !hasAttached) {
        // The value is the next token; an attached value (`env -uNAME`) is
        // inside this token already and must not eat the command after it.
        j++;
      }
      continue;
    }
    if (SLOT_WRAPPERS.has(head)) {
      j++; // one positional slot (lockfile / cpu mask or pid) precedes the command
      break;
    }
    break;
  }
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
 * `-C`/`--git-dir` wins over it. */
function parseGitCall(toks: string[], i: number, out: BranchMove[], envGitDir: string | undefined): void {
  let j = i + 1;
  let gitDir: string | undefined;
  while (j < toks.length) {
    const t = toks[j];
    if (!t.startsWith("-") || t === "-") break;
    if (t === "-C") {
      gitDir = toks[j + 1];
      j += 2;
      continue;
    }
    if (t === "--git-dir") {
      gitDir = toks[j + 1];
      j += 2;
      continue;
    }
    if (t.startsWith("--git-dir=")) {
      gitDir = t.slice("--git-dir=".length);
      j++;
      continue;
    }
    if (t === "--exec-path") {
      return; // no `=` value: git prints the path and exits; no subcommand runs
    }
    if (GIT_GLOBALS_WITH_VALUE.has(t)) {
      j += 2;
      continue;
    }
    j++; // boolean global flag
  }
  const sub = toks[j];
  if (sub !== "switch" && sub !== "checkout") return;
  const move = sub === "switch" ? switchMove(toks.slice(j + 1)) : checkoutMove(toks.slice(j + 1));
  if (move === null) return;
  const dir = gitDir !== undefined ? gitDir : envGitDir;
  out.push(dir !== undefined ? { ...move, gitDir: dir } : move);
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
 * Every branch move in a command. Pure: no git, no fs, no Pi. That is what
 * makes the guard auditable against plain strings.
 */
export function findBranchMoves(command: string): BranchMove[] {
  const out: BranchMove[] = [];
  for (const seg of splitSegments(command)) {
    if (seg === "(" || seg === "{") continue; // subshell/group boundary markers
    const toks = splitTokens(seg);
    let i = 0;
    let envGitDir: string | undefined; // GIT_DIR= prefix applying to this segment
    while (i < toks.length) {
      const t = toks[i];
      if (isEnvAssignment(t)) {
        if (t.startsWith("GIT_DIR=")) envGitDir = t.slice("GIT_DIR=".length);
        i++;
        continue;
      }
      if (SHELL_KEYWORDS.has(t)) {
        i++;
        continue;
      }
      if (baseName(t) === "git") {
        parseGitCall(toks, i, out, envGitDir);
        break;
      }
      if (WRAPPERS.has(t) || SLOT_WRAPPERS.has(t)) {
        i = skipWrapper(toks, i, t, out);
        continue;
      }
      // A bare word that is a shell with a command payload (bash/sh/dash/zsh):
      // recurse into the payload, then stop (the payload is the command).
      const payloadFlags = PAYLOAD_FLAGS[t];
      if (payloadFlags !== undefined) {
        const valueFlags = WRAPPER_VALUE_FLAGS[t] ?? new Set<string>();
        for (let k = i + 1; k < toks.length; k++) {
          const a = toks[k];
          const slot = payloadSlot(t, a, valueFlags);
          if (slot !== undefined) {
            out.push(...findBranchMoves(slot ?? toks[k + 1] ?? ""));
            break;
          }
          if (a.startsWith("-") && a !== "-") continue; // the shell's own flags
          break; // a positional before any payload flag: not a -c form
        }
        break;
      }
      break; // some other command: this segment is not a git branch move
    }
  }
  return out;
}

/**
 * Decide block/allow for the moves found in a command.
 *
 * `branchAt` resolves a repo dir to its current branch, or null (detached,
 * not a repo, git failure). A null lookup fails open; see module header.
 */
export async function decideBranchGuard(
  moves: BranchMove[],
  branchAt: (dir: string) => string | null | Promise<string | null>,
  cwd: string,
): Promise<{ blocked: true; reason: string } | { blocked: false }> {
  for (const move of moves) {
    // An opaque dir (`git -C "$REPO" ...`) cannot be resolved: look up the
    // session checkout instead, so a protected session branch fails closed
    // rather than skipping an indirection we cannot prove away.
    const dir =
      move.gitDir !== undefined && !isOpaque(move.gitDir) ? resolve(cwd, move.gitDir) : cwd;
    const branch = await branchAt(dir);
    if (branch === null) continue;
    if (PROTECTED_BRANCHES.has(branch)) {
      const quoted =
        move.target === "previous branch (-)" ||
        move.target === "detached HEAD" ||
        move.target.startsWith("new branch") ||
        move.target.startsWith("orphan branch") ||
        move.target.startsWith("opaque")
          ? move.target
          : `'${move.target}'`;
      return {
        blocked: true,
        reason:
          `On protected branch "${branch}"; switching to ${quoted} is not allowed. ` +
          `Keep this checkout on ${branch} and work in an isolated worktree ` +
          `(git worktree add -b <branch> <path>) instead of switching branches here.`,
      };
    }
  }
  return { blocked: false };
}

export default function protectBranchSwitching(pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;
    const command = event.input.command;
    if (!command.trim()) return;
    const moves = findBranchMoves(command);
    if (moves.length === 0) return;
    // argv form through the shared git seam, so no shell is involved and no
    // user text reaches an interpreter.
    const branchAt = (dir: string): Promise<string | null> =>
      execGit(pi, { cwd: dir }, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then((r) => {
        if (r.code !== 0) return null;
        const branch = r.stdout.trim();
        return branch.length > 0 ? branch : null;
      });
    const decision = await decideBranchGuard(moves, branchAt, ctx.cwd);
    if (decision.blocked) return { block: true, reason: decision.reason };
  });
}

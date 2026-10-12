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
 *             cd src && git checkout feat      (cd tracked per segment)
 *             git switch "$TARGET"            (indirection we cannot prove away)
 *             git -c alias.co='checkout feat' co   (in-command aliases expand)
 *             bash -c 'git switch feat'        (shell payloads are scanned)
 *
 *   allowed:  git switch main                  (lands on trunk; tracked, not blocked)
 *             git checkout main -- src/        (file restore; HEAD stays)
 *             git switch                       (usage only; no move)
 *             git switch feat                  (only while HEAD is off trunk)
 *
 * No interactive approval: verdicts are hard blocks the model reads, the
 * same posture as git-trunk-commit-guard. The two guards are complementary.
 * That one refuses writes TO a protected branch; this one refuses
 * movement OFF it.
 *
 * Seams: command segmentation, tokenizing, in-command alias expansion, and
 * `cd`/`pushd` tracking are shared with git-trunk-commit-guard.ts
 * (`splitSegments`, `splitTokens`, `expandCommandAlias`, `applyCd`);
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
 */
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execGit, isBashToolCall } from "./lib/bash-tool-call.ts";
import {
  applyCd,
  type CwdState,
  expandCommandAlias,
  extractInnerCommands,
  splitSegments,
  splitTokens,
} from "./git-trunk-commit-guard.ts";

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

/** Strip `refs/heads/` to the local short name. */
function shortBranchName(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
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
 * move (usage, in-place refresh, or landing on a protected branch — which
 * still reports the landing so the decision step can track the effective
 * branch through ordered moves).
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
    if (a === "-") return { target: "previous branch (-)", landsOnProtected: null };
    if (ref === null) ref = a;
  }
  if (newBranch !== null) {
    // `git switch -c <protected>` succeeds when the branch does not exist
    // yet and moves HEAD off trunk — it is a move, not a no-op. A failed
    // creation (branch already exists) never reaches the lookup anyway.
    if (isOpaque(newBranch)) return { target: "opaque target (indirection)", landsOnProtected: null };
    const short = shortBranchName(newBranch);
    if (PROTECTED_BRANCHES.has(short)) {
      return { target: `new branch '${newBranch}'`, landsOnProtected: short };
    }
    return { target: `new branch '${newBranch}'`, landsOnProtected: null };
  }
  if (detached) return { target: "detached HEAD", landsOnProtected: null };
  if (ref === null) return null; // bare `git switch` prints usage; no move
  if (ref === "HEAD") return null;
  if (isOpaque(ref)) return { target: "opaque target (indirection)", landsOnProtected: null };
  const short = shortBranchName(ref);
  // Landing on trunk is still reported (with no off-trunk target) so the
  // decision step tracks the effective branch through ordered moves.
  if (PROTECTED_BRANCHES.has(short)) return { target: `'${ref}'`, landsOnProtected: short };
  return { target: ref, landsOnProtected: null };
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
    // Same as switch -c: creating a protected name succeeds when it does
    // not exist yet and moves HEAD off trunk.
    if (isOpaque(newBranch)) return { target: "opaque target (indirection)", landsOnProtected: null };
    const short = shortBranchName(newBranch);
    if (PROTECTED_BRANCHES.has(short)) {
      return { target: `${newBranchLabel} '${newBranch}'`, landsOnProtected: short };
    }
    return { target: `${newBranchLabel} '${newBranch}'`, landsOnProtected: null };
  }
  if (detached) return { target: "detached HEAD", landsOnProtected: null };
  if (refs.length === 0) return null; // usage / flags-only
  if (refs.length === 1 && sawDashDash) return null; // `checkout <ref> -- <paths>`: file restore
  if (refs.length >= 2) return null; // legacy `<ref> <paths...>` file restore
  const ref = refs[0];
  if (ref === "HEAD") return null;
  if (ref === ".") return null; // file restore: `.` cannot name a branch
  if (ref === "-") return { target: "previous branch (-)", landsOnProtected: null };
  if (isOpaque(ref)) return { target: "opaque target (indirection)", landsOnProtected: null };
  const short = shortBranchName(ref);
  // Landing on trunk is still reported so ordered moves track the
  // effective branch (`checkout main && checkout feat`).
  if (PROTECTED_BRANCHES.has(short)) return { target: `'${ref}'`, landsOnProtected: short };
  return { target: ref, landsOnProtected: null };
}

/** Skip a wrapper invocation; return the index of its command slot. Recurses
 * into command-payload flags, appending any moves found. `segmentCwd` is
 * threaded so payload scans resolve `cd` against the right base. */
function skipWrapper(
  toks: string[],
  i: number,
  head: string,
  movesOut: BranchMove[],
  segmentCwd: CwdState,
): number {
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
        movesOut.push(...findBranchMovesIn(slot, segmentCwd));
      } else if (slot === null) {
        movesOut.push(...findBranchMovesIn(toks[j] ?? "", segmentCwd));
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
 * `-C`/`--git-dir` wins over it. `segmentCwd` is the shell cwd the move runs
 * under (after `cd`/`pushd` tracking). The alias table comes from the call's
 * own `-c alias.name=...` globals (shared helper: same expansion as the
 * trunk guard, so `git -c alias.co='checkout feat' co` is seen as a move). */
function parseGitCall(
  toks: string[],
  i: number,
  out: BranchMove[],
  envGitDir: string | undefined,
  segmentCwd: CwdState,
): void {
  let j = i + 1;
  // A `-C` chain resolves each relative dir against the previous one (git
  // semantics); only the accumulated value is recorded. `--git-dir` is the
  // metadata dir, not a workdir: it is kept as a lookup global instead.
  let workDir: string | undefined;
  let gitDirGlobal: string | undefined;
  const globals: string[] = [];
  while (j < toks.length) {
    const t = toks[j];
    if (!t.startsWith("-") || t === "-") break;
    if (t === "-C") {
      const val = toks[j + 1];
      if (val !== undefined && !isOpaque(val)) {
        workDir = workDir === undefined ? val : `${workDir}/${val}`;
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
  // builtins are never alias-replaced (git runs the builtin instead).
  const expanded = sub === "switch" || sub === "checkout" || sub === undefined
    ? { subcommand: sub ?? null, rest: j < toks.length ? toks.slice(j + 1) : [] }
    : expandCommandAlias(sub, toks.slice(j + 1), globals);
  if (expanded.subcommand !== "switch" && expanded.subcommand !== "checkout") return;
  const move = expanded.subcommand === "switch"
    ? switchMove(expanded.rest)
    : checkoutMove(expanded.rest);
  if (move === null) return;
  attachRepo(move, workDir, gitDirGlobal, envGitDir, segmentCwd);
  out.push(move);
}

/**
 * Fill in where the move runs: a `-C` chain resolves against the segment
 * cwd; else a `--git-dir`/GIT_DIR lookup runs through git globals against
 * the segment cwd; else the segment cwd itself. Opaque or unresolvable
 * values keep the segment path with an unresolved marker so the decision
 * step fails closed rather than skipping.
 */
function attachRepo(
  move: BranchMove,
  workDir: string | undefined,
  gitDirGlobal: string | undefined,
  envGitDir: string | undefined,
  segmentCwd: CwdState,
): void {
  const segCwd = segmentCwd.unresolved !== undefined ? undefined : segmentCwd.path;
  const unresolved = segmentCwd.unresolved;
  if (workDir !== undefined && !isOpaque(workDir)) {
    if (segCwd !== undefined) move.repo = { cwd: resolve(segCwd, workDir) };
  } else if (workDir !== undefined) {
    // Opaque -C dir: fall back to the segment cwd (fails closed when protected).
    if (segCwd !== undefined) move.repo = { cwd: segCwd };
  } else if (gitDirGlobal !== undefined && !isOpaque(gitDirGlobal)) {
    if (segCwd !== undefined) move.repo = { cwd: segCwd, gitDir: gitDirGlobal };
  } else if (gitDirGlobal !== undefined) {
    if (segCwd !== undefined) move.repo = { cwd: segCwd };
  } else if (envGitDir !== undefined && !isOpaque(envGitDir)) {
    if (segCwd !== undefined) move.repo = { cwd: segCwd, gitDir: envGitDir };
  } else if (envGitDir !== undefined) {
    if (segCwd !== undefined) move.repo = { cwd: segCwd };
  } else if (segCwd !== undefined) {
    move.repo = { cwd: segCwd };
  }
  if (move.repo === undefined) {
    // No resolvable repo anywhere (unresolved cd, or opaque everything):
    // carry the last-known path with a marker so the decision step fails
    // closed on protected branches rather than skipping the move.
    move.repo = { cwd: segmentCwd.path };
    move.unresolvedCwd = unresolved ?? "unresolvable repo location";
  } else if (unresolved !== undefined) {
    move.unresolvedCwd = unresolved;
  }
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
 * makes the guard auditable against plain strings. Threads shell `cd`/`pushd`
 * state per segment (shared `applyCd` helper) so each move carries the cwd
 * it actually runs under; an unresolvable `cd` marks later moves in the
 * segment fail-closed. `sessionCwd` is the cwd at the start of the command.
 */
export function findBranchMoves(command: string, sessionCwd?: string): BranchMove[] {
  const out: BranchMove[] = [];
  let cur: CwdState = { path: sessionCwd ?? "" };
  const stack: CwdState[] = [];
  const scan = (cmd: string): void => {
    // A subshell's `cd` must not leak into the parent segment stream.
    const saved = cur;
    for (const move of findBranchMovesIn(cmd, cur)) out.push(move);
    cur = saved;
  };
  for (const seg of splitSegments(command)) {
    // Subshell scope: `(cd /x && git switch feat)` leaves the parent cwd alone.
    if (seg === "(") {
      stack.push(cur);
      continue;
    }
    if (seg === ")") {
      if (stack.length > 0) cur = stack.pop() as CwdState;
      continue;
    }
    if (seg === "{") continue; // brace group shares the shell: no scope boundary
    for (const inner of extractInnerCommands(seg)) scan(inner);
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
      if (baseName(t) === "cd" || baseName(t) === "pushd") {
        cur = applyCd(toks.slice(i), cur);
        break;
      }
      if (baseName(t) === "git") {
        parseGitCall(toks, i, out, envGitDir, cur);
        break;
      }
      if (WRAPPERS.has(t) || SLOT_WRAPPERS.has(t)) {
        i = skipWrapper(toks, i, t, out, cur);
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
            out.push(...findBranchMovesIn(slot ?? toks[k + 1] ?? "", cur));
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

/** Inner scan used for payloads and `$(...)`: same segment walk, fresh entry. */
function findBranchMovesIn(command: string, start: CwdState): BranchMove[] {
  const out: BranchMove[] = [];
  let cur: CwdState = { ...start };
  const stack: CwdState[] = [];
  for (const seg of splitSegments(command)) {
    if (seg === "(") {
      stack.push(cur);
      continue;
    }
    if (seg === ")") {
      if (stack.length > 0) cur = stack.pop() as CwdState;
      continue;
    }
    if (seg === "{") continue;
    for (const inner of extractInnerCommands(seg)) {
      const saved = cur;
      for (const move of findBranchMovesIn(inner, cur)) out.push(move);
      cur = saved;
    }
    const toks = splitTokens(seg);
    let i = 0;
    let envGitDir: string | undefined;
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
      if (baseName(t) === "cd" || baseName(t) === "pushd") {
        cur = applyCd(toks.slice(i), cur);
        break;
      }
      if (baseName(t) === "git") {
        parseGitCall(toks, i, out, envGitDir, cur);
        break;
      }
      if (WRAPPERS.has(t) || SLOT_WRAPPERS.has(t)) {
        i = skipWrapper(toks, i, t, out, cur);
        continue;
      }
      const payloadFlags = PAYLOAD_FLAGS[t];
      if (payloadFlags !== undefined) {
        const valueFlags = WRAPPER_VALUE_FLAGS[t] ?? new Set<string>();
        for (let k = i + 1; k < toks.length; k++) {
          const a = toks[k];
          const slot = payloadSlot(t, a, valueFlags);
          if (slot !== undefined) {
            const saved = cur;
            for (const move of findBranchMovesIn(slot ?? toks[k + 1] ?? "", cur)) out.push(move);
            cur = saved;
            break;
          }
          if (a.startsWith("-") && a !== "-") continue;
          break;
        }
        break;
      }
      break;
    }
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
export async function decideBranchGuard(
  moves: BranchMove[],
  branchAt: (repo: { cwd: string; gitDir?: string }) => string | null | Promise<string | null>,
  cwd: string,
): Promise<{ blocked: true; reason: string } | { blocked: false }> {
  // Effective branch per repo location, seeded from the pre-command lookup
  // and updated by protected landings as the command executes.
  const effective = new Map<string, string | null>();
  const keyOf = (repo: { cwd: string; gitDir?: string }): string =>
    `${repo.cwd}${repo.gitDir === undefined ? "" : `\0${repo.gitDir}`}`;
  for (const move of moves) {
    if (move.unresolvedCwd !== undefined) {
      return {
        blocked: true,
        reason:
          `Command switches branches in an unresolvable location ("${move.unresolvedCwd}"). ` +
          `Keep this checkout on trunk and work in an isolated worktree ` +
          `(git worktree add -b <branch> <path>) instead of switching branches here.`,
      };
    }
    const repo = move.repo ?? { cwd };
    const key = keyOf(repo);
    let branch: string | null;
    if (effective.has(key)) {
      branch = effective.get(key) ?? null;
    } else {
      branch = await branchAt(repo);
      effective.set(key, branch);
    }
    if (branch === null) {
      // No branch to move off (detached, not a repo, lookup failure).
      // A protected landing still arms the tracker for later moves.
      if (move.landsOnProtected !== null) effective.set(key, move.landsOnProtected);
      continue;
    }
    if (PROTECTED_BRANCHES.has(branch)) {
      // A landing on trunk is not itself a move off trunk, but a later
      // move in the same command must see the trunk state.
      if (move.landsOnProtected !== null) {
        effective.set(key, move.landsOnProtected);
        continue;
      }
      const quoted =
        move.target === "previous branch (-)" ||
        move.target === "detached HEAD" ||
        move.target.startsWith("new branch") ||
        move.target.startsWith("orphan branch") ||
        move.target.startsWith("opaque") ||
        move.target.startsWith("'")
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
    // Off trunk: a protected landing arms the tracker for later moves.
    if (move.landsOnProtected !== null) effective.set(key, move.landsOnProtected);
  }
  return { blocked: false };
}

export default function protectBranchSwitching(pi: ExtensionAPI) {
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
    const branchAt = (repo: { cwd: string; gitDir?: string }): Promise<string | null> =>
      execGit(
        pi,
        { cwd: repo.cwd },
        repo.gitDir === undefined
          ? ["symbolic-ref", "--quiet", "--short", "HEAD"]
          : [`--git-dir=${repo.gitDir}`, "symbolic-ref", "--quiet", "--short", "HEAD"],
      ).then((r) => {
        if (r.code !== 0) return null;
        const branch = r.stdout.trim();
        return branch.length > 0 ? branch : null;
      });
    const decision = await decideBranchGuard(moves, branchAt, ctx.cwd);
    if (decision.blocked) return { block: true, reason: decision.reason };
  });
}

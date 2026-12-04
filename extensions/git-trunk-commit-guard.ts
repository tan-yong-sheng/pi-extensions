/**
 * Trunk write guard: refuses `git commit` that would land on a protected
 * branch (main, master, release, production) in the repo the command
 * targets.
 *
 * Scope: writing to trunk only. Block sites:
 *   - a commit executed while the target repo sits on a protected branch;
 *   - a checkout/switch to a protected branch followed by a commit in the
 *     same command line. One static line has no post-execution branch
 *     state, so the pre-execution lookup would judge the branch the
 *     command leaves; this TOCTOU is closed statically instead, and a
 *     checkout whose branch name cannot be resolved statically (`-`,
 *     `$X`, `$(...)`) fails closed with it;
 *   - a commit site whose target repo cannot be resolved (env target or
 *     `cd` destination): fails closed.
 * Refusals steer the model to an isolated worktree.
 *
 * Refused, for a repo currently on `main`, `master`, `release`, `production`:
 *   git commit -m "wip"                    direct commit on a protected branch
 *   git checkout main && git commit -m x   switch to trunk and commit in one line
 *   git -C /path/to/repo commit -m x       the -C target sits on a protected branch
 *   GIT_DIR=$X git commit -m x             repo target cannot be resolved, refused
 *   cd "$(pwd)" && git commit -m x         cd destination cannot be resolved, refused
 * Allowed:
 *   git commit --dry-run -m x              no commit is created
 *   git commit -m x                        current branch is not protected
 *   git checkout feature && git commit -m x  the commit lands off trunk
 *
 * Branch movement AWAY from a protected branch is policed by
 * git-branch-move-guard.ts. The two guards are complementary: this one
 * refuses writes TO trunk, that one refuses movement OFF it. They share
 * lib/shell-tokenize.ts (`splitSegments`/`splitTokens`/`extractInnerCommands`)
 * and the refusal
 * posture.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execGit, isBashToolCall, type GitCommandRunner } from "./lib/bash-tool-call.ts";
import { extractInnerCommands, splitSegments, splitTokens } from "./lib/shell-tokenize.ts";
import { genericWorktreeRecipe } from "./lib/worktree-recipe.ts";
import {
  applyCd,
  base,
  type CwdState,
  expandCommandAlias,
  homeDir,
  isUnresolvableTarget,
  PROTECTED_BRANCHES,
} from "./lib/git-command.ts";

const protectedBranches = PROTECTED_BRANCHES;

/**
 * Known ceiling (deliberate, not bugs): static tokenizing cannot see through
 * `timeout DURATION cmd` (positional duration), `watch`/`xargs`/`find -exec`
 * command slots, `env -S "..."` split-string payloads, `unshare`/`nsenter`/
 * `chrt` and similar positional-arg wrappers, `$VAR`/`${...}` indirection,
 * base64/`eval` with string concatenation, or script files
 * (`sh script.sh`, `./deploy.sh`). Git aliases the command line does not
 * define itself are equally invisible: an ambient gitconfig alias (a
 * user's `alias.ci = commit`) and a `!`-prefixed shell alias body both run
 * commands this parser never sees. In-command `-c alias.X=...` definitions
 * ARE expanded (see `parseGitCall`). Targets hiding inside these
 * constructs fail closed when they cannot be resolved (repo env targets,
 * `cd` destinations, checkout branch names) instead of being silently
 * allowed. A repo-local `pre-commit` hook remains the actual enforcement;
 * this guard is best-effort UX that raises the cost of accidental (and
 * casual intentional) bypass.
 */

/** git global options that consume a separate value token. */
const GIT_GLOBALS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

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
 * Wrappers whose own positional argument precedes the command (`flock
 * <lockfile> cmd`, `taskset <mask> cmd`). Handled with dedicated parsing
 * in `slotWrapperCommands`, not in `stripPrefixes`.
 */
const SLOT_WRAPPERS = new Set(["flock", "taskset"]);

/**
 * Per-wrapper flags that consume a following value token. Kept per-wrapper
 * (not shared): `sudo -n` is boolean while `nice -n` takes a value, so a
 * shared set mis-skips (`sudo -n git commit` would swallow `git`).
 */
const WRAPPER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  sudo: new Set([
    "-u",
    "--user",
    "-g",
    "--group",
    "-D",
    "--chdir",
    "-r",
    "--role",
    "-t",
    "--type",
    "-p",
    "--prompt",
    "-C",
    "--close-from",
    "-h",
    "--host",
  ]),
  env: new Set(["-u", "--unset", "-C", "--chdir", "--argv0", "-S", "--split-string"]),
  nice: new Set(["-n", "--adjustment"]),
  exec: new Set(["-a"]),
  time: new Set(),
  command: new Set(),
  builtin: new Set(),
  nohup: new Set(),
  setsid: new Set(),
  doas: new Set(["-u", "-a", "-C"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "--class-data", "-p", "--pid"]),
};

/** `flock` flags that consume a following value token. */
const FLOCK_VALUE_FLAGS = new Set(["-w", "--timeout", "-E", "--conflict-exit-code"]);

/**
 * Inner command after `flock <lockfile> cmd` / `taskset <mask> cmd`.
 * Skips each wrapper's flags, then one positional slot (lockfile / cpu
 * mask), then returns the remaining command. Special forms:
 * - `flock -c <script>` runs a shell script → rescan as a script;
 * - `taskset -p <pid>` is a set/query-pid form that runs nothing → null;
 * - `taskset -c` is boolean (show CPUs), the mask stays positional.
 */
function slotWrapperInner(
  head: string,
  toks: string[],
): { tokens: string[] } | { script: string } | null {
  let i = 1;
  let sawPidFlag = false;
  while (i < toks.length) {
    const a = toks[i];
    if (a === "--") {
      i++;
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      if (a === "-p" || a === "--pid") sawPidFlag = true;
      i++;
      const name = a.split("=")[0];
      if (!a.includes("=") && FLOCK_VALUE_FLAGS.has(name) && i < toks.length) i++;
      continue;
    }
    break;
  }
  if (i >= toks.length) return null;
  i++; // lockfile (flock) or mask (taskset) positional slot
  if (head === "taskset" && sawPidFlag) return null;
  if (i >= toks.length) return null;
  if (head === "flock" && (toks[i] === "-c" || toks[i] === "--command")) {
    const script = toks[i + 1];
    return script === undefined ? null : { script };
  }
  if (toks[i] === "--") i++;
  return i < toks.length ? { tokens: toks.slice(i) } : null;
}

/**
 * `rtk` is a token-saving proxy the Pi `rtk` extension prepends to a
 * command before this parser runs (`rtk gh pr merge …`). Its proxy
 * subcommands pass the remaining tokens straight to the named tool, and
 * its executor subcommands run the command that follows them, so both
 * must unwrap here or a commit/merge behind rtk is invisible. Internal
 * subcommands (`rewrite`, `init`, …) keep their own head and match
 * nothing; `-h`/`--help` and `-V`/`--version` print and exit.
 */
export const RTK_EXECUTORS = new Set(["err", "summary", "test", "run", "bypass", "proxy"]);

/** Executor subcommand flags that consume a following value token. */
export const RTK_EXECUTOR_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  err: new Set(["--shell"]),
  summary: new Set(["--shell"]),
  test: new Set(["--shell"]),
  run: new Set(["-c", "--command", "--shell"]),
  // bypass/proxy take only --skip-env; `--shell` is not a value flag there,
  // so it is skipped like any unknown flag and the argv after it is scanned.
};

export function expandRtk(toks: string[]): { tokens: string[] } | { scan: string } | null {
  let i = 1;
  // Global flags sit before the subcommand.
  while (i < toks.length) {
    const t = toks[i];
    if (t === "-h" || t === "--help" || t === "-V" || t === "--version") return null;
    if (t.startsWith("-") && t !== "-") {
      i++;
      continue;
    }
    break;
  }
  if (i >= toks.length) return { tokens: [] };
  const sub = base(toks[i]);
  if (!RTK_EXECUTORS.has(sub)) return { tokens: toks.slice(i) };
  i++;
  const valueFlags = RTK_EXECUTOR_VALUE_FLAGS[sub] ?? new Set<string>();
  let command: string | undefined;
  let shellString = false;
  while (i < toks.length) {
    const t = toks[i];
    if (t === "-h" || t === "--help") return null;
    if (t === "--") {
      i++;
      break;
    }
    if (!t.startsWith("-") || t === "-") break;
    const eq = t.indexOf("=");
    const name = eq === -1 ? t : t.slice(0, eq);
    const inline = eq === -1 ? undefined : t.slice(eq + 1);
    if (valueFlags.has(name)) {
      const value = inline ?? toks[i + 1];
      if (value === undefined) return null;
      if (name === "-c" || name === "--command") command = value;
      if (name === "--shell") shellString = true;
      i += inline === undefined ? 2 : 1;
      continue;
    }
    i++;
  }
  const rest = toks.slice(i);
  if (command !== undefined) return { scan: command };
  if (rest.length === 0) return { tokens: [] };
  // `--shell <sh>` runs the remainder as one command string. Without it
  // rtk executes argv directly, so a lone quoted string is a program
  // name with spaces, not shell syntax, and must not be rescanned.
  if (shellString) return { scan: rest.join(" ") };
  return { tokens: rest };
}

/**
 * `eval` runs its arguments joined as a shell fragment, so rescan the
 * joined payload. `SLOT_WRAPPERS` (`flock <lockfile> cmd`,
 * `taskset <mask> cmd`) similarly wrap a full inner command, and `rtk`
 * proxies or executes the command behind its subcommand.
 */
function expandPrefixes(
  toks: string[],
): { tokens: string[]; rtk?: boolean } | { scan: string; rtk?: boolean } | null {
  const head = base(toks[0]);
  if (head === "eval") {
    return toks.length > 1 ? { scan: toks.slice(1).join(" ") } : null;
  }
  if (head === "rtk") {
    const expanded = expandRtk(toks);
    if (!expanded) return null;
    return "scan" in expanded
      ? { scan: expanded.scan, rtk: true }
      : { tokens: expanded.tokens, rtk: true };
  }
  if (SLOT_WRAPPERS.has(head)) {
    const inner = slotWrapperInner(head, toks);
    if (!inner) return null;
    if ("script" in inner) return { scan: inner.script };
    return { tokens: inner.tokens };
  }
  return null;
}

/**
 * Repeatedly unwrap nested/adjacent prefixes (`sudo flock …`,
 * `eval flock …`). Terminates: each pass strictly shortens the list or
 * returns a rescan string.
 */
export function unwrapPrefixes(toks: string[]): {
  rest: string[];
  scans: string[];
  env: Record<string, string>;
  /** True when an `rtk` wrapper was unwrapped along the way. Callers that
   * feed the result to another parser (dcg) use it to know the original
   * command text no longer shows the real command. */
  rtk: boolean;
} {
  let cur = toks;
  const scans: string[] = [];
  let merged: Record<string, string> = {};
  let rtk = false;
  for (;;) {
    const { rest, env } = stripPrefixes(cur);
    merged = { ...merged, ...env };
    if (rest.length === 0) return { rest, scans, env: merged, rtk };
    const expanded = expandPrefixes(rest);
    if (!expanded) return { rest, scans, env: merged, rtk };
    if (expanded.rtk === true) rtk = true;
    if ("scan" in expanded) {
      scans.push(expanded.scan);
      return { rest: [], scans, env: merged, rtk };
    }
    cur = expanded.tokens;
  }
}

/** Shell keywords that may precede the real command in a segment. */
const KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "done",
  "while",
  "until",
  "for",
  "in",
  "select",
  "function",
  "coproc",
  "!",
]);

export const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "fish"]);

/** `git commit` short options that consume a following value token. */
const COMMIT_SHORT_WITH_VALUE = new Set(["-m", "-F", "-t", "-C", "-c"]);

/** `git commit` long options that consume a following value token. */
const COMMIT_LONG_WITH_VALUE = new Set([
  "--message",
  "--file",
  "--template",
  "--reuse-message",
  "--reedit-message",
  "--author",
  "--date",
  "--cleanup",
  "--untracked-files",
  "--gpg-sign",
]);

/** Env vars that redirect git to a different repo. */
const GIT_TARGET_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_NAMESPACE"] as const;

function parseEnvAssign(tok: string): [string, string] | null {
  const m = /^([A-Za-z_]\w*)=(.*)$/.exec(tok);
  return m ? [m[1], m[2]] : null;
}

/**
 * Drop env assignments, wrapper prefixes (with their flags), and shell
 * keywords. Collects `VAR=value` pairs (including after `env`) so callers
 * can honor `GIT_DIR`/`GIT_WORK_TREE` repo redirection.
 */
function stripPrefixes(toks: string[]): { rest: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {};
  let i = 0;
  while (i < toks.length) {
    const t = toks[i];
    if (t === "--") {
      i++;
      continue;
    }
    if (KEYWORDS.has(t) || KEYWORDS.has(base(t))) {
      i++;
      continue;
    }
    const assign = parseEnvAssign(t);
    if (assign) {
      env[assign[0]] = assign[1];
      i++;
      continue;
    }
    const w = base(t);
    if (WRAPPERS.has(w)) {
      const valueFlags = WRAPPER_VALUE_FLAGS[w] ?? new Set<string>();
      i++;
      // Skip the wrapper's own flags plus `VAR=val` pairs after `env`.
      while (i < toks.length) {
        const f = toks[i];
        const fa = parseEnvAssign(f);
        if (fa) {
          env[fa[0]] = fa[1];
          i++;
          continue;
        }
        if (f.startsWith("-") && f !== "-") {
          i++;
          const name = f.split("=")[0];
          if (!f.includes("=") && valueFlags.has(name) && i < toks.length) i++;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return { rest: toks.slice(i), env };
}

export interface GitCall {
  globals: string[];
  subcommand: string | null;
  rest: string[];
}

export { expandCommandAlias };

/**
 * Parse `git [globals] <subcommand> [args]`. Null when not a git call.
 * Expands in-command `-c alias.X=...` definitions (git runs the alias body
 * in place of the subcommand, so `git -c alias.ci=commit ci` IS a commit).
 * Expansion is one-name-at-a-time with a seen set, so alias cycles stop
 * instead of looping. `!`-prefixed shell bodies and aliases not defined in
 * the command line are a documented ceiling and are not expanded.
 */
export function parseGitCall(toks: string[]): GitCall | null {
  if (toks.length === 0 || base(toks[0]) !== "git") return null;
  const globals: string[] = [];
  let j = 1;
  while (j < toks.length) {
    const a = toks[j];
    if (a === "--" || !a.startsWith("-") || a === "-") break;
    const name = a.split("=")[0];
    globals.push(a);
    if (!a.includes("=") && GIT_GLOBALS_WITH_VALUE.has(name) && j + 1 < toks.length) {
      globals.push(toks[j + 1]);
      j += 2;
    } else {
      j++;
    }
  }
  // A lone `--` between globals and subcommand ends option parsing.
  if (toks[j] === "--") j++;
  let subcommand = j < toks.length ? toks[j] : null;
  let rest = j < toks.length ? toks.slice(j + 1) : [];
  ({ subcommand, rest } = expandCommandAlias(subcommand, rest, globals));
  return { globals, subcommand, rest };
}

/** Extract the inline script from `sh -c <script>` (incl. bundled `-lc`). */
export function shellPayload(toks: string[]): string | null {
  for (let i = 1; i < toks.length; i++) {
    const a = toks[i];
    if (a === "-c" || a === "--command") return toks[i + 1] ?? null;
    if (a === "--") return toks[i + 1] ?? null;
    if (/^-[a-zA-Z]+$/.test(a)) {
      if (a.includes("c")) return toks[i + 1] ?? null;
      continue;
    }
    return null;
  }
  return null;
}


/**
 * True only for a real `--dry-run` flag. Skips option values (`-m`, `-F`,
 * `-t`, `-C`, `-c` and their long forms, attached `-mfoo` and clustered
 * `-am` included) and stops at `--`, so `-m "--dry-run"` and pathspecs are
 * not mistaken for the flag.
 */
function isDryRun(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") break;
    if (a === "--dry-run" || a.startsWith("--dry-run=")) return true;
    if (a.startsWith("--")) {
      const name = a.split("=")[0];
      if (!a.includes("=") && COMMIT_LONG_WITH_VALUE.has(name)) i++;
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      if (COMMIT_SHORT_WITH_VALUE.has(a)) {
        i++;
        continue;
      }
      if (/^-[mFtCc][\s\S]*$/.test(a) && a.length > 2) continue; // attached -mfoo
      if (/^-[a-zA-Z]+$/.test(a) && /[mFtCc]$/.test(a)) {
        i++; // clustered -am "msg"
        continue;
      }
      continue;
    }
  }
  return false;
}

export interface CommitSite {
  /** Working directory the commit would run in. */
  cwd: string;
  /** git global flags to reuse for the branch lookup. */
  globals: string[];
  /**
   * Set when the commit's repo target cannot be resolved statically: a
   * `GIT_*` env value, or the `cd`/`pushd` destination this site sits
   * under (e.g. contains `$`/backtick/glob). The handler blocks
   * fail-closed on these: a wrong path would make the branch lookup error
   * out, and the old behavior then allowed the commit.
   */
  unresolvedTarget?: string;
  /**
   * For `git push` sites: the single refspec's source side, i.e. the commit the
   * push actually sends. `HEAD` when the push has no refspec (pushes the
   * current branch) or lists several, because then the shape is not statically
   * known.
   */
  source?: string;
  /**
   * For `git push` sites: the remote side of the single refspec, i.e. the ref
   * the push writes to (`feature:main` → `main`, bare `feature` → `feature`).
   * `PUSH_DESTINATION_UNKNOWN` when the push has no refspec (it writes the
   * current branch under its own name) or lists several — the runtime
   * resolver fills that in. Kept as written on the command line; a leading
   * `+` is stripped but `refs/heads/` is not.
   */
  destination?: string;
  /**
   * For `git push` sites with no refspec at all (`git push`,
   * `git push origin`): the push writes the current branch under its own
   * name, so the remote side is the runtime HEAD branch. Absent/false when
   * the push lists refspecs — an unknown `destination` then means several
   * branches, which no single lookup can name.
   */
  barePush?: boolean;
  /**
   * `VAR=value` assignments that prefixed this command segment (e.g.
   * `PI_PR_SIZE_EXCEPTION="why" git push`). The repo-gates handler honors
   * these over the pi process env, matching shell semantics.
   */
  env?: Record<string, string>;
}

/**
 * Expand a leading `~/` the way the shell would. `execGit` runs git via
 * argv (no shell), so an unexpanded `~` would fail the branch lookup and
 * wrongly allow the commit.
 */
function expandTilde(val: string): string {
  if (!val.startsWith("~/") && val !== "~") return val;
  const home = homeDir();
  return home ? home + val.slice(1) : val;
}

/** Convert `GIT_DIR` et al. into `git --git-dir=` style globals. */
function envToGlobals(env: Record<string, string>): { globals: string[]; unresolved?: string } {
  const globals: string[] = [];
  for (const key of GIT_TARGET_ENV) {
    const val = env[key];
    if (!val) continue;
    if (isUnresolvableTarget(val)) return { globals, unresolved: `${key}=${val}` };
    // git honors GIT_COMMON_DIR (it re-points the shared objects/refs) but
    // offers no global-flag spelling for it, so the branch lookup cannot be
    // re-targeted to match. `--common-dir` is not a git option (the lookup
    // errored out and the old code then allowed the commit); fail closed.
    if (key === "GIT_COMMON_DIR") return { globals, unresolved: `${key}=${val}` };
    const expanded = expandTilde(val);
    if (key === "GIT_DIR") globals.push(`--git-dir=${expanded}`);
    else if (key === "GIT_WORK_TREE") globals.push(`--work-tree=${expanded}`);
    else if (key === "GIT_NAMESPACE") globals.push(`--namespace=${expanded}`);
  }
  return { globals };
}

/**
 * Cwd state threaded through a command: the best statically-resolved path,
 * plus a fail-closed marker when the last `cd`/`pushd` destination cannot
 * be resolved statically (`$VAR`, `$(...)`, glob). Shared with
 * git-branch-move-guard, which threads the same state to its branch lookup.
 */
export { applyCd, type CwdState };

/**
 * Find every non-dry-run `git commit` in a command, tracking `cd`/`pushd`/
 * `popd` so the branch is looked up in the repo the commit actually targets.
 * Recurses into `sh -c` payloads, `eval` payloads, and `$(...)`/backtick
 * inner commands; `$(...)`/subshell inner text also becomes its own segment
 * via splitting. Comments (`# …`) are stripped per segment.
 */
export function findCommitSites(command: string, sessionCwd: string): CommitSite[] {
  return findGitCallSites(command, { path: sessionCwd }, (git) => git.subcommand === "commit" && !isDryRun(git.rest));
}

/**
 * Push dry-run / delete / whole-repo refspecs push nothing measurable against
 * HEAD, so they are skipped. `-n`/`--dry-run` create no ref update; `-d`/
 * `--delete` and `:dst`/`+:dst` refspecs remove one; `--tags`/`--all`/
 * `--mirror` push refs that are not the current branch. Matched as whole
 * tokens only; a refspec with a non-empty source (`src:dst`, `+src:dst`)
 * still pushes content and is measured.
 */
const PUSH_SKIP_TOKENS = new Set(["--dry-run", "-n", "--delete", "-d", "--tags", "--all", "--mirror"]);

/** Push options that consume the next argv entry as their value. */
const PUSH_OPTS_WITH_VALUE = new Set(["-o", "--push-option", "--receive-pack", "--exec", "--repo"]);

function isPushSkippable(rest: string[]): boolean {
  for (const a of rest) {
    if (a === "--") break;
    if (PUSH_SKIP_TOKENS.has(a)) return true;
    // `:dst` / `+:dst` deletes the remote ref without naming a source.
    const refspec = a.startsWith("+") ? a.slice(1) : a;
    if (refspec.startsWith(":")) return true;
  }
  return false;
}

/**
 * The refspec arguments of a `git push`, with the remote name/URL and every
 * option (and its value) removed. `--` ends option parsing.
 *
 * The remote is normally the first positional argument (`git push origin
 * main`). A `--repo` option names the remote instead (`git push --repo=<url>
 * main`), so with `--repo` every positional argument is a refspec.
 */
function pushRefspecs(rest: string[]): string[] {
  const refspecs: string[] = [];
  let sawRemote = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") break;
    if (arg.startsWith("-")) {
      if (arg === "--repo") {
        // The option names the remote; its value is not a refspec.
        sawRemote = true;
        i++;
        continue;
      }
      if (arg.startsWith("--repo=")) {
        sawRemote = true;
        continue;
      }
      if (PUSH_OPTS_WITH_VALUE.has(arg)) i++;
      continue;
    }
    if (!sawRemote) {
      sawRemote = true; // remote name or URL
      continue;
    }
    refspecs.push(arg);
  }
  return refspecs;
}

/** Strips one leading force `+` from a refspec. */
function stripForce(refspec: string): string {
  return refspec.startsWith("+") ? refspec.slice(1) : refspec;
}

/**
 * The commit a `git push` sends: the source side of its one refspec. `HEAD`
 * when the push has no refspec (pushes the current branch) or lists several.
 */
export function pushSourceRef(rest: string[]): string {
  const refspecs = pushRefspecs(rest);
  if (refspecs.length !== 1) return "HEAD";
  const refspec = stripForce(refspecs[0]);
  const colon = refspec.indexOf(":");
  const source = colon === -1 ? refspec : refspec.slice(0, colon);
  return source.length > 0 ? source : "HEAD";
}

/**
 * Marker for a push whose remote side is not statically known: no refspec, or
 * several. `?` is not a valid git ref character, so it cannot collide with a
 * real branch; the runtime resolver replaces it.
 */
export const PUSH_DESTINATION_UNKNOWN = "?";

/**
 * The remote side of a `git push` refspec: what the push writes to. `?` when
 * the shape is not statically known (see `PUSH_DESTINATION_UNKNOWN`).
 */
export function pushDestinationRef(rest: string[]): string {
  const refspecs = pushRefspecs(rest);
  if (refspecs.length !== 1) return PUSH_DESTINATION_UNKNOWN;
  const refspec = stripForce(refspecs[0]);
  const colon = refspec.indexOf(":");
  const destination = colon === -1 ? refspec : refspec.slice(colon + 1);
  return destination.length > 0 ? destination : PUSH_DESTINATION_UNKNOWN;
}

/**
 * Find every `git push` site in a command line, with the working directory and
 * git globals needed to judge the repository it targets. Mirrors
 * `findCommitSites`: same cwd tracking, subshell scoping, prefix unwrapping
 * and fail-closed unresolved-target reporting.
 */
export function findPushSites(command: string, sessionCwd: string): CommitSite[] {
  return findGitCallSites(command, { path: sessionCwd }, (git) => git.subcommand === "push" && !isPushSkippable(git.rest));
}

function findGitCallSites(command: string, start: CwdState, accept: (git: GitCall) => boolean): CommitSite[] {
  return findGitCallSitesIn(command, start, accept);
}

function findGitCallSitesIn(command: string, start: CwdState, accept: (git: GitCall) => boolean): CommitSite[] {
  const sites: CommitSite[] = [];
  let cur: CwdState = { ...start };
  const stack: CwdState[] = [];

  const scan = (cmd: string): void => {
    // A subshell's `cd` must not leak into the parent segment stream.
    const saved = cur;
    for (const site of findGitCallSitesIn(cmd, cur, accept)) sites.push(site);
    cur = saved;
  };

  for (const seg of splitSegments(command)) {
    // Subshell scope: `(cd /x && git push)` leaves the parent cwd alone.
    if (seg === "(") {
      stack.push(cur);
      continue;
    }
    if (seg === ")") {
      if (stack.length > 0) cur = stack.pop() as CwdState;
      continue;
    }
    for (const inner of extractInnerCommands(seg)) scan(inner);
    const { rest: stripped, scans, env } = unwrapPrefixes(splitTokens(seg));
    for (const payload of scans) scan(payload);
    if (stripped.length === 0) continue;
    const head = base(stripped[0]);
    if (head === "cd" || head === "pushd" || head === "popd") {
      cur = applyCd(stripped, cur);
      continue;
    }
    if (SHELLS.has(head)) {
      const payload = shellPayload(stripped);
      if (payload !== null) scan(payload);
      continue;
    }
    const git = parseGitCall(stripped);
    if (!git || !accept(git)) continue;
    const target = envToGlobals(env);
    const unresolved = target.unresolved ?? cur.unresolved;
    const site: CommitSite = { cwd: cur.path, globals: [...git.globals, ...target.globals] };
    if (unresolved) site.unresolvedTarget = unresolved;
    if (Object.keys(env).length > 0) site.env = env;
    if (git.subcommand === "push") {
      site.source = pushSourceRef(git.rest);
      site.destination = pushDestinationRef(git.rest);
      site.barePush = pushRefspecs(git.rest).length === 0;
    }
    sites.push(site);
  }
  return sites;
}

/** Map a checkout target to a protected branch, or null. */
function normalizeBranch(name: string): string | null {
  if (protectedBranches.has(name)) return name;
  if (name.startsWith("refs/heads/")) {
    const short = name.slice("refs/heads/".length);
    if (protectedBranches.has(short)) return short;
  }
  return null;
}

/**
 * Extract the branch name from attached forms: `-bmain` (shorts listed in
 * `attachedShorts`) and `--opt=main`. Returns `{ name }` on a hit,
 * `{ skip: true }` for flags that never carry a name, and null for unknown
 * shorts like `-qm` (handled by the generic short-cluster skip below).
 */
function attachedCheckoutName(
  a: string,
  attachedShorts: ReadonlySet<string>,
  attachedLongs: ReadonlySet<string>,
): { name: string } | { skip: true } | null {
  if (a.startsWith("--")) {
    const eq = a.indexOf("=");
    if (eq === -1) return { skip: true };
    const name = a.slice(2, eq);
    return attachedLongs.has(name) ? { name: a.slice(eq + 1) } : { skip: true };
  }
  const flag = a.slice(0, 2);
  if (!attachedShorts.has(flag)) return null;
  return { name: a.slice(2) };
}

/** How a checkout/switch changes the checked-out branch. */
interface CheckoutOutcome {
  /** Normalized protected-branch name, or null for a resolvable target. */
  protectedBranch: string | null;
  /**
   * Set when the command switches branches but the target cannot be
   * resolved statically (`checkout -`, `checkout "$X"`, `@{-1}`).
   * Callers must fail closed on these.
   */
  unresolvedLabel?: string;
}

/**
 * How a checkout/switch changes the checked-out branch, or null when it
 * switches nothing (path checkout `--`, flags only). Distinguishes a
 * resolvable non-protected target (which clears a pending switch) from an
 * unresolvable one (fail closed) and from "no switch at all" (pending
 * state unchanged). Handles attached values (`-bmain`, `--orphan=main`)
 * as well as separate ones (`-b main`); unknown short clusters (`-qm`)
 * are skipped, not names.
 */
function checkoutTarget(rest: string[]): CheckoutOutcome | null {
  if (rest.includes("--")) return null;
  const takesName = new Set(["-b", "-B", "--branch", "--orphan", "-c", "--create", "-C", "--force-create"]);
  const takesAttachedName = new Set(["-b", "-B", "-c", "-C"]);
  const takesAttachedNameLong = new Set(["branch", "orphan", "create", "force-create"]);
  // A name the shell would expand (`$X`, `$(...)`, glob) or a HEAD/reflog
  // selector (`@`, `@~1`, and `@{-1}` which arrives as `@` because `{`/`}`
  // split segments) names no concrete branch here.
  const outcome = (name: string): CheckoutOutcome =>
    isUnresolvableTarget(name) || name.startsWith("@")
      ? { protectedBranch: null, unresolvedLabel: name }
      : { protectedBranch: normalizeBranch(name) };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "-") return { protectedBranch: null, unresolvedLabel: "previous branch (-)" };
    if (takesName.has(a)) {
      const name = rest[i + 1];
      if (name === undefined) return null;
      return outcome(name);
    }
    if (a.startsWith("-") && a !== "-") {
      const attached = attachedCheckoutName(a, takesAttachedName, takesAttachedNameLong);
      if (attached === null) continue; // unknown cluster (-qm): skip the flag
      if ("skip" in attached) continue;
      if (attached.name !== "") return outcome(attached.name);
      continue;
    }
    return outcome(a);
  }
  return null;
}

/** A checkout-then-commit hit: the branch it lands on, and why. */
export interface CheckoutThenCommitBlock {
  /** Label for the branch the commit would land on. */
  branch: string;
  /** True when the name could not be resolved, so "protected" is unproven. */
  unresolvable: boolean;
}

/**
 * Protected branch (or unresolvable branch) checked out and then committed
 * in one command, if any. Closes the `git checkout main && git commit`
 * TOCTOU: the branch lookup below would otherwise see the pre-command
 * branch. A later checkout that resolves to a non-protected branch clears
 * the pending switch; a later checkout that switches nothing (path
 * checkout) keeps it, and one whose name cannot be resolved fails closed.
 */
export function protectedCheckoutThenCommit(command: string): CheckoutThenCommitBlock | null {
  let pending: CheckoutThenCommitBlock | null = null;
  const check = (cmd: string): CheckoutThenCommitBlock | null => {
    const stack: Array<CheckoutThenCommitBlock | null> = [];
    for (const seg of splitSegments(cmd)) {
      // A checkout inside `(...)` never affects the parent shell.
      if (seg === "(") {
        stack.push(pending);
        continue;
      }
      if (seg === ")") {
        if (stack.length > 0) pending = stack.pop() as CheckoutThenCommitBlock | null;
        continue;
      }
      for (const inner of extractInnerCommands(seg)) {
        // A `$(...)` and backtick substitution runs in a subshell, so a
        // checkout inside it cannot change the parent shell's HEAD. The
        // recursion must not see — or clear — the parent's pending branch:
        // `git checkout main && echo $(git checkout feature) && git commit`
        // leaves the parent on `main`, and the commit is the same protected
        // write it would have been without the substitution.
        const parentPending = pending;
        const hit = check(inner);
        pending = parentPending;
        if (hit) return hit;
      }
      const { rest: stripped, scans } = unwrapPrefixes(splitTokens(seg));
      for (const payload of scans) {
        const hit = check(payload);
        if (hit) return hit;
      }
      if (stripped.length === 0) continue;
      if (SHELLS.has(base(stripped[0]))) {
        const payload = shellPayload(stripped);
        if (payload !== null) {
          const hit = check(payload);
          if (hit) return hit;
        }
        continue;
      }
      const git = parseGitCall(stripped);
      if (!git || git.subcommand === null) continue;
      if (git.subcommand === "checkout" || git.subcommand === "switch") {
        const outcome = checkoutTarget(git.rest);
        // No switch (path checkout, flags only): HEAD stays where the
        // pending switch (if any) left it, so keep the pending state.
        if (outcome === null) continue;
        if (outcome.unresolvedLabel !== undefined) {
          pending = { branch: outcome.unresolvedLabel, unresolvable: true };
        } else if (outcome.protectedBranch !== null) {
          pending = { branch: outcome.protectedBranch, unresolvable: false };
        } else {
          pending = null;
        }
      } else if (git.subcommand === "commit") {
        if (!isDryRun(git.rest) && pending) return pending;
      }
    }
    return null;
  };
  return check(command);
}

export default function protectGitBranches(
  pi: ExtensionAPI,
  // Git runner, injectable for the same reason as the branch guard's: `execGit`
  // shells out itself with the repository-local environment scrubbed (issue
  // #49), so a test can no longer intercept it through `pi.exec`. Without this
  // the refusal-recipe tests could not drive the handler at all.
  runGit: GitCommandRunner = execGit,
) {
  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;

    const command = event.input.command;
    if (!command.trim()) return;

    const switched = protectedCheckoutThenCommit(command);
    if (switched) {
      const what = switched.unresolvable
        ? `Command switches to a branch it cannot resolve ("${switched.branch}") and then commits.`
        : `Command switches to protected branch "${switched.branch}" and then commits.`;
      // Name the branch the checkout is on, not "main": the protected set
      // is main, master, release and production.
      const keep = switched.unresolvable
        ? "Keep this checkout on its current branch"
        : `Keep this checkout on ${switched.branch}`;
      // The recipe's paths are relative to the repository the command
      // ran in. An unresolved *branch* name (`git checkout "$BRANCH"`) says
      // nothing about which repository that is, so the wording names the
      // root it already knows rather than claiming the command did not
      // identify one.
      const where = "run from the repository root";
      return {
        block: true,
        reason:
          `${what} ${keep} and work in an isolated worktree under .worktrees/ ` +
          `instead of checking out a branch here (${where}): ` +
          genericWorktreeRecipe(),
      };
    }

    for (const site of findCommitSites(command, ctx.cwd)) {
      if (site.unresolvedTarget) {
        return {
          block: true,
          reason:
            `Commit targets an unresolvable repo ("${site.unresolvedTarget}"). ` +
            `Keep this checkout on its current branch and work in an isolated worktree under .worktrees/ ` +
            `instead of checking out a branch here (run it from the root of the repository that owns the commit, ` +
            `which this command does not identify): ` +
            genericWorktreeRecipe(),
        };
      }
      // Reuse the command's own git globals so `-C`/`--git-dir` targets
      // are judged by the repo they point at, not the session cwd.
      // Passed as argv (no shell), so this cannot reintroduce injection.
      const result = await runGit({ cwd: site.cwd }, [
        ...site.globals,
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]);
      if (result.code !== 0) continue;
      const branch = result.stdout.trim();
      if (branch && protectedBranches.has(branch)) {
        return {
          block: true,
          reason:
            `Committing directly to protected branch "${branch}" is not allowed. ` +
            `Keep this checkout on ${branch} and work in an isolated worktree under .worktrees/ ` +
            `instead of checking out a branch here (run from the repository root): ` +
            genericWorktreeRecipe(),
        };
      }
    }
    return;
  });
}

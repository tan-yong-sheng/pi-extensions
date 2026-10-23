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
 * this file's `splitSegments`/`splitTokens` and the refusal posture.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execGit, isBashToolCall } from "./lib/bash-tool-call.ts";
import { genericWorktreeRecipe } from "./lib/worktree-recipe.ts";
import { isAbsolute, resolve } from "node:path";

const protectedBranches = new Set([
  "main",
  "master",
  "release",
  "production",
]);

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
 * `eval` runs its arguments joined as a shell fragment, so rescan the
 * joined payload. `SLOT_WRAPPERS` (`flock <lockfile> cmd`,
 * `taskset <mask> cmd`) similarly wrap a full inner command.
 */
function expandPrefixes(toks: string[]): { tokens: string[] } | { scan: string } | null {
  const head = base(toks[0]);
  if (head === "eval") {
    return toks.length > 1 ? { scan: toks.slice(1).join(" ") } : null;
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
function unwrapPrefixes(toks: string[]): { rest: string[]; scans: string[]; env: Record<string, string> } {
  let cur = toks;
  const scans: string[] = [];
  let merged: Record<string, string> = {};
  for (;;) {
    const { rest, env } = stripPrefixes(cur);
    merged = { ...merged, ...env };
    if (rest.length === 0) return { rest, scans, env: merged };
    const expanded = expandPrefixes(rest);
    if (!expanded) return { rest, scans, env: merged };
    if ("scan" in expanded) {
      scans.push(expanded.scan);
      return { rest: [], scans, env: merged };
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

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "fish"]);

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

/**
 * Split a command line on shell separators, respecting quotes.
 * `(` and `)` are emitted as marker segments so callers can scope
 * subshell state (`cd`, checkout-then-commit) with a stack. `{`, `}`,
 * and backticks are plain separators: brace groups share the shell.
 * Note: `$(...)` inside double quotes is NOT split here — it is extracted
 * separately by `extractInnerCommands`, since single-quoted `$()` must not
 * expand while double-quoted `$()` must.
 */
export function splitSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  const push = () => {
    const s = cur.trim();
    if (s) out.push(s);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      push();
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      push();
      out.push(ch);
      continue;
    }
    if (
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "\n" ||
      ch === "{" ||
      ch === "}" ||
      ch === "`"
    ) {
      push();
      continue;
    }
    cur += ch;
  }
  push();
  return out;
}

/**
 * Split one segment on whitespace, respecting quotes and backslashes.
 * Empty quoted strings (`cd ""`) are preserved as empty-string tokens
 * so callers can distinguish "no argument" (bare `cd` → $HOME) from
 * "empty argument" (`cd ""` → fails, cwd unchanged).
 */
export function splitTokens(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  // True once any token char (including an empty quoted pair) is seen, so
  // `""` yields one empty-string token instead of vanishing.
  let inToken = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      inToken = true;
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < segment.length) cur += segment[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      inToken = true;
      cur += segment[++i];
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        out.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    inToken = true;
    cur += ch;
  }
  if (inToken) out.push(cur);
  return out;
}

/**
 * Strip a `#` comment from one segment. `#` starts a comment only at the
 * start of a word (start of segment or after space/tab); quoted `#` is
 * literal. The comment runs to the end of the segment (`\n` already splits).
 */
function stripShellComment(seg: string): string {
  let quote: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || seg[i - 1] === " " || seg[i - 1] === "\t")) {
      return seg.slice(0, i).trimEnd();
    }
  }
  return seg;
}

function base(cmd: string): string {
  const b = cmd.split("/").pop() ?? cmd;
  return b.endsWith(".exe") ? b.slice(0, -4) : b;
}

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

interface GitCall {
  globals: string[];
  subcommand: string | null;
  rest: string[];
}

/**
 * `alias.<name>=<body>` pairs from the call's own `-c` globals. Only the
 * separate-value `-c NAME=VALUE` spelling exists: git rejects `-calias.x=y`
 * (unknown option) and has no `--config` long form. git also refuses
 * aliases that shadow real commands, so a body may never replace `commit`
 * itself.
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

/**
 * Real git subcommand names an in-command alias can never replace: git
 * ignores an alias that shadows a builtin and runs the builtin instead
 * (so `git -c alias.status=commit status` still runs `status`). Best-effort
 * porcelain-plus-common-plumbing list; a missing obscure name degrades to
 * expanding an alias git would ignore — a false block, never a bypass.
 */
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
 * Expand in-command `-c alias.name=body` definitions (git runs the alias
 * body in place of the subcommand, so `git -c alias.ci=commit ci` IS a
 * commit). Shared with git-branch-move-guard so both guards see the same
 * subcommand. Expansion is one-name-at-a-time with a seen set, so alias
 * cycles stop instead of looping. Names git would never alias-expand
 * (real builtins) are left alone; `!`-prefixed shell bodies and aliases
 * not defined in the command line are a documented ceiling.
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
    // `!`-prefixed bodies run in a shell: not statically expandable.
    if (body[0].startsWith("!")) break;
    rest = [...body.slice(1), ...rest];
    subcommand = body[0];
  }
  return { subcommand, rest };
}

/**
 * Parse `git [globals] <subcommand> [args]`. Null when not a git call.
 * Expands in-command `-c alias.X=...` definitions (git runs the alias body
 * in place of the subcommand, so `git -c alias.ci=commit ci` IS a commit).
 * Expansion is one-name-at-a-time with a seen set, so alias cycles stop
 * instead of looping. `!`-prefixed shell bodies and aliases not defined in
 * the command line are a documented ceiling and are not expanded.
 */
function parseGitCall(toks: string[]): GitCall | null {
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
function shellPayload(toks: string[]): string | null {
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

/** Capture `(...)` starting after `$(`, returning inner text and end index. */
function captureParen(seg: string, start: number): { text: string; end: number } | null {
  let depth = 1;
  let quote: string | null = null;
  for (let j = start; j < seg.length; j++) {
    const ch = seg[j];
    if (quote) {
      if (ch === "\\" && j + 1 < seg.length) {
        j++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "\\" && j + 1 < seg.length) {
      j++;
      continue;
    }
    if (ch === "$" && seg[j + 1] === "(") {
      depth++;
      j++;
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth === 0) return { text: seg.slice(start, j), end: j + 1 };
      continue;
    }
  }
  return null;
}

/**
 * Inner commands from `$(...)` and backticks. Found unquoted AND inside
 * double quotes (both execute); single-quoted forms are literal and ignored.
 * `$((...))` arithmetic and `${...}` expansion are not commands. Shared with
 * git-branch-move-guard, which scans the same inner commands for moves.
 */
export function extractInnerCommands(seg: string): string[] {
  const inners: string[] = [];
  let quote: string | null = null;
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < seg.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      if (ch === "`") {
        const end = seg.indexOf("`", i + 1);
        if (end === -1) {
          i++;
          continue;
        }
        inners.push(seg.slice(i + 1, end));
        i = end + 1;
        continue;
      }
      if (ch === "$" && seg[i + 1] === "(") {
        if (seg[i + 2] === "(") {
          i += 3;
          continue;
        }
        const cap = captureParen(seg, i + 2);
        if (cap) {
          inners.push(cap.text);
          i = cap.end;
          continue;
        }
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let buf = "";
      let found = false;
      while (j < seg.length) {
        if (seg[j] === "\\" && j + 1 < seg.length) {
          buf += seg[j + 1];
          j += 2;
          continue;
        }
        if (seg[j] === "`") {
          found = true;
          break;
        }
        buf += seg[j];
        j++;
      }
      if (found) {
        inners.push(buf);
        i = j + 1;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "$" && seg[i + 1] === "(") {
      if (seg[i + 2] === "(") {
        i += 3;
        continue;
      }
      const cap = captureParen(seg, i + 2);
      if (cap) {
        inners.push(cap.text);
        i = cap.end;
        continue;
      }
      i += 2;
      continue;
    }
    i++;
  }
  return inners;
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
}

/** Values we cannot resolve statically → fail closed. */
function isUnresolvableTarget(val: string): boolean {
  if (!val) return false;
  return val.includes("$") || val.includes("`") || val.includes("*") || val.includes("?");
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

function homeDir(): string | null {
  return process.env.HOME || process.env.USERPROFILE || null;
}

/**
 * Cwd state threaded through a command: the best statically-resolved path,
 * plus a fail-closed marker when the last `cd`/`pushd` destination cannot
 * be resolved statically (`$VAR`, `$(...)`, glob). Shared with
 * git-branch-move-guard, which threads the same state to its branch lookup.
 */
export interface CwdState {
  path: string;
  unresolved?: string;
  /** `pushd`-pushed directories, newest last. `popd` restores from it;
   * an empty stack on `popd` (or a `+N` rotation, which reorders entries
   * we never saw pushed) marks the cwd unresolved — fail closed. */
  stack?: string[];
}

/**
 * Resolve `cd`/`pushd`/`popd` to a new cwd, skipping options (`-L`/`-P`/`-e`,
 * `--`, `pushd +N`). Bare `cd` → `$HOME`; `cd -` / bare `pushd` (previous
 * dir / stack rotation) are unknowable — the cwd is left unchanged, a
 * documented ceiling. A destination the shell would expand (`$VAR`,
 * `$(...)`, glob) cannot be resolved here; guessing a path makes the
 * branch lookup error out and (with the old fail-open lookup) allowed the
 * commit, so the destination is marked unresolved and commit sites under
 * it fail closed. A no-op cd (`cd ""`, which fails in a real shell)
 * preserves the previous marker: the cwd did not change.
 * `pushd <dir>` pushes the current path and cds; `popd` restores the
 * newest pushed entry, or marks unresolved when the stack is empty or a
 * `+N` rotation reorders entries the scanner never saw pushed.
 */
export function applyCd(toks: string[], cur: CwdState): CwdState {
  const cmd = base(toks[0]);
  const isPushd = cmd === "pushd";
  const isPopd = cmd === "popd";
  const stack = cur.stack === undefined ? [] : [...cur.stack];
  if (isPopd) {
    // `popd [+N] [dir]`: any argument form reorders or names entries the
    // scanner may never have seen pushed — unknowable, fail closed. Bare
    // `popd` restores the newest pushed entry, or fails closed on an
    // empty stack (it would pop the real shell's stack, which we lack).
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
    return { path: cur.path, unresolved: `pushd rotation`, stack };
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
    // the result is relative to the unexpanded `$X`, not the recorded
    // path — keep the marker so sites under it fail closed. Only an
    // absolute destination (or `~`, which anchors at $HOME) re-establishes
    // a known cwd.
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
 * Find every non-dry-run `git commit` in a command, tracking `cd`/`pushd`/
 * `popd` so the branch is looked up in the repo the commit actually targets.
 * Recurses into `sh -c` payloads, `eval` payloads, and `$(...)`/backtick
 * inner commands; `$(...)`/subshell inner text also becomes its own segment
 * via splitting. Comments (`# …`) are stripped per segment.
 */
export function findCommitSites(command: string, sessionCwd: string): CommitSite[] {
  return findCommitSitesIn(command, { path: sessionCwd });
}

function findCommitSitesIn(command: string, start: CwdState): CommitSite[] {
  const sites: CommitSite[] = [];
  let cur: CwdState = { ...start };
  const stack: CwdState[] = [];

  const scan = (cmd: string): void => {
    // A subshell's `cd` must not leak into the parent segment stream.
    const saved = cur;
    for (const site of findCommitSitesIn(cmd, cur)) sites.push(site);
    cur = saved;
  };

  for (const raw of splitSegments(command)) {
    // Subshell scope: `(cd /x && git commit)` leaves the parent cwd alone.
    if (raw === "(") {
      stack.push(cur);
      continue;
    }
    if (raw === ")") {
      if (stack.length > 0) cur = stack.pop() as CwdState;
      continue;
    }
    const seg = stripShellComment(raw);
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
    if (!git || git.subcommand !== "commit" || isDryRun(git.rest)) continue;
    const target = envToGlobals(env);
    const unresolved = target.unresolved ?? cur.unresolved;
    const site: CommitSite = { cwd: cur.path, globals: [...git.globals, ...target.globals] };
    if (unresolved) site.unresolvedTarget = unresolved;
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
    for (const raw of splitSegments(cmd)) {
      // A checkout inside `(...)` never affects the parent shell.
      if (raw === "(") {
        stack.push(pending);
        continue;
      }
      if (raw === ")") {
        if (stack.length > 0) pending = stack.pop() as CheckoutThenCommitBlock | null;
        continue;
      }
      const seg = stripShellComment(raw);
      for (const inner of extractInnerCommands(seg)) {
        const hit = check(inner);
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

export default function protectGitBranches(pi: ExtensionAPI) {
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
      return {
        block: true,
        reason:
          `${what} ${keep} and work in an isolated worktree under .worktrees/ ` +
          `instead of checking out a branch here (run from the repository root): ` +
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
            `instead of checking out a branch here (run from the repository root): ` +
            genericWorktreeRecipe(),
        };
      }
      // Reuse the command's own git globals so `-C`/`--git-dir` targets
      // are judged by the repo they point at, not the session cwd.
      // Passed as argv (no shell), so this cannot reintroduce injection.
      const result = await execGit({ cwd: site.cwd }, [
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

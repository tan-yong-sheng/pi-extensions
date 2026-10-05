import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execGit, isBashToolCall } from "./lib/bash-tool-call.ts";
import { resolve } from "node:path";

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
 * (`sh script.sh`, `./deploy.sh`). A repo-local `pre-commit` hook remains
 * the actual enforcement; this guard is best-effort UX that raises the cost
 * of accidental (and casual intentional) bypass.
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

/** Parse `git [globals] <subcommand> [args]`. Null when not a git call. */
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
  return {
    globals,
    subcommand: j < toks.length ? toks[j] : null,
    rest: j < toks.length ? toks.slice(j + 1) : [],
  };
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
 * `$((...))` arithmetic and `${...}` expansion are not commands.
 */
function extractInnerCommands(seg: string): string[] {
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
   * Set when `GIT_DIR`/`GIT_WORK_TREE`/… cannot be resolved (e.g. contains
   * `$`/backtick/glob). The handler blocks fail-closed on these.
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
    const expanded = expandTilde(val);
    if (key === "GIT_DIR") globals.push(`--git-dir=${expanded}`);
    else if (key === "GIT_WORK_TREE") globals.push(`--work-tree=${expanded}`);
    else if (key === "GIT_COMMON_DIR") globals.push(`--common-dir=${expanded}`);
    else if (key === "GIT_NAMESPACE") globals.push(`--namespace=${expanded}`);
  }
  return { globals };
}

function homeDir(): string | null {
  return process.env.HOME || process.env.USERPROFILE || null;
}

/**
 * Resolve `cd`/`pushd` to a new cwd, skipping options (`-L`/`-P`/`-e`,
 * `--`, `pushd +N`). Bare `cd` → `$HOME`; `cd -` / bare `pushd` (previous
 * dir / stack rotation) are unknowable — the cwd is left unchanged, a
 * documented ceiling.
 */
function applyCd(toks: string[], cur: string): string {
  const isPushd = base(toks[0]) === "pushd";
  let i = 1;
  while (i < toks.length) {
    const a = toks[i];
    if (a === "--") {
      i++;
      break;
    }
    if (isPushd && /^\+[0-9]+$/.test(a)) {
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
  // No argument (bare `cd`) → $HOME. An empty *quoted* argument (`cd ""`)
  // fails in a real shell and leaves cwd unchanged — not $HOME.
  if (dest === undefined) {
    if (!isPushd) {
      const home = homeDir();
      if (home) return home;
    }
    return cur;
  }
  if (dest === "" || dest === "-") return cur;
  if (dest.startsWith("~")) {
    const home = homeDir();
    if (home && (dest === "~" || dest.startsWith("~/"))) {
      return resolve(home, dest.slice(dest.startsWith("~/") ? 2 : 1));
    }
    return cur;
  }
  return resolve(cur, dest);
}

/**
 * Find every non-dry-run `git commit` in a command, tracking `cd`/`pushd`
 * so the branch is looked up in the repo the commit actually targets.
 * Recurses into `sh -c` payloads, `eval` payloads, and `$(...)`/backtick
 * inner commands; `$(...)`/subshell inner text also becomes its own segment
 * via splitting. Comments (`# …`) are stripped per segment.
 */
export function findCommitSites(command: string, sessionCwd: string): CommitSite[] {
  const sites: CommitSite[] = [];
  let cur = sessionCwd;
  const stack: string[] = [];

  const scan = (cmd: string): void => {
    // A subshell's `cd` must not leak into the parent segment stream.
    const saved = cur;
    for (const site of findCommitSites(cmd, cur)) sites.push(site);
    cur = saved;
  };

  for (const raw of splitSegments(command)) {
    // Subshell scope: `(cd /x && git commit)` leaves the parent cwd alone.
    if (raw === "(") {
      stack.push(cur);
      continue;
    }
    if (raw === ")") {
      if (stack.length > 0) cur = stack.pop() as string;
      continue;
    }
    const seg = stripShellComment(raw);
    for (const inner of extractInnerCommands(seg)) scan(inner);
    const { rest: stripped, scans, env } = unwrapPrefixes(splitTokens(seg));
    for (const payload of scans) scan(payload);
    if (stripped.length === 0) continue;
    const head = base(stripped[0]);
    if (head === "cd" || head === "pushd") {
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
    if (target.unresolved) {
      sites.push({ cwd: cur, globals: [...git.globals, ...target.globals], unresolvedTarget: target.unresolved });
      continue;
    }
    sites.push({ cwd: cur, globals: [...git.globals, ...target.globals] });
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

/**
 * Name of the protected branch a checkout/switch targets, or null.
 * Returns a label for `checkout -` (previous branch, unknown) so callers
 * fail closed; path-checkout forms (`--`, patch mode) never switch.
 * Handles attached values (`-bmain`, `--orphan=main`) as well as separate
 * ones (`-b main`); unknown short clusters (`-qm`) are skipped, not names.
 */
function checkoutTarget(rest: string[]): string | null {
  if (rest.includes("--")) return null;
  const takesName = new Set(["-b", "-B", "--branch", "--orphan", "-c", "--create", "-C", "--force-create"]);
  const takesAttachedName = new Set(["-b", "-B", "-c", "-C"]);
  const takesAttachedNameLong = new Set(["branch", "orphan", "create", "force-create"]);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "-") return "previous branch (-)";
    if (takesName.has(a)) {
      const name = rest[i + 1];
      if (name === undefined) return null;
      return normalizeBranch(name);
    }
    if (a.startsWith("-") && a !== "-") {
      const attached = attachedCheckoutName(a, takesAttachedName, takesAttachedNameLong);
      if (attached === null) continue; // unknown cluster (-qm): skip the flag
      if ("skip" in attached) continue;
      if (attached.name !== "") return normalizeBranch(attached.name);
      continue;
    }
    return normalizeBranch(a);
  }
  return null;
}

/**
 * Protected branch checked out and then committed in one command, if any.
 * Closes the `git checkout main && git commit` TOCTOU: the branch lookup
 * below would otherwise see the pre-command branch.
 */
export function protectedCheckoutThenCommit(command: string): string | null {
  let pending: string | null = null;
  const check = (cmd: string): string | null => {
    const stack: Array<string | null> = [];
    for (const raw of splitSegments(cmd)) {
      // A checkout inside `(...)` never affects the parent shell.
      if (raw === "(") {
        stack.push(pending);
        continue;
      }
      if (raw === ")") {
        if (stack.length > 0) pending = stack.pop() as string | null;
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
        pending = checkoutTarget(git.rest) ?? pending;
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
      return {
        block: true,
        reason: `Command switches to protected branch "${switched}" and then commits. Keep this checkout on main and work in an isolated worktree (git worktree add -b <branch> <path>) instead of checking out a branch here.`,
      };
    }

    for (const site of findCommitSites(command, ctx.cwd)) {
      if (site.unresolvedTarget) {
        return {
          block: true,
          reason: `Commit targets an unresolvable repo ("${site.unresolvedTarget}"). Keep this checkout on main and work in an isolated worktree (git worktree add -b <branch> <path>) instead of checking out a branch here.`,
        };
      }
      // Reuse the command's own git globals so `-C`/`--git-dir` targets
      // are judged by the repo they point at, not the session cwd.
      // Passed as argv (no shell), so this cannot reintroduce injection.
      const result = await execGit(pi, { cwd: site.cwd }, [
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
          reason: `Committing directly to protected branch "${branch}" is not allowed. Keep this checkout on main and work in an isolated worktree (git worktree add -b <branch> <path>) instead of checking out a branch here.`,
        };
      }
    }
    return;
  });
}

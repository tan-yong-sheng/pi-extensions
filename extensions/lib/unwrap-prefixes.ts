// lib/unwrap-prefixes.ts — shared shell prefix unwrapping.
//
// Drops env assignments, wrapper prefixes (sudo/env/flock/taskset/rtk/
// eval), and shell keywords so command parsers see the real command.
// Used by the trunk guard, pr-merge-guard and dcg-guard; kept in lib/
// so single-file adapters only need the lib/ siblings they already use.

import { base } from "./shell-command-name.ts";
import { expandRtk } from "./rtk-command.ts";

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

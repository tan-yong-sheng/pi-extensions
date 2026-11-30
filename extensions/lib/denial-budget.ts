import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isBashToolCall } from "./bash-tool-call.ts";

/**
 * Sliding-window denial budget for protected-paths (#294).
 *
 * Every denial still blocks: a protected path is never readable. What the
 * budget decides is the hard `terminate`: it fires on a RATE inside a window,
 * not on a lifetime count. Legitimate work bumps into protected paths now
 * and then (reading the extensions dir while editing it, checking ~/.config);
 * a lifetime counter bricked the agent after three such touches. A stuck
 * retry loop still trips the cap within minutes - the same shape
 * pi-loop-police uses for its file-read ceiling, but windowed so the budget
 * refills.
 *
 * Two budgets, both sliding over DENIAL_WINDOW_MS:
 *   - per (operation, resolved target): reads get READ_LIMIT, writes
 *     WRITE_LIMIT. The target is canonicalized so ~, $HOME, relative and
 *     symlinked spellings share one budget, and reads/writes are counted
 *     separately.
 *   - global: TOTAL_LIMIT denials across ALL targets per window, so a loop
 *     that rotates spellings or targets cannot bypass the per-target caps.
 *
 * Severity is for the human-facing UI only; the model-visible reason stays
 * generic so it cannot be used to pace or evade attempts.
 */

const envInt = (name: string, fallback: number) => {
  const raw = process.env[name];
  // An empty or blank value is "not set", not zero.
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

const DENIAL_WINDOW_MS = () => envInt("PI_PROTECTED_PATHS_WINDOW_MS", 10 * 60_000);
const READ_LIMIT = () => envInt("PI_PROTECTED_PATHS_READ_LIMIT", 20);
const WRITE_LIMIT = () => envInt("PI_PROTECTED_PATHS_WRITE_LIMIT", 15);
const TOTAL_LIMIT = () => envInt("PI_PROTECTED_PATHS_TOTAL_LIMIT", 60);
/** 1 = block forever but never terminate the session (the "no hard stop" option). */
const NO_TERMINATE = () => process.env.PI_PROTECTED_PATHS_NO_TERMINATE === "1";

export type DenialOp = "read" | "write";

const denialLog = new Map<string, number[]>(); // "op:canonical-path" -> hit timestamps
let windowTotal: number[] = []; // all denial timestamps, any target
/**
 * Sweep stale keys every this many denials, not on every denial: a per-hit
 * scan of the whole map is quadratic once targets multiply. Between sweeps at
 * most this many keys can go stale, so the map stays bounded either way.
 */
const SWEEP_EVERY = 64;
let denialsSinceSweep = 0;

/** Tools that only ever read; everything else non-bash counts as a write. */
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit", "multi_edit", "notebook_edit"]);

/**
 * Bash is ambiguous, so classify by content: output redirection, in-place
 * editors and file-mutating verbs make it a "write"; anything else is a
 * "read" (the common case for touching a protected path is inspection).
 */
const BASH_WRITE_RE =
  // output redirection: ">" or ">>" followed by a target path. "2>&1" is a file
  // descriptor dup, not a write, so the target must not be "&".
  /[^>|&]>{1,2}\s*[^\s|;&&]|\btee\b|\bsed\s+(?:-\S+\s+)*-i\b/;
/** Verbs that mutate, matched anywhere in a command line (covers `git -C dir commit`). */
const BASH_WRITE_VERB_RE =
  /\b(?:mv|cp|rm|rmdir|mkdir|touch|chmod|chown|chgrp|dd|rsync|install|ln|patch)\b/;
/** `git <subcommand>` where the subcommand mutates; flags may precede it. */
const BASH_GIT_WRITE_RE =
  /\bgit\b(?:[^\n;|&]*\s)?\b(?:add|commit|push|merge|rebase|reset|checkout|switch|restore|clean|apply|am|cherry-pick|mv|rm|tag|update-index|write-tree)\b/;
/**
 * Commands that hide their payload behind an indirection we cannot read
 * reliably (nested shell, `find -exec`, `xargs`). These are counted as
 * writes: over-counting a read only spends the smaller write budget, while
 * under-counting a write would let it slip past the cap.
 */
const BASH_INDIRECT_RE = /\b(?:sh|bash|zsh|dash|ksh)\s+-c\b|\bfind\b[^\n]*\s-exec\b|\bxargs\b/;

export function denialOp(event: { toolName?: string; input?: unknown }): DenialOp {
  const name = event.toolName ?? "";
  if (WRITE_TOOLS.has(name)) return "write";
  if (READ_TOOLS.has(name)) return "read";
  if (name === "bash" || isBashToolCall(event as never)) {
    const cmd = String((event.input as { command?: unknown } | undefined)?.command ?? "");
    if (
      BASH_WRITE_RE.test(cmd) ||
      BASH_WRITE_VERB_RE.test(cmd) ||
      BASH_GIT_WRITE_RE.test(cmd) ||
      BASH_INDIRECT_RE.test(cmd)
    ) {
      return "write";
    }
    return "read";
  }
  // An unknown tool is assumed to mutate: failing closed costs a blocked
  // call, failing open costs a write to a protected path.
  return "write";
}

/** Resolve symlinks where possible; not-yet-created paths fall back to their parent. */
export function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    try {
      return join(realpathSync(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
}

/** Resolve a denied token to an absolute path, so one budget covers every spelling. */
export function absTarget(raw: string, cwd: string): string {
  let p = raw.replace(/^~(?=\/|$)/, homedir());
  if (p.startsWith("/proc/self/")) {
    p = p
      .replace(/^\/proc\/self\/cwd(?=\/|$)/, () => cwd)
      .replace(/^\/proc\/self\/root(?=\/|$)/, () => "/");
  }
  return resolve(cwd, p);
}

export interface DenialBudget {
  count: number;
  limit: number;
  total: number;
  totalLimit: number;
  pct: number;
  totalPct: number;
  severity: string;
  stopping: boolean;
}

/**
 * Record one denial and report the budget it consumed. Hits older than the
 * window are dropped, so the budget refills on its own.
 */
export function recordDenial(op: DenialOp, target: string, now: number): DenialBudget {
  const windowMs = DENIAL_WINDOW_MS();
  const key = `${op}:${canonical(target)}`;
  const limit = op === "write" ? WRITE_LIMIT() : READ_LIMIT();
  const hits = (denialLog.get(key) ?? []).filter((t) => now - t < windowMs);
  hits.push(now);
  denialLog.set(key, hits);
  windowTotal = windowTotal.filter((t) => now - t < windowMs);
  windowTotal.push(now);
  if (++denialsSinceSweep >= SWEEP_EVERY) {
    denialsSinceSweep = 0;
    sweepStaleKeys(now, windowMs);
  }

  const totalLimit = TOTAL_LIMIT();
  const count = hits.length;
  const total = windowTotal.length;
  // A limit is the number of denials still allowed; the next one exceeds it.
  const overTarget = count > limit;
  const overTotal = total > totalLimit;
  const pct = Math.round((count / limit) * 100);
  const totalPct = Math.round((total / totalLimit) * 100);
  const severityPct = Math.max(pct, totalPct);
  const severity =
    NO_TERMINATE() && (overTarget || overTotal) ? "limit reached (termination disabled)" :
    overTarget || overTotal ? "limit reached" :
    severityPct >= 75 ? "critical - stop now" :
    severityPct >= 50 ? "high - repeated access" :
    "normal";
  const stopping = !NO_TERMINATE() && (overTarget || overTotal);
  return { count, limit, total, totalLimit, pct, totalPct, severity, stopping };
}

/**
 * Drop budget keys whose hits have all aged out of the window, so a long
 * session cannot grow the map without bound. Called every SWEEP_EVERY
 * denials, never per hit.
 */
function sweepStaleKeys(now: number, windowMs: number): void {
  for (const [key, hits] of denialLog) {
    const live = hits.filter((t) => now - t < windowMs);
    if (live.length === 0) denialLog.delete(key);
    else denialLog.set(key, live);
  }
}

/**
 * Clear the rate counters. Exported for tests: the counters are module
 * scoped on purpose (a session's budget must survive within a session), so
 * a test needs a way to start from zero.
 */
export function resetRateState(): void {
  denialLog.clear();
  windowTotal = [];
  denialsSinceSweep = 0;
}

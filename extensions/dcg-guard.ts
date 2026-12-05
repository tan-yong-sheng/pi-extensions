// dcg-guard.ts — block destructive shell commands with dcg
// https://github.com/Dicklesworthstone/destructive_command_guard
//
// Vendored from the recipe in dcg's docs/pi-integration.md. dcg ships no Pi
// installer (its `dcg install` targets OMP and other agents, not Pi), so this
// file is copied by hand and maintained here. Fixes to the *rules* go to dcg;
// fixes to this adapter go to this repo.
import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { findBinaryDependency } from "./lib/binary-deps.ts";
import { DcgClient } from "./lib/dcg-client.ts";
import { boundedText, plainText } from "./lib/output-limits.ts";
import {
	resolveExecutable,
	resolveOnPath,
	isRunnable,
	isWindowsRunnable,
	windowsExecutablePath,
} from "./lib/resolve-bin.ts";
import { dcgInput } from "./lib/dcg-input.ts";

/** How long a failed lookup is trusted before resolving again, in ms. */
const MISS_RETRY_MS = 60_000;

/** The dcg check normally takes under 100 ms; never wait forever on spawn. */
const DCG_SPAWN_TIMEOUT_MS = 5_000;

/** A robot verdict is small; reject output that grows past the JSON-RPC cap. */
const MAX_DCG_STDOUT_BYTES = 1 << 20;

/** How long a killed child gets to exit before it is killed outright, in ms. */
const DCG_KILL_GRACE_MS = 500;

/** The declared dependency, so the override name has one definition. */
const DCG = findBinaryDependency("dcg");
const DCG_ENV_VAR = DCG?.envVar ?? "DCG_BIN";
const DCG_NAME = DCG?.name ?? "dcg";

/**
 * Resolve an explicit `DCG_BIN` override the way `spawn` would.
 *
 * The override may be a path (absolute or relative to the cwd) or a bare
 * command name. A path is used only if it is runnable; a bare name is looked
 * up on PATH, because that is what `spawn` does with it. Anything else - a
 * mistyped path, or a name that is on no PATH entry - resolves to null, so
 * the caller falls through to the normal lookup instead of handing `spawn` a
 * binary that cannot run.
 *
 * On Windows `isRunnable` proves only that a file exists (see its doc), and
 * `spawn` resolves a bare name through PATHEXT and appends `.exe` to a path
 * with no extension, so the result must also be something Windows would run.
 *
 * `platform` is injected so the Windows rule is testable on any host.
 */
export function resolveOverride(override: string, platform: string = process.platform): string | null {
  // Whether the override names a path or a command name is a platform
  // question: on Windows a backslash separates path parts and `C:dcg.exe` is
  // a drive-relative path, while on POSIX a backslash is an ordinary
  // character that can appear in a command name.
  const windows = platform === "win32";
  const isPath = windows
    ? override.includes("/") || override.includes("\\") || /^[A-Za-z]:/.test(override)
    : override.includes("/");
  if (isPath) return runnablePath(override, windows);
  // Keep searching past a candidate Windows cannot run: a `.cmd` earlier on
  // PATH must not hide the `.exe` behind it, or the guard fails open.
  const found = resolveOnPath({
    names: override,
    accept: windows ? (path) => isWindowsRunnable(path) : undefined,
  });
  return found === null ? null : runnablePath(found, windows);
}

/**
 * The override, if the platform can actually run the file it names.
 *
 * On Windows the file is completed the way `CreateProcess` completes it; on
 * POSIX the executable bit is the whole question.
 */
function runnablePath(path: string, windows: boolean): string | null {
  return windows ? windowsExecutablePath(path) : isRunnable(path) ? path : null;
}

/**
 * Resolve dcg with a short negative cache so a missing binary does not cause a
 * synchronous PATH lookup on every bash call. An explicit `DCG_BIN` wins, but
 * only when it actually resolves: a typo in the environment variable must fall
 * through to PATH rather than hand the guard an unrunnable path. The injected
 * clock, resolver and override reader keep the retry window directly testable.
 */
export function createDcgBinResolver(
  resolve: typeof resolveExecutable = resolveExecutable,
  now: () => number = Date.now,
  readOverride: () => string | undefined = () => process.env[DCG_ENV_VAR],
  resolveOverridePath: (override: string) => string | null = resolveOverride,
): () => string {
  let resolvedBin: string | null = null;
  let missedAt = 0;
  let overrideMissed: { key: string; at: number } | null = null;

  return () => {
    const override = readOverride()?.trim();
    // An override that cannot be resolved is treated as absent. Returning it
    // verbatim would make `spawn` fail with ENOENT, the decision would
    // settle as UNAVAILABLE, and the guard would fail open - so one typo
    // in an environment variable would turn a hard deny into a silent
    // allow. The guard is meant to fail open when dcg is NOT INSTALLED;
    // a mistyped path is a different mistake and must not disable the gate.
    if (override) {
      // Only a miss is cached. A positive result must not outlive its binary:
      // `spawn` would then fail, the decision would settle as UNAVAILABLE and
      // the guard would grant the command. A miss, though, costs a `which`
      // spawn (four `where.exe` on Windows), so repeating it on every bash
      // call is wasteful - it gets the same brief window a missing dcg gets.
      const currentTime = now();
      const missed = overrideMissed;
      if (missed === null || missed.key !== override || currentTime - missed.at >= MISS_RETRY_MS) {
        const found = resolveOverridePath(override);
        overrideMissed = found === null ? { key: override, at: currentTime } : null;
        if (found !== null) return found;
      }
    }
    if (resolvedBin !== null) return resolvedBin;
    // A miss is cached briefly rather than forever: `resolveExecutable` ends in
    // a synchronous PATH lookup, and the guard asks for the binary twice per
    // bash call, so re-resolving every time would block the event loop on a
    // machine without dcg. The window is short enough that installing dcg
    // mid-session is picked up.
    const currentTime = now();
    if (missedAt !== 0 && currentTime - missedAt < MISS_RETRY_MS) return DCG_NAME;
    const found = resolve({ names: DCG_NAME });
    if (found === null) {
      missedAt = currentTime;
      return DCG_NAME;
    }
    resolvedBin = found;
    return found;
  };
}

const dcgBin = createDcgBinResolver();

/** dcg's reason reaches the model, so it is bounded like any other notice. */
const MAX_REASON_CHARS = 1200;

/** Longest rule id kept: it is an identifier, not prose. */
const MAX_RULE_ID_CHARS = 120;

/** The denial text shown to the model: the reason, its rule id, and a bound. */
function denialReason(reason: string, ruleId?: string | null): string {
  const cleanId = ruleId ? plainText(ruleId) : "";
  const id = cleanId ? boundedText(cleanId, MAX_RULE_ID_CHARS, "dcg rule id") : "";
  const suffix = id ? ` [${id}]` : "";
  // Reserve room for the id so the complete model-visible denial stays within
  // the reason limit, even when both inputs are long or hostile.
  // The reason is dcg's own text and can carry escape bytes; the id already
  // goes through plainText, and the reason must too before it is bounded.
  const bounded = boundedText(plainText(reason), MAX_REASON_CHARS - suffix.length, "dcg reason");
  return `${bounded}${suffix}`;
}

type Decision = { deny: boolean; reason: string };

// Fail open when dcg itself cannot run (not installed, fd exhaustion, ...),
// so a broken install never wedges Pi. Flip this to fail closed instead.
const UNAVAILABLE: Decision = { deny: false, reason: "" };

/**
 * True when dcg's denial is a parse failure, not a destructive-command match.
 * dcg misreads some heredocs as PowerShell and answers exit 1 with "A visible
 * PowerShell alias/executable block script has syntax that dcg cannot safely
 * segment". That is a guard limitation: dcg found no dangerous command, it
 * just could not read the line. Blocking on it stopped legitimate
 * `git commit -F - <<'EOF'` and `gh pr create --body-file` work (30-day trace).
 * A real deny names a rule_id and its reason never contains this phrase.
 */
export function isDcgSegmentFailure(reason: string): boolean {
  return /cannot safely segment/i.test(reason);
}

/**
 * The warm dcg server.
 *
 * dcg compiles 101 enabled regex packs on every process start (~95 ms of the
 * ~96 ms a `dcg --robot test` call costs). Keeping one `dcg mcp-server`
 * alive for the session moves that cost to a one-time ~29 ms startup and
 * answers each question in ~0.9 ms.
 *
 * The server is the PRIMARY path. `dcgDecision` (the spawn path) is the
 * FALLBACK, used when the server cannot be started or has died. Both paths
 * run the same rule engine with the same dialect, so they reach the same
 * verdict; `dcg-guard.test.ts` holds that equivalence in place.
 */
let server: DcgClient | null = null;
let serverBin: string | null = null;

/** The server for the current `DCG_BIN`, replaced when that value changes. */
function dcgServer(): DcgClient {
  const bin = dcgBin();
  if (server && serverBin !== bin) {
    server.stop();
    server = null;
  }
  if (!server) {
    server = new DcgClient({ bin });
    serverBin = bin;
  }
  return server;
}

/**
 * Ask the warm server. Returns null when the server could not answer, which
 * is the caller's signal to fall back to the spawn path.
 */
async function dcgDecisionFromServer(command: string): Promise<Decision | null> {
  // Hold the instance: a concurrent call can replace `server` while this one
  // is waiting, and the failure path must not stop the replacement.
  const instance = dcgServer();
  try {
    const verdict = await instance.check(command, "posix");
    if (verdict.allowed) return { deny: false, reason: "" };
    const reason = verdict.reason ?? "Blocked by dcg (destructive command).";
    // A parse failure is not evidence of a destructive command; fail open.
    if (isDcgSegmentFailure(reason)) return UNAVAILABLE;
    return { deny: true, reason: denialReason(reason, verdict.ruleId) };
  } catch {
    // The server is unreachable or misbehaving. Drop it so the next call
    // rebuilds it, and let the caller fall back.
    instance.stop();
    if (server === instance) server = null;
    return null;
  }
}

function dcgDecision(command: string): Promise<Decision> {
  return new Promise((resolve) => {
    // Resolve exactly once: "error" and "close" can both fire, and a
    // synchronous spawn failure must not race a later event.
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const settle = (decision: Decision) => {
      if (settled) return;
      settled = true;
      if (timeout !== null) {
        clearTimeout(timeout);
        timeout = null;
      }
      resolve(decision);
    };

    // Pi runs on Bun, and Bun's spawn() differs from Node in two ways that
    // matter here: a failed posix_spawn (ENOENT, ENFILE, EAGAIN, ...) is
    // thrown synchronously from spawn() rather than delivered as an "error"
    // event, and when the stdio pipes cannot be set up the returned child can
    // have no `stdout` at all. Handle both, or the extension crashes and the
    // host aborts the tool call instead of failing open.
    let child: ChildProcess;
    try {
      child = spawn(dcgBin(), ["--robot", "test", "--dialect", "posix", command], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      settle(UNAVAILABLE);
      return;
    }

    let stdout = "";
    let stdoutBytes = 0;
    // Kill the child, then make sure it is gone. A SIGTERM the child ignores
    // would leave it running with its stdout pipe open, so the escalation
    // matters: without it a wedged checker survives every call and leaks.
    const killChild = () => {
      try {
        child.kill();
      } catch {
        // A process that exited at the boundary is already stopped.
      }
      const forceKill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The child is gone; nothing to escalate.
        }
      }, DCG_KILL_GRACE_MS);
      forceKill.unref?.();
      child.once("close", () => clearTimeout(forceKill));
    };

    timeout = setTimeout(() => {
      settle(UNAVAILABLE);
      killChild();
    }, DCG_SPAWN_TIMEOUT_MS);

    // Decode across chunk boundaries: Buffer#toString() on each chunk turns a
    // multi-byte character split by the pipe into replacement characters, and
    // the denial reason is parsed out of this text.
    child.stdout?.setEncoding("utf8");

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      // Count UTF-8 bytes, not characters: one character can be several bytes,
      // and counting characters would let the cap trip late.
      const bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, "utf8");
      if (stdoutBytes + bytes > MAX_DCG_STDOUT_BYTES) {
        settle(UNAVAILABLE);
        killChild();
        return;
      }
      stdoutBytes += bytes;
      stdout += chunk.toString();
    });

    child.on("error", () => settle(UNAVAILABLE));

    child.on("close", (code) => {
      if (settled) return;
      if (code === 1) {
        // Denied. dcg reports a verdict through its exit code: 1 is "denied",
        // 0 is "allowed", and anything else is an error it wants us to ignore.
        // The robot-mode JSON on stdout only carries the *explanation*, so a
        // payload we cannot parse must not turn a deny into an allow: that
        // would run a command dcg rejected. Fail open applies to a missing or
        // broken *measurement*, and here the exit code is the measurement.
        let reason = "Blocked by dcg (destructive command).";
        let ruleId: string | null = null;
        try {
          const parsed = JSON.parse(stdout) as { reason?: unknown; rule_id?: unknown } | null;
          if (typeof parsed?.reason === "string") reason = parsed.reason;
          // A parse failure is not evidence of a destructive command; fail open.
          if (isDcgSegmentFailure(reason)) {
            settle(UNAVAILABLE);
            return;
          }
          if (typeof parsed?.rule_id === "string") ruleId = parsed.rule_id;
        } catch {
          // Keep the default reason and still deny: see the note above.
        }
        settle({ deny: true, reason: denialReason(reason, ruleId) });
      } else {
        // 0 = allowed; >=3 = dcg error -> fail open.
        settle(UNAVAILABLE);
      }
    });
  });
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (!isBashToolCall(event)) return;
    const command = event.input.command;
    if (!command.trim()) return;

    let decision: Decision;
    try {
      // The warm server first; the spawn path when it cannot answer.
      // Both see the same rewritten command: the rtk wrappers are
      // unwrapped before dcg judges anything.
      const rewritten = dcgInput(command);
      decision =
        (await dcgDecisionFromServer(rewritten)) ?? (await dcgDecision(rewritten));
    } catch {
      // Anything unexpected inside the guard is a guard failure, not a
      // reason to abort the tool call.
      decision = UNAVAILABLE;
    }
    if (decision.deny) {
      return { block: true, reason: decision.reason };
    }
  });

  // The server is a child process. Tear it down when the session ends so it
  // does not outlive Pi.
  pi.on("session_shutdown", () => {
    server?.stop();
    server = null;
  });
}

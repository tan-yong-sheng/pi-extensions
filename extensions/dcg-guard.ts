// dcg-guard.ts — block destructive shell commands with dcg
// https://github.com/Dicklesworthstone/destructive_command_guard
//
// Vendored from the recipe in dcg's docs/pi-integration.md. dcg ships no Pi
// installer (its `dcg install` targets OMP and other agents, not Pi), so this
// file is copied by hand and maintained here. Fixes to the *rules* go to dcg;
// fixes to this adapter go to this repo.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { basename, extname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { findBinaryDependency } from "./lib/binary-deps.ts";
import { DcgClient } from "./lib/dcg-client.ts";
import { boundedText, plainText } from "./lib/output-limits.ts";
import { resolveExecutable, resolveOnPath, isRunnable } from "./lib/resolve-bin.ts";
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
 * Whether a file name carries an extension Windows runs.
 *
 * `PATHEXT` lists the script and command types the shell executes, so a
 * `.exe` file runs and a `.txt` file does not.
 *
 * Batch files (`.bat`, `.cmd`) are excluded on purpose: the guard spawns
 * without a shell, and Windows cannot launch a batch file that way - it
 * needs `cmd.exe`. Selecting one would fail to spawn and the guard would
 * fail open, so a batch file is not something this guard can run.
 */
export function hasRunnableExtension(extension: string, pathext?: string): boolean {
  const suffix = extension.toLowerCase();
  if (suffix === "") return false;
  if (suffix === ".bat" || suffix === ".cmd") return false;
  const list = (pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(suffix);
}

/**
 * Whether a file is a PE image, the format Windows executables use.
 *
 * The DOS header starts with `MZ`, but that alone proves nothing: every DOS
 * executable carries it too. The PE signature `PE\0\0` sits at the offset the
 * header's `e_lfanew` field names, so both have to be checked.
 */
export function isPeImage(header: Buffer): boolean {
  if (header.length < 0x40) return false;
  if (header[0] !== 0x4d || header[1] !== 0x5a) return false;
  const peOffset = header.readUInt32LE(0x3c);
  if (peOffset + 4 > header.length) return false;
  return (
    header[peOffset] === 0x50 &&
    header[peOffset + 1] === 0x45 &&
    header[peOffset + 2] === 0x00 &&
    header[peOffset + 3] === 0x00
  );
}

/**
 * Whether Windows would run this file.
 *
 * `isRunnable` proves only that a file exists there (Node's `X_OK` is a no-op
 * on Windows), while `spawn` needs something it can execute: a PE binary, or
 * a script type the shell runs. A plain data file would pass the existence
 * check and then fail to launch, so the file has to be checked further.
 */
function isWindowsRunnable(path: string): boolean {
  if (hasRunnableExtension(extname(basename(path)))) return true;
  // A PE binary runs whatever its extension is, so check the header.
  try {
    const handle = openSync(path, "r");
    try {
      const header = Buffer.alloc(0x200);
      const read = readSync(handle, header, 0, header.length, 0);
      return isPeImage(header.subarray(0, read));
    } finally {
      closeSync(handle);
    }
  } catch {
    return false;
  }
}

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
 * `spawn` resolves a bare name through PATHEXT, so the resolved path must
 * also be something Windows would run.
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
  if (isPath) {
    if (!isRunnable(override)) return null;
    if (windows && !isWindowsRunnable(override)) return null;
    return override;
  }
  const found = resolveOnPath({ names: override });
  if (found === null) return null;
  if (windows && !isWindowsRunnable(found)) return null;
  return found;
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
  let overrideMemo: { key: string; value: string | null; at: number } | null = null;

  return () => {
    const override = readOverride()?.trim();
    // An override that cannot be resolved is treated as absent. Returning it
    // verbatim would make `spawn` fail with ENOENT, the decision would
    // settle as UNAVAILABLE, and the guard would fail open - so one typo
    // in an environment variable would turn a hard deny into a silent
    // allow. The guard is meant to fail open when dcg is NOT INSTALLED;
    // a mistyped path is a different mistake and must not disable the gate.
    if (override) {
      // Memoised per override string: a PATH lookup that finds nothing ends
      // in a `which` spawn, and the guard asks for the binary twice per bash
      // call. A changed override is re-resolved, and a miss is retried after
      // the same window a missing dcg gets, so an override that becomes
      // valid later is picked up.
      const currentTime = now();
      const memo = overrideMemo;
      if (memo !== null && memo.key === override && memo.value !== null) return memo.value;
      if (memo === null || memo.key !== override || currentTime - memo.at >= MISS_RETRY_MS) {
        overrideMemo = { key: override, value: resolveOverridePath(override), at: currentTime };
        if (overrideMemo.value !== null) return overrideMemo.value;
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

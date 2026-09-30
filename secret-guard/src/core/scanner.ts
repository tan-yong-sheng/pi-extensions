/** Spawns betterleaks stdin. SDK-free: the caller injects the binary path. */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import type { ScanResult } from "./types.js";

export const DEFAULT_CONFIDENCE: ConfidenceThreshold = "low";

export type ConfidenceThreshold = "low" | "medium" | "high";

/** Base args; confidence is appended per scan. */
const BASE_SCAN_ARGS = [
  "stdin",
  "--no-banner",
  "--log-level",
  "fatal",
  "--timeout",
  "20",
  "--ignore-gitleaks-allow",
] as const;

export function scanArgs(
  confidence: ConfidenceThreshold = DEFAULT_CONFIDENCE,
): string[] {
  if (confidence === "low") return [...BASE_SCAN_ARGS];
  return [...BASE_SCAN_ARGS, "--confidence", confidence];
}

/**
 * Everything the scanner child needs, and nothing else. An allowlist rather than a
 * denylist of known secret names: a blocklist always misses one, and this also makes
 * the "gitleaks config is not respected" rule structural instead of remembered — a
 * stray BETTERLEAKS_CONFIG or GITLEAKS_CONFIG in the environment cannot reach the
 * child, so it cannot weaken or disable detection.
 *
 * Anything omitted here that betterleaks turns out to need shows up as a scan failure,
 * which is `unavailable` and therefore fail-closed in the TUI. Add the variable, do
 * not fall back to passing the parent environment.
 */
const SCANNER_ENV_KEYS = [
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
] as const;

export function scanEnv(): NodeJS.ProcessEnv {
  const home = homedir();
  const extra = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    `${home}/go/bin`,
    `${home}/.local/bin`,
  ];
  const existing = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => entry.length > 0);
  const env: NodeJS.ProcessEnv = {
    PATH: [...extra, ...existing].join(delimiter),
  };
  for (const key of SCANNER_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function scannerCwd(): string {
  return process.platform === "win32"
    ? process.env.SystemRoot ?? "C:\\"
    : "/";
}

/** Exit 0 is clean, 1 is a leak; anything else is unavailable and the caller picks fail-open/closed. */
export function scan(
  text: string,
  opts: {
    bin: string | null;
    signal?: AbortSignal;
    confidence?: ConfidenceThreshold;
  },
): Promise<ScanResult> {
  const { bin, signal, confidence } = opts;
  if (!bin) return Promise.resolve({ clean: false, unavailable: true });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (clean: boolean, unavailable?: boolean) => {
      if (settled) return;
      settled = true;
      resolve(unavailable ? { clean: false, unavailable: true } : { clean });
    };

    if (signal?.aborted) {
      finish(false, true);
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, scanArgs(confidence), {
        cwd: scannerCwd(),
        env: scanEnv(),
        signal,
        stdio: ["pipe", "ignore", "ignore"],
      });
    } catch {
      finish(false, true);
      return;
    }

    child.on("error", () => finish(false, true));
    // stdio[0] is "pipe", so stdin is non-null in practice; guard anyway so a
    // platform that hands back null degrades to "unavailable" instead of throwing.
    // The child is already spawned at this point, so it must be killed on the
    // way out — the close handler below is not yet attached to reap it, and a
    // scanner with no writable stdin can otherwise block and leak a process.
    const stdin = child.stdin;
    if (!stdin) {
      child.kill();
      finish(false, true);
      return;
    }
    child.on("close", (code, closeSignal) => {
      if (closeSignal !== null) {
        finish(false, true);
        return;
      }
      // Non-0/1 codes are scanner failures, not confirmed leaks.
      if (code === 0) finish(true);
      else if (code === 1) finish(false);
      else finish(false, true);
    });
    stdin.on("error", () => {
      child.kill();
      finish(false, true);
    });
    stdin.end(text);
  });
}

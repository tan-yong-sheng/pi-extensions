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

const CONFIG_ENV_KEYS = [
  "BETTERLEAKS_CONFIG",
  "GITLEAKS_CONFIG",
  "BETTERLEAKS_CONFIG_TOML",
  "GITLEAKS_CONFIG_TOML",
] as const;

function scanEnv(): NodeJS.ProcessEnv {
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
    ...process.env,
    PATH: [...extra, ...existing].join(delimiter),
  };
  for (const key of CONFIG_ENV_KEYS) delete env[key];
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
    child.stdin.on("error", () => {
      child.kill();
      finish(false, true);
    });
    child.stdin.end(text);
  });
}

import { execFile } from "node:child_process";

// ---------------------------------------------------------------------------
// gh invocation (injectable for tests)
// ---------------------------------------------------------------------------

export interface GhResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export type GhRunner = (args: string[], cwd: string | undefined) => Promise<GhResult>;

let cachedGhPath: string | undefined;

/**
 * Resolve the gh binary. Prefer PATH (which honors sandbox shims and user
 * installs) over a hard-coded path; PI_PR_GUARD_GH overrides for tests.
 * We deliberately do NOT use resolveExecutable here: it can pin a system
 * path (e.g. /usr/bin/gh) that the sandbox denies, bypassing the PATH shim
 * that actually works.
 */
function ghPath(): string {
  if (cachedGhPath === undefined) {
    cachedGhPath = process.env.PI_PR_GUARD_GH ?? "gh";
  }
  return cachedGhPath;
}

/** Default gh runner: execFile with a timeout, no shell. */
export const defaultRunGh: GhRunner = (args, cwd) =>
  new Promise<GhResult>((resolve) => {
    execFile(
      ghPath(),
      args,
      { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === "number" ? error.code : null;
          resolve({ ok: false, code, stdout: String(stdout ?? ""), stderr: String(stderr ?? error.message) });
        } else {
          resolve({ ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        }
      },
    );
  });


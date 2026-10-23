import { spawn } from "node:child_process";
import type { ExecResult } from "@earendil-works/pi-coding-agent";

/**
 * The environment a git child gets.
 *
 * Every variable `git rev-parse --local-env-vars` reports is local to a
 * repository, and outranks both `cwd` and `-C`. In a process that inherited one
 * — a git hook, a wrapper script, an editor integration — every git call would
 * otherwise operate on the repository the variable names instead of the one it
 * was pointed at. `GIT_DIR` is the sharp edge: with it set, `git -C <tmpdir>`
 * still resolves the repository it names.
 *
 * The list is git 2.43's answer, taken whole rather than filtered to the names
 * that look dangerous. The version is where the snapshot came from, not a
 * contract: a snapshot can fall behind git, so `git-env.test.ts` asks the
 * installed git for the same list and fails when the two differ. Upgrading git
 * then surfaces a missing entry as a failing test rather than as a silently
 * retargeted call.
 *
 * Deliberately not scrubbed from `process.env` itself: this process inherited
 * those variables for a reason, and another consumer may rely on them. Only the
 * child sees the narrowed environment.
 */
export const LOCAL_REPO_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
] as const;

// Env vars to prevent git/SSH from prompting for credentials (which hangs the
// caller). GIT_TERMINAL_PROMPT=0 stops /dev/tty prompts, GIT_ASKPASS='' disables
// GUI askpass, stdin is ignored by every caller.
const GIT_NO_PROMPT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
};

/** The environment a git child gets: no-prompt hardening applied, local-repository
 * variables removed. Exported so a test can assert the exact environment rather
 * than inferring it from git's behaviour. */
export function gitChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_NO_PROMPT_ENV };
  for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
  return env;
}

export interface GitRunOptions {
  signal?: AbortSignal;
  timeout?: number;
}

/**
 * Run git in `cwd` with `gitChildEnv()`.
 *
 * The SDK's `exec` takes no `env` option, so a call through it inherits the
 * ambient environment — which is exactly the retargeting this module exists to
 * prevent. Spawning directly is the only way to hand git the narrowed
 * environment, so every git call in this repo goes through here or through
 * `runGit` in the task orchestrator, which adds its own hardening flags.
 */
export function runGitIn(cwd: string, args: string[], options: GitRunOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const proc = spawn("git", args, {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: gitChildEnv(),
    });
    let stdout = "";
    let stderr = "";
    let killed = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const kill = (): void => {
      if (killed) return;
      killed = true;
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (!proc.killed) proc.kill("SIGKILL");
      }, 5_000);
    };

    const done = (code: number): void => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
      resolve({ stdout, stderr, code, killed });
    };

    if (options.signal) {
      if (options.signal.aborted) kill();
      else options.signal.addEventListener("abort", kill, { once: true });
    }
    if (options.timeout && options.timeout > 0) timer = setTimeout(kill, options.timeout);

    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    // A spawn failure (missing git, or a cwd that is not there) arrives here
    // rather than as an exit code.
    proc.on("error", () => done(1));
    proc.on("close", (code) => done(code ?? 0));
  });
}

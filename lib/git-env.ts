import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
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
 * prevent. Spawning directly is the only way to hand a child the narrowed
 * environment, so every git call in this repo goes through here, through
 * `runIn`, or through `runGit` in the task orchestrator, which adds its own
 * hardening flags.
 */
export function runGitIn(cwd: string, args: string[], options: GitRunOptions = {}): Promise<ExecResult> {
  return runIn("git", cwd, args, options);
}

/**
 * Run any command in `cwd` with `gitChildEnv()`.
 *
 * Separate from `runGitIn` for the one caller that is not git itself but still
 * reads a repository through it: `pr-size-guard.ts` runs `gh`, which shells out
 * to git and is retargeted by the same inherited variable. Same environment, same
 * never-throw contract.
 */
export function runIn(
  command: string,
  cwd: string,
  args: string[],
  options: GitRunOptions = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const fail = (): void => resolve({ stdout: "", stderr: "", code: 1, killed: false });

    let proc: ChildProcessByStdio<null, Readable, Readable>;
    try {
      proc = spawn(command, args, {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: gitChildEnv(),
      });
    } catch {
      // `spawn` throws synchronously for a bad `cwd` that is not ENOENT —
      // ENOTDIR for a path that names a file, for instance. Every caller treats
      // a non-zero code as "no answer" and none of them catch, so the failure has
      // to become a result here. A `tool_call` handler that rejects blocks the
      // operator's command. Only a missing executable arrives as an event.
      fail();
      return;
    }

    let stdout = "";
    let stderr = "";
    let killed = false;
    let finished = false;
    let exited = false;
    let exitCode: number | null = null;
    let signalled = false;
    let stdoutEnded = false;
    let stderrEnded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let escalate: ReturnType<typeof setTimeout> | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;

    const kill = (): void => {
      if (killed) return;
      killed = true;
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already gone; `close` will settle the promise.
      }
      // Deliberately not `if (!proc.killed)`: that flag is set by the SIGTERM
      // above, so the escalation would be dead code and a child that ignores
      // SIGTERM would never die — the timeout would bound nothing. Tracking the
      // signal we sent is the thing that matters.
      escalate = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, 5_000);
    };

    const done = (code: number | null): void => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      if (idle) clearTimeout(idle);
      options.signal?.removeEventListener("abort", kill);
      // Destroying the pipes matters as much as resolving: `close` never fires
      // while a descendant holds them, so settling on `exit` alone would leave
      // the streams alive for as long as that descendant runs.
      proc.stdout.destroy();
      proc.stderr.destroy();
      // `code` is null when the child died on a signal. Reporting 0 there would
      // turn a killed `git diff` into a confident, truncated answer.
      resolve({ stdout, stderr, code: code ?? (signalled ? 1 : 0), killed });
    };

    /**
     * Settle once the child has exited *and* the pipes have fallen idle.
     *
     * `close` alone is not enough: it waits for stdio to close, and a short-lived
     * child can exit while a detached descendant keeps the inherited pipes open.
     * Measured: a `git` shim that spawns `(sleep 30 &)` kept this promise pending
     * for the descendant's full 30 s despite a 300 ms timeout, which would hold a
     * `tool_call` handler open far past its bound. Resolving on `exit` alone is
     * the other failure: output still arriving from that descendant would be read
     * after the streams were destroyed and silently lost
     * (earendil-works/pi#5303). So each chunk re-arms an idle timer, and a quiet
     * inherited handle releases us after the grace elapses.
     */
    const settleWhenIdle = (): void => {
      if (!exited || finished) return;
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => done(exitCode), 100);
    };

    const settleIfPipesClosed = (): void => {
      if (!exited || finished) return;
      // stdin is "ignore", so only the two pipes this reads have to end.
      if (stdoutEnded && stderrEnded) done(exitCode);
    };

    if (options.signal) {
      if (options.signal.aborted) kill();
      else options.signal.addEventListener("abort", kill, { once: true });
    }
    if (options.timeout && options.timeout > 0) timer = setTimeout(kill, options.timeout);

    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      settleWhenIdle();
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      settleWhenIdle();
    });
    proc.stdout.on("end", () => {
      stdoutEnded = true;
      settleIfPipesClosed();
    });
    proc.stderr.on("end", () => {
      stderrEnded = true;
      settleIfPipesClosed();
    });
    // A missing executable arrives here rather than as an exit code.
    proc.on("error", () => done(1));
    proc.on("exit", (code, signal) => {
      signalled = signal !== null;
      exited = true;
      exitCode = code;
      settleIfPipesClosed();
      settleWhenIdle();
    });
    proc.on("close", (code) => done(code));
  });
}

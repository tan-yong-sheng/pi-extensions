import { spawn } from "node:child_process";

type ChildProcessOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs: number;
  maxStdoutChars: number;
  maxStderrChars: number;
};

export type ChildProcessResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
  outputTruncated?: boolean;
};

export function runChildProcess(
  binary: string,
  argv: string[],
  options: ChildProcessOptions,
): Promise<ChildProcessResult> {
  return new Promise((resolveResult) => {
    const child = spawn(binary, argv, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let outputTruncated = false;
    let settled = false;

    const finish = (result: ChildProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolveResult(result);
    };
    const stop = () => {
      try {
        if (!child.killed) child.kill("SIGTERM");
      } catch {
        // The process may have exited between the check and kill.
      }
    };
    const onAbort = () => {
      stop();
      finish({ code: null, stdout, stderr, error: "cancelled" });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (data: Buffer) => {
      const chunk = data.toString();
      const remaining = options.maxStdoutChars - stdout.length;
      stdout += chunk.slice(0, Math.max(0, remaining));
      if (chunk.length > remaining) {
        outputTruncated = true;
        stop();
      }
    });
    child.stderr.on("data", (data: Buffer) => {
      if (stderr.length < options.maxStderrChars)
        stderr += data.toString().slice(0, options.maxStderrChars - stderr.length);
    });
    child.on("error", (error: Error) =>
      finish({ code: null, stdout, stderr, error: error.message }),
    );
    child.on("close", (code) => {
      finish({
        code,
        stdout,
        stderr,
        ...(timedOut ? { error: `timeout ${options.timeoutMs}ms`, timedOut: true } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
      });
    });
  });
}

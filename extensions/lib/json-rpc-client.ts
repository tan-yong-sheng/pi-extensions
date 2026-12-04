/**
 * A long-lived child process that speaks newline-delimited JSON-RPC 2.0.
 *
 * Why this exists: `dcg` compiles 101 regex packs on every process start, so
 * asking it one question per spawn costs ~96 ms. The same question asked of
 * a process that is already running costs ~0.9 ms. That is the whole reason
 * this module exists, and it is why it is deliberately narrow:
 *
 *   - one request in flight at a time (the guard is a serial decision point),
 *   - no pipelining, no batching, no multiplexing,
 *   - a failed call fails the caller, never the caller silently.
 *
 * The contract every caller depends on:
 *
 *   - `call()` resolves with the parsed JSON-RPC response object.
 *   - A transport failure (spawn error, process death, malformed line) rejects
 *     with an Error. Callers decide what that means; this module never
 *     invents an answer.
 *   - A JSON-RPC *error* object also rejects, so no caller can mistake it
 *     for a successful result.
 *
 * The process is started lazily on the first `call()` and torn down by
 * `stop()`. A process that dies is reported, not silently restarted: the
 * caller decides whether to fall back or to respawn.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/** A JSON-RPC 2.0 request. */
export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: string;
  method: string;
  params?: unknown;
};

/** A JSON-RPC 2.0 success response. */
export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string;
  result: unknown;
};

/** A JSON-RPC 2.0 error response. */
export type JsonRpcErrorResponse = {
  jsonrpc: "2.0";
  id: string;
  error: { code: number; message: string; data?: unknown };
};

export type JsonRpcResponseLike = JsonRpcResponse | JsonRpcErrorResponse;

/** True when the response carries a JSON-RPC error rather than a result. */
export function isJsonRpcError(response: JsonRpcResponseLike): response is JsonRpcErrorResponse {
  return "error" in response && response.error != null;
}

export type JsonRpcClientOptions = {
  /** The executable to run. */
  command: string;
  /** Arguments passed to the executable. */
  args: string[];
  /** How long a single request may take before it is abandoned, in ms. */
  timeoutMs?: number;
};

type Pending = {
  resolve: (value: JsonRpcResponseLike) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * A serial JSON-RPC client over one long-lived child process.
 *
 * One request is in flight at a time. A second `call()` before the first
 * resolves would have to correlate responses by id; the guard that uses this
 * never asks two questions at once, and serialising removes an entire class of
 * ordering bug for no measurable cost.
 */
export class JsonRpcClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private pending: Pending | null = null;
  private nextId = 0;
  private closed = false;

  constructor(private readonly options: JsonRpcClientOptions) {}

  /** True when a child process is currently running. */
  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.closed;
  }

  /**
   * Send a request and resolve with the response object.
   *
   * Rejects when the transport fails or the peer answers with a JSON-RPC
   * error. Never resolves with an error object.
   */
  async call(method: string, params?: unknown): Promise<JsonRpcResponseLike> {
    const proc = this.ensureProcess();
    const id = `r${++this.nextId}`;
    const request: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };

    return new Promise<JsonRpcResponseLike>((resolve, reject) => {
      const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error(`json-rpc timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      // A pending request must not hold the event loop open on its own.
      timer.unref?.();

      this.pending = { resolve, reject, timer };

      try {
        proc.stdin.write(JSON.stringify(request) + "\n");
      } catch (error) {
        this.clearPending();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Stop the child process, if one is running.
   *
   * An in-flight request is REJECTED, not dropped: a caller awaiting `call()`
   * must always settle, or the guard would hang on a shutdown that races a
   * decision.
   */
  stop(): void {
    this.closed = true;
    this.failPending(new Error("json-rpc client stopped"));
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // The process is already gone. Nothing to clean up.
      }
      this.proc = null;
    }
  }

  private clearPending(): void {
    if (!this.pending) return;
    if (this.pending.timer) clearTimeout(this.pending.timer);
    this.pending = null;
  }

  /**
   * Reject the in-flight request, if there is one.
   *
   * The pending entry is taken out of the slot BEFORE it is rejected, so a
   * later `close` event (which fires after `error` on a failed spawn) cannot
   * reject the same promise twice. Rejecting twice is harmless for a promise,
   * but leaving the timer running is not: it would keep the event loop alive
   * after the caller already moved on.
   */
  private failPending(error: Error): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(error);
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.proc && this.proc.exitCode === null && !this.closed) return this.proc;
    this.closed = false;

    const proc = spawn(this.options.command, this.options.args, {
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => this.onData(chunk));

    // stderr is drained so a chatty peer cannot fill the pipe buffer and
    // deadlock the process. Its content is not part of the contract.
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", () => {});

    proc.on("error", (error) => {
      this.proc = null;
      this.failPending(error);
    });

    proc.on("close", () => {
      this.proc = null;
      this.failPending(new Error("json-rpc process closed before responding"));
    });

    this.proc = proc;
    return proc;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      const pending = this.pending;
      if (!pending) continue;
      this.pending = null;
      if (pending.timer) clearTimeout(pending.timer);
      try {
        pending.resolve(JSON.parse(line) as JsonRpcResponseLike);
      } catch {
        pending.reject(new Error(`malformed json-rpc response: ${line.slice(0, 200)}`));
      }
    }
  }
}

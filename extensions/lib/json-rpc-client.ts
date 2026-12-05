/**
 * A long-lived child process that speaks newline-delimited JSON-RPC 2.0.
 *
 * Why this exists: `dcg` compiles 101 regex packs on every process start, so
 * asking it one question per spawn costs ~96 ms. The same question asked of
 * a process that is already running costs ~0.9 ms. That is the whole reason
 * this module exists, and it is why it is deliberately narrow:
 *
 *   - one request in flight at a time, enforced by a promise queue,
 *   - no pipelining, no batching, no multiplexing,
 *   - a failed call fails the caller, never the caller silently.
 *
 * The queue is not an optimisation detail, it is a correctness requirement.
 * The wire has one `pending` slot, and two concurrent `call()`s would
 * overwrite it: the first request would never settle and the second could be
 * answered with the first one's response. For a guard that decides whether a
 * command is destructive, a crossed response means the wrong verdict.
 *
 * The contract every caller depends on:
 *
 *   - `call()` resolves with the parsed JSON-RPC result.
 *   - A transport failure (spawn error, process death, malformed line,
 *     oversized line, timeout) rejects with an Error. Callers decide what
 *     that means; this module never invents an answer.
 *   - A JSON-RPC *error* object also rejects, so no caller can mistake it
 *     for a successful result.
 *   - A response whose id does not match the request in flight is dropped,
 *     never delivered to that request.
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
  id: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * The largest response line this client will hold.
 *
 * A verdict is a few hundred bytes. The cap exists so a peer that never sends
 * a newline cannot grow the buffer without bound; hitting it is a transport
 * failure, not a verdict.
 */
const MAX_BUFFER_BYTES = 1 << 20;

/**
 * A serial JSON-RPC client over one long-lived child process.
 *
 * One request is in flight at a time. `call()` queues behind the previous
 * one, so a caller that races itself still gets each response matched to its
 * own request.
 */
export class JsonRpcClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private pending: Pending | null = null;
  private nextId = 0;
  private closed = false;
  /** Resolves when the request ahead of the new one settles, either way. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: JsonRpcClientOptions) {}

  /** True when a child process is currently running. */
  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.closed;
  }

  /**
   * Send a request and resolve with its JSON-RPC result.
   *
   * Rejects when the transport fails or the peer answers with a JSON-RPC
   * error. Never resolves with an error object. Concurrent callers are
   * serialised, so each response reaches the request that caused it.
   */
  async call(method: string, params?: unknown): Promise<unknown> {
    const run = this.queue.then(
      () => this.callOnce(method, params),
      () => this.callOnce(method, params)
    );
    // Keep the chain alive after a rejection: one failed call must not wedge
    // every call behind it.
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Send a notification: no id, no response, nothing to await.
   *
   * MCP requires `notifications/initialized` after the initialize response,
   * and a notification must not occupy the pending slot a real request needs.
   */
  notify(method: string, params?: unknown): void {
    // A stopped client must not start a process: nothing would stop it again.
    if (this.closed) return;
    const proc = this.ensureProcess();
    const message = { jsonrpc: "2.0", method, params };
    try {
      proc.stdin.write(JSON.stringify(message) + "\n");
    } catch {
      // A notification has no caller waiting on it. A write failure here is
      // the same as a dead peer, which the next `call()` will report.
    }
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
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.kill();
    } catch {
      // The process is already gone. Nothing to clean up.
    }
  }

  private async callOnce(method: string, params?: unknown): Promise<unknown> {
    // The queue defers this, so `stop()` can land between `call()` and here.
    // Starting a process for a client that was just stopped would outlive the
    // shutdown that stopped it.
    if (this.closed) throw new Error("json-rpc client stopped");
    const proc = this.ensureProcess();
    const id = `r${++this.nextId}`;
    const request: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A wedged peer would answer the NEXT request with this one's
        // response, so the timeout kills the transport rather than leaving a
        // stale process behind.
        this.failPending(new Error(`json-rpc timeout after ${timeoutMs}ms: ${method}`));
        this.stop();
      }, timeoutMs);
      // A pending request must not hold the event loop open on its own.
      timer.unref?.();

      this.pending = { id, resolve, reject, timer };

      try {
        proc.stdin.write(JSON.stringify(request) + "\n");
      } catch (error) {
        this.failPending(error instanceof Error ? error : new Error(String(error)));
      }
    });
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
    this.buffer = "";

    const proc = spawn(this.options.command, this.options.args, {
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;

    proc.stdout.setEncoding("utf8");
    // Gated like the exit handlers: a chunk from a stopped process must not
    // reach the buffer of the process that replaced it.
    proc.stdout.on("data", (chunk: string) => {
      if (this.proc !== proc) return;
      this.onData(chunk);
    });

    // stderr is drained so a chatty peer cannot fill the pipe buffer and
    // deadlock the process. Its content is not part of the contract.
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", () => {});

    // A write to a peer that has already died raises EPIPE on the stream.
    // Without a handler that becomes an uncaught exception and takes the
    // whole host process down, which is the opposite of failing open.
    proc.stdin.on("error", (error: Error) => {
      if (this.proc !== proc) return;
      this.failPending(error);
    });

    // Both handlers are gated on `this.proc === proc`: after `stop()` and a
    // new `call()`, a late `close` from the old process must not null the new
    // reference or reject the new request.
    proc.on("error", (error) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.failPending(error);
    });

    proc.on("close", () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.failPending(new Error("json-rpc process closed before responding"));
    });

    this.proc = proc;
    return proc;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      this.buffer = "";
      this.failPending(new Error("json-rpc response exceeded the buffer limit"));
      this.stop();
      return;
    }
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;

      let response: JsonRpcResponseLike;
      try {
        const parsed: unknown = JSON.parse(line);
        // A number or a string parses cleanly and then reads as `undefined`
        // fields, so the shape checks below catch it; `null` and an array
        // throw on the first property read, and that read happens in a stream
        // listener, where the throw would escape as an uncaught exception and
        // leave the pending call unsettled.
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("not a json-rpc object");
        }
        const envelope = parsed as Record<string, unknown>;
        // A notification (no id) is not the answer to anything. Skipping it
        // keeps a chatty server from failing the call in flight. A server
        // request with an id is not skipped and rejects the call as malformed.
        if (!("id" in envelope) && "method" in envelope) continue;
        // A response that is not JSON-RPC 2.0, or that does not carry exactly
        // one of `result` and `error`, is not a response this client can
        // deliver. Presence counts even for `error: null`: beside a result it
        // is a malformed envelope, and alone it must reach the error-object
        // check below rather than resolve an absent result.
        if (envelope.jsonrpc !== "2.0") throw new Error("not json-rpc 2.0");
        const hasError = "error" in envelope;
        const hasResult = "result" in envelope;
        if (hasError === hasResult) {
          throw new Error("response needs exactly one of result and error");
        }
        if (hasError) {
          const error = envelope.error;
          if (typeof error !== "object" || error === null || Array.isArray(error)) {
            throw new Error("error must be an object");
          }
          const fields = error as Record<string, unknown>;
          if (typeof fields.code !== "number" || !Number.isFinite(fields.code) || typeof fields.message !== "string") {
            throw new Error("error needs a numeric code and string message");
          }
        }
        response = parsed as JsonRpcResponseLike;
      } catch {
        this.failPending(new Error(`malformed json-rpc response: ${line.slice(0, 200)}`));
        continue;
      }

      const pending = this.pending;
      // A response for a request that already timed out, or a notification
      // the peer sent on its own, must not be delivered to the request that
      // happens to be in flight now.
      if (!pending || response.id !== pending.id) continue;

      this.pending = null;
      if (pending.timer) clearTimeout(pending.timer);
      if (isJsonRpcError(response)) {
        pending.reject(new Error(`json-rpc error ${response.error.code}: ${response.error.message}`));
        continue;
      }
      pending.resolve(response.result);
    }
  }
}

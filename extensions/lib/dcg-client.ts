/**
 * The dcg client.
 *
 * `dcg` is a Rust binary that evaluates a shell command against 101 enabled
 * regex packs. Compiling those packs costs ~95 ms of process startup, so
 * asking dcg one question per spawn - the way the guard used to - spends
 * ~96 ms of every bash tool call on a question that a warm process answers in
 * ~0.9 ms.
 *
 * `dcg mcp-server` is that warm process: a JSON-RPC 2.0 server over stdio
 * exposing `check_command`. This module keeps one server alive while it is
 * in use and asks it the question; after `idleTimeoutMs` without a check the
 * server is stopped, and the next check starts a fresh one.
 *
 * Two properties matter more than the speed:
 *
 *   1. The decision must be the SAME decision `dcg --robot test` would make.
 *      Both paths call the same rule engine with the same dialect; the
 *      equivalence is verified by `dcg-guard.test.ts`.
 *   2. A broken server must never turn into a blocked tool call. The guard
 *      fails open by design, and this client keeps that promise: every
 *      transport failure, every unexpected payload shape, and every error
 *      result is reported to the caller as "no decision", and the caller
 *      falls back to the spawn path, then to fail-open. A verdict is only
 *      ever produced from a payload that actually says `allowed: true|false`.
 */
import { JsonRpcClient } from "./json-rpc-client.ts";

/** dcg's verdict for one command. */
export type DcgVerdict = {
  allowed: boolean;
  reason: string | null;
  ruleId: string | null;
};

export type DcgClientOptions = {
  /** The dcg executable. */
  bin: string;
  /** How long one evaluation may take, in ms. */
  timeoutMs?: number;
  /**
   * How long the server may sit unused before it is stopped, in ms.
   * Non-positive or NaN disables reaping. Default 5 minutes.
   */
  idleTimeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 5_000;

/** How long an unused warm server is kept before it is reaped, in ms. */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

/**
 * The largest delay `setTimeout` can hold. Node and Bun both store the
 * delay in a 32-bit signed integer; a larger delay is reset to 1 ms.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** The shape dcg returns inside `tools/call` -> `content[0].text`. */
type DcgCheckPayload = {
  allowed?: unknown;
  reason?: unknown;
  rule_id?: unknown;
};

/**
 * Turn dcg's payload into a verdict.
 *
 * Throws when `allowed` is missing or not a boolean. Guessing `false` here
 * would block a command on a malformed response, and guessing `true` would
 * allow one; both are worse than reporting "no decision" and letting the
 * caller fall back to the spawn path.
 */
function toVerdict(payload: DcgCheckPayload): DcgVerdict {
  if (typeof payload.allowed !== "boolean") {
    throw new Error("dcg check_command payload has no boolean `allowed`");
  }
  return {
    allowed: payload.allowed,
    reason: typeof payload.reason === "string" ? payload.reason : null,
    ruleId: typeof payload.rule_id === "string" ? payload.rule_id : null,
  };
}

/**
 * A session-scoped dcg evaluator.
 *
 * The server is started lazily, reaped after `idleTimeoutMs` without a
 * check, and torn down by `stop()`. If the server
 * cannot be started, or dies mid-session, `check()` reports the failure so
 * the caller can fall back rather than silently allowing a destructive
 * command.
 */
export class DcgClient {
  private client: JsonRpcClient | null = null;
  private initialized = false;
  /** The handshake in flight, so concurrent checks share one server. */
  private starting: Promise<void> | null = null;
  /** The idle reap timer, armed only while no check is in flight. */
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** How many checks are in flight right now. */
  private inFlight = 0;

  constructor(private readonly options: DcgClientOptions) {}

  /** True when a server process is believed to be alive. */
  get running(): boolean {
    return this.client?.running === true && this.initialized;
  }

  /**
   * Evaluate one command.
   *
   * Resolves with the verdict, or rejects when the server could not answer.
   * A rejection is never a verdict: the caller must treat it as "unknown".
   */
  async check(command: string, dialect = "posix"): Promise<DcgVerdict> {
    // A check in flight is not idle: the reap timer is cleared for the
    // duration and re-armed once the LAST check settles. A counter, not a
    // boolean, because two overlapping checks would otherwise let the first
    // one to settle re-arm the timer while the second is still running.
    this.inFlight += 1;
    this.clearIdleTimer();
    try {
      return await this.evaluate(command, dialect);
    } finally {
      this.inFlight -= 1;
      // Arm only when the client is truly idle. `inFlight === 0` already
      // implies no `start()` handshake is pending: `ensureInitialized` is
      // reached only from `evaluate`, which is reached only from `check`,
      // and `inFlight` is incremented before either. A check that is still
      // starting the server is therefore still counted as in flight.
      if (this.inFlight === 0) this.armIdleTimer();
    }
  }

  private async evaluate(command: string, dialect: string): Promise<DcgVerdict> {
    await this.ensureInitialized();
    const client = this.client;
    if (!client) throw new Error("dcg server is not running");

    const result = (await client.call("tools/call", {
      name: "check_command",
      arguments: { command, dialect },
    })) as { content?: { text?: unknown }[]; isError?: unknown } | undefined;

    // MCP reports a tool-level failure with `isError`, and its `content` can
    // still hold prose. That is not a verdict.
    if (result?.isError === true) {
      throw new Error("dcg check_command reported a tool error");
    }

    const text = result?.content?.[0]?.text;
    if (typeof text !== "string") {
      throw new Error("dcg check_command returned no content");
    }

    let payload: DcgCheckPayload;
    try {
      payload = JSON.parse(text) as DcgCheckPayload;
    } catch {
      throw new Error("dcg check_command returned malformed JSON");
    }
    return toVerdict(payload);
  }

  /** Stop the server process, if one is running. */
  stop(): void {
    this.clearIdleTimer();
    this.client?.stop();
    this.client = null;
    this.initialized = false;
    this.starting = null;
  }

  /**
   * Reap the server after `idleTimeoutMs` without a check. The timer is
   * unref'd so it can never hold the Pi process open, and `stop()` is
   * idempotent, so firing with nothing running is a no-op. A non-positive
   * `idleTimeoutMs` disables reaping.
   */
  private armIdleTimer(): void {
    this.clearIdleTimer();
    const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    // NaN fails every comparison, so it would slip past the `<= 0` opt-out
    // and reach `setTimeout` as a delay of 0. Treat it as disabled.
    if (!(idleMs > 0)) return;
    // `setTimeout` holds the delay in a 32-bit signed integer. A larger
    // delay is reset to 1 ms (with a TimeoutOverflowWarning), which would
    // reap the server the instant it started. Clamp instead.
    const delay = Math.min(idleMs, MAX_TIMER_DELAY_MS);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.stop();
    }, delay);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized && this.client?.running) return;
    if (this.starting) return this.starting;

    const start = this.start().finally(() => {
      if (this.starting === start) this.starting = null;
    });
    this.starting = start;
    return start;
  }

  private async start(): Promise<void> {
    // A restart invalidates the old handshake. Clearing the flag here means a
    // concurrent `check()` waits on `this.starting` instead of sending
    // `tools/call` to a server that has not been told the client is ready.
    this.initialized = false;
    this.client?.stop();
    const client = new JsonRpcClient({
      command: this.options.bin,
      args: ["mcp-server"],
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    this.client = client;

    // The MCP handshake: initialize, then the notification that tells the
    // server the client is ready. `tools/call` before that is refused.
    await client.call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pi-dcg-guard", version: "1.0" },
    });
    // `stop()` can land between the response and this line, and the child can
    // die on its own just as easily. After a stop, `notify()` returns early;
    // after a death it would spawn a replacement server that nothing
    // initialised and nothing references, which the next `stop()` could never
    // end. Give up instead of leaking it.
    if (this.client !== client || !client.running) {
      client.stop();
      throw new Error("dcg client stopped during startup");
    }
    client.notify("notifications/initialized");
    this.initialized = true;
  }
}

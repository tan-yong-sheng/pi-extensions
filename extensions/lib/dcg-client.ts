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
 * exposing `check_command`. This module keeps one server alive for the
 * session and asks it the question.
 *
 * Two properties matter more than the speed:
 *
 *   1. The decision must be the SAME decision `dcg --robot test` would make.
 *      Both paths call the same rule engine with the same dialect; the
 *      equivalence is verified by `dcg-guard.test.ts`.
 *   2. A broken server must never turn into a blocked tool call. The guard
 *      fails open by design, and this client keeps that promise: every
 *      transport failure is reported to the caller as "no decision", and the
 *      caller falls back to the spawn path, then to fail-open.
 */
import { JsonRpcClient, isJsonRpcError, type JsonRpcResponseLike } from "./json-rpc-client.ts";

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
};

const DEFAULT_TIMEOUT_MS = 5_000;

/** The shape dcg returns inside `tools/call` -> `content[0].text`. */
type DcgCheckPayload = {
  allowed?: unknown;
  reason?: unknown;
  rule_id?: unknown;
};

function toVerdict(payload: DcgCheckPayload): DcgVerdict {
  return {
    allowed: payload.allowed === true,
    reason: typeof payload.reason === "string" ? payload.reason : null,
    ruleId: typeof payload.rule_id === "string" ? payload.rule_id : null,
  };
}

/**
 * A session-scoped dcg evaluator.
 *
 * The server is started lazily and torn down by `stop()`. If the server
 * cannot be started, or dies mid-session, `check()` reports the failure so
 * the caller can fall back rather than silently allowing a destructive
 * command.
 */
export class DcgClient {
  private client: JsonRpcClient | null = null;
  private initialized = false;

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
    await this.ensureInitialized();
    const client = this.client;
    if (!client) throw new Error("dcg server is not running");

    const response: JsonRpcResponseLike = await client.call("tools/call", {
      name: "check_command",
      arguments: { command, dialect },
    });

    if (isJsonRpcError(response)) {
      throw new Error(`dcg check_command failed: ${response.error.message}`);
    }

    const result = response.result as { content?: { text?: unknown }[]; isError?: unknown } | undefined;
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
    this.client?.stop();
    this.client = null;
    this.initialized = false;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized && this.client?.running) return;

    this.client?.stop();
    this.client = new JsonRpcClient({
      command: this.options.bin,
      args: ["mcp-server"],
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });

    // The MCP handshake must complete before `tools/call` is accepted.
    await this.client.call("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pi-dcg-guard", version: "1.0" },
    });
    this.initialized = true;
  }
}

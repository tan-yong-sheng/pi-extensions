import { describe, expect, it } from "bun:test";
import { JsonRpcClient, isJsonRpcError } from "../lib/json-rpc-client.ts";
import { DcgClient } from "../lib/dcg-client.ts";

// The warm-server path is only safe if every transport failure is reported
// as a failure and never as a verdict. A request that never settles would
// hang the tool call forever, so the rejection path is tested directly.

describe("JsonRpcClient", () => {
  it("rejects when the binary does not exist", async () => {
    const client = new JsonRpcClient({
      command: "/nonexistent/dcg-binary",
      args: ["mcp-server"],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow();
    client.stop();
  }, 15_000);

  it("rejects when the peer dies before answering", async () => {
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "exit 0"],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow();
    client.stop();
  }, 15_000);

  it("rejects when the peer sends a malformed line", async () => {
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "echo 'not json'"],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow();
    client.stop();
  }, 15_000);

  it("rejects when the peer never answers", async () => {
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "sleep 10"],
      timeoutMs: 300,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/timeout/);
    client.stop();
  }, 15_000);

  it("rejects an in-flight request when stop() is called", async () => {
    // session_shutdown stops the client. A decision still in flight must
    // settle, or the guard hangs on a shutdown that races a tool call.
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "sleep 10"],
      timeoutMs: 60_000,
    });
    const pending = client.call("initialize", {});
    client.stop();
    await expect(pending).rejects.toThrow(/stopped/);
  }, 15_000);
});

describe("isJsonRpcError", () => {
  it("tells an error response from a result", () => {
    expect(isJsonRpcError({ jsonrpc: "2.0", id: "1", error: { code: -1, message: "x" } })).toBe(true);
    expect(isJsonRpcError({ jsonrpc: "2.0", id: "1", result: {} })).toBe(false);
  });
});

describe("DcgClient", () => {
  it("throws rather than answering when the server cannot start", async () => {
    const client = new DcgClient({ bin: "/nonexistent/dcg-binary", timeoutMs: 2000 });
    await expect(client.check("git status", "posix")).rejects.toThrow();
    client.stop();
  }, 15_000);

  it("stops cleanly without a running server", () => {
    const client = new DcgClient({ bin: "/nonexistent/dcg-binary" });
    client.stop();
    expect(client.running).toBe(false);
  });
});

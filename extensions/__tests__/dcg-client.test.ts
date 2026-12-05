import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { JsonRpcClient, isJsonRpcError } from "../lib/json-rpc-client.ts";
import { DcgClient } from "../lib/dcg-client.ts";

// The warm-server path is only safe if every transport failure is reported
// as a failure and never as a verdict. A request that never settles would
// hang the tool call forever, so the rejection path is tested directly.

/**
 * A tiny JSON-RPC peer for the tests that need a live server: it echoes each
 * request's params back as the result, after `params.delay` ms. Running it on
 * the same runtime as the tests keeps the suite free of a fixture binary.
 */
const ECHO_SERVER = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue; // a notification has no response
    const delay = req.params && req.params.delay ? req.params.delay : 0;
    setTimeout(() => {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: req.id, result: req.params }) + "\\n"
      );
    }, delay);
  }
});
`;

/**
 * A peer that writes each of `lines` (raw JSON-RPC text) verbatim when a
 * request arrives, then answers the request itself. Used to feed malformed
 * or foreign envelopes through the client's line handler.
 */
function scriptedServer(lines: string[]): string {
  const writes = lines
    .map((line) => `        process.stdout.write(${JSON.stringify(line + "\n")});`)
    .join("\n");
  return `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
${writes}
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "ok" }) + "\\n"
    );
  }
});
`;
}

function echoClient(): JsonRpcClient {
  return new JsonRpcClient({
    command: process.execPath,
    args: ["-e", ECHO_SERVER],
    timeoutMs: 5_000,
  });
}

describe("JsonRpcClient", () => {
  it("rejects when the binary does not exist", async () => {
    const client = new JsonRpcClient({
      command: "/nonexistent/dcg-binary",
      args: ["mcp-server"],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/ENOENT|closed/);
    client.stop();
  }, 15_000);

  it("rejects when the peer dies before answering", async () => {
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "exit 0"],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/closed/);
    client.stop();
  }, 15_000);

  it("rejects when the peer sends a malformed line", async () => {
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "echo 'not json'"],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects when the peer sends a JSON literal that is not a response", async () => {
    // `JSON.parse("null")` succeeds; reading `.id` off it threw inside the
    // data handler instead of failing the pending request.
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "echo null; sleep 0.2"],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects a response with the wrong jsonrpc version", async () => {
    // Envelope validation runs before the id match: `{"jsonrpc":"1.0",...}`
    // with a matching id must not settle the request.
    const client = new JsonRpcClient({
      command: process.execPath,
      args: ["-e", scriptedServer(['{"jsonrpc":"1.0","id":"r1","result":{}}'])],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects a response that is a JSON array", async () => {
    // `typeof [] === "object"`, so an array passed the old object check and
    // was only dropped by the id mismatch; it is not a response at all.
    const client = new JsonRpcClient({
      command: process.execPath,
      args: ["-e", scriptedServer(['[{"jsonrpc":"2.0","id":"r1","result":{}}]'])],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects a response with neither result nor error", async () => {
    const client = new JsonRpcClient({
      command: process.execPath,
      args: ["-e", scriptedServer(['{"jsonrpc":"2.0","id":"r1"}'])],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects a response carrying both result and error", async () => {
    const client = new JsonRpcClient({
      command: process.execPath,
      args: [
        "-e",
        scriptedServer([
          '{"jsonrpc":"2.0","id":"r1","result":{},"error":{"code":-32603,"message":"x"}}',
        ]),
      ],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects a response carrying both result and a null error", async () => {
    // Presence is what makes the envelope malformed: a null error is not a
    // success marker, and accepting it would settle a line the peer wrote
    // as a failure.
    const client = new JsonRpcClient({
      command: process.execPath,
      args: [
        "-e",
        scriptedServer(['{"jsonrpc":"2.0","id":"r1","result":{},"error":null}']),
      ],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects a response whose only payload is a null error", async () => {
    // With `error: null` counted as absent this line has neither result nor
    // error, yet reading it as a success would resolve `undefined`.
    const client = new JsonRpcClient({
      command: process.execPath,
      args: ["-e", scriptedServer(['{"jsonrpc":"2.0","id":"r1","error":null}'])],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
    client.stop();
  }, 15_000);

  it("rejects an error response that is not a JSON-RPC error object", async () => {
    // Each shape passes a bare `"error" in fields` check but leaves the
    // reject path formatting `undefined: undefined`.
    for (const error of ['"boom"', "{}", '{"code":-32603}', '{"message":"x"}', "[]"]) {
      const client = new JsonRpcClient({
        command: process.execPath,
        args: [
          "-e",
          scriptedServer([`{"jsonrpc":"2.0","id":"r1","error":${error}}`]),
        ],
        timeoutMs: 5_000,
      });
      await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
      client.stop();
    }
  }, 15_000);

  it("drops a peer notification and still answers the real response", async () => {
    // A server-initiated message carries `method` and no result/error; it is
    // not a response and must not fail the request in flight.
    const client = new JsonRpcClient({
      command: process.execPath,
      args: [
        "-e",
        scriptedServer(['{"jsonrpc":"2.0","method":"notifications/progress","params":{}}']),
      ],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).resolves.toBe("ok");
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

  it("serialises concurrent calls so each one gets its own response", async () => {
    // The wire has one pending slot. Without the queue, the second call
    // overwrites the first, the first never settles and the second can be
    // answered with the first one's response - a crossed verdict for a guard.
    const client = echoClient();
    const [first, second] = await Promise.all([
      client.call("a", { tag: "first", delay: 60 }),
      client.call("b", { tag: "second", delay: 0 }),
    ]);
    expect(first).toEqual({ tag: "first", delay: 60 });
    expect(second).toEqual({ tag: "second", delay: 0 });
    client.stop();
  }, 15_000);

  it("drops a response whose id does not match the request in flight", async () => {
    // A late answer to a request that already timed out must not be handed to
    // the request that replaced it.
    const strayServer = `
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        const i = buf.indexOf("\\n");
        if (i < 0) return;
        const req = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "stale", result: "wrong" }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: "right" }) + "\\n");
      });
    `;
    const client = new JsonRpcClient({
      command: process.execPath,
      args: ["-e", strayServer],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).resolves.toBe("right");
    client.stop();
  }, 15_000);

  it("rejects a JSON-RPC error response instead of resolving it", async () => {
    const errorServer = `
      process.stdin.setEncoding("utf8");
      process.stdin.once("data", (chunk) => {
        const req = JSON.parse(chunk.toString().split("\\n")[0]);
        process.stdout.write(
          JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "nope" } }) + "\\n"
        );
      });
    `;
    const client = new JsonRpcClient({
      command: process.execPath,
      args: ["-e", errorServer],
      timeoutMs: 5_000,
    });
    await expect(client.call("initialize", {})).rejects.toThrow(/-32601/);
    client.stop();
  }, 15_000);
});

describe("isJsonRpcError", () => {
  it("tells an error response from a result", () => {
    expect(isJsonRpcError({ jsonrpc: "2.0", id: "1", error: { code: -1, message: "x" } })).toBe(true);
    expect(isJsonRpcError({ jsonrpc: "2.0", id: "1", result: {} })).toBe(false);
  });
});

/**
 * A stand-in for the dcg binary whose `check_command` answer is scripted.
 *
 * The real client is exercised end to end: spawn, initialize, the
 * `notifications/initialized` handshake, then `tools/call`.
 */
function fakeDcg(payload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-dcg-"));
  const js = join(dir, "server.js");
  const answer = JSON.stringify(JSON.stringify(payload));
  writeFileSync(
    js,
    [
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      "  buf += chunk;",
      "  let i;",
      '  while ((i = buf.indexOf("\\n")) >= 0) {',
      "    const line = buf.slice(0, i);",
      "    buf = buf.slice(i + 1);",
      "    if (!line.trim()) continue;",
      "    const req = JSON.parse(line);",
      "    if (req.id === undefined) continue;",
      '    const result = req.method === "initialize"',
      '      ? { protocolVersion: "2024-11-05", capabilities: {} }',
      `      : { content: [{ type: "text", text: ${answer} }] };`,
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");',
      "  }",
      "});",
      "",
    ].join("\n")
  );
  const bin = join(dir, "dcg");
  writeFileSync(bin, ["#!/bin/sh", `exec "${process.execPath}" "${js}"`, ""].join("\n"));
  chmodSync(bin, 0o755);
  return bin;
}

describe("DcgClient", () => {
  it("throws rather than answering when the server cannot start", async () => {
    const client = new DcgClient({ bin: "/nonexistent/dcg-binary", timeoutMs: 2000 });
    await expect(client.check("git status", "posix")).rejects.toThrow(/ENOENT|closed/);
    client.stop();
  }, 15_000);

  it("stops cleanly without a running server", () => {
    const client = new DcgClient({ bin: "/nonexistent/dcg-binary" });
    client.stop();
    expect(client.running).toBe(false);
  });

  it("reports a payload without a boolean `allowed` as no decision", async () => {
    // Guessing `false` would block a command and guessing `true` would allow
    // one. A malformed payload is "unknown", so the caller falls back.
    const client = new DcgClient({ bin: fakeDcg({ reason: "no allowed field" }) });
    await expect(client.check("git status", "posix")).rejects.toThrow(/boolean/);
    client.stop();
  }, 15_000);

  it("reads a well-formed payload into a verdict", async () => {
    const client = new DcgClient({
      bin: fakeDcg({ allowed: false, reason: "nope", rule_id: "r.1" }),
    });
    await expect(client.check("rm -rf /", "posix")).resolves.toEqual({
      allowed: false,
      reason: "nope",
      ruleId: "r.1",
    });
    client.stop();
  }, 15_000);
});

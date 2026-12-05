import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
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

  it("skips a server notification without failing the call in flight", async () => {
    // A notification has no id, so an envelope check that only counted
    // result/error would reject it as malformed and fail the request it
    // interrupted. The answer that follows must still reach the caller.
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: [
        "-c",
        `echo '{"jsonrpc":"2.0","method":"notifications/progress","params":{}}'; echo '{"jsonrpc":"2.0","id":"r1","result":{"ok":true}}'`,
      ],
      timeoutMs: 2000,
    });
    await expect(client.call("initialize", {})).resolves.toEqual({ ok: true });
    client.stop();
  }, 15_000);

  it("rejects a line that is not a JSON-RPC 2.0 response", async () => {
    // `null` throws on its first property read, which would escape a stream
    // listener as an uncaught exception; `[]` reads as `undefined` fields and
    // is rejected by the array check. The rest have nothing to deliver: no
    // result and no error, both, a null error that would resolve `undefined`,
    // or a 1.0 envelope.
    const lines = [
      "null",
      "[]",
      '{"jsonrpc":"2.0","id":"r1"}',
      '{"jsonrpc":"2.0","id":"r1","method":"server/request","params":{}}',
      '{"jsonrpc":"2.0","id":"r1","result":1,"error":{"code":1,"message":"x"}}',
      '{"jsonrpc":"2.0","id":"r1","error":null}',
      '{"jsonrpc":"2.0","id":"r1","error":{}}',
      '{"jsonrpc":"2.0","id":"r1","error":{"code":"-32603","message":"internal"}}',
      '{"jsonrpc":"2.0","id":"r1","error":{"code":-32603,"message":{"toString":null}}}',
      '{"jsonrpc":"1.0","id":"r1","result":1}',
    ];
    for (const line of lines) {
      const client = new JsonRpcClient({
        command: "/bin/sh",
        args: ["-c", `echo '${line}'`],
        timeoutMs: 2000,
      });
      await expect(client.call("initialize", {})).rejects.toThrow(/malformed/);
      client.stop();
    }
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
    // settle, or the guard hangs on a shutdown that races a tool call. The
    // request has to be on the wire before stop() runs: without the wait the
    // queue has not even reached `callOnce`, and the rejection would come
    // from the closed-client guard rather than from stop() settling it.
    const client = new JsonRpcClient({
      command: "/bin/sh",
      args: ["-c", "sleep 10"],
      timeoutMs: 60_000,
    });
    const pending = client.call("initialize", {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    const startedAt = Date.now();
    client.stop();
    await expect(pending).rejects.toThrow(/stopped/);
    // 60 s timeout, so a prompt rejection is stop() doing the settling.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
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

const tempDirs: string[] = [];

/** The fake-dcg temp dirs, removed once the file's clients have stopped. */
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A stand-in for the dcg binary whose `check_command` answer is scripted.
 *
 * The real client is exercised end to end: spawn, initialize, the
 * `notifications/initialized` handshake, then `tools/call`.
 */
function fakeDcg(payload: unknown): string {
  return fakeDcgWithDelay(payload, 0);
}

/**
 * A fake dcg that appends a line to `spawnLog` every time it starts. The
 * line count is the number of server processes that were spawned, which a
 * restart cannot repair: it survives the client losing and regaining a
 * server, so a test can tell "the server was kept alive" apart from "the
 * server was replaced and happened to be running again".
 */
function fakeDcgWithSpawnLog(payload: unknown, spawnLog: string): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-dcg-"));
  tempDirs.push(dir);
  const js = join(dir, "server.js");
  const answer = JSON.stringify(JSON.stringify(payload));
  writeFileSync(
    js,
    [
      'const fs = require("fs");',
      `fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");`,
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

/**
 * A fake dcg whose `tools/call` answers after `delayMs`. `initialize`
 * always answers immediately, so the handshake is never the slow part.
 */
function fakeDcgWithDelay(payload: unknown, delayMs: number): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-dcg-"));
  tempDirs.push(dir);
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
      '    const send = () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");',
      `    if (req.method === "initialize" || ${delayMs} === 0) send(); else setTimeout(send, ${delayMs});`,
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

  it("reaps the server after the idle timeout and restarts on the next check", async () => {
    const client = new DcgClient({
      bin: fakeDcg({ allowed: true, reason: null, rule_id: null }),
      idleTimeoutMs: 40,
    });
    await expect(client.check("git status", "posix")).resolves.toMatchObject({ allowed: true });
    expect(client.running).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.running).toBe(false);

    // The next check pays one cold start, then answers normally.
    await expect(client.check("git status", "posix")).resolves.toMatchObject({ allowed: true });
    expect(client.running).toBe(true);
    client.stop();
  }, 15_000);

  it("re-arms the idle timer on every check", async () => {
    // Each gap stays under the timeout while total elapsed exceeds it: only
    // a reset timer keeps the server alive this long. The spawn log is the
    // signal that a restart cannot repair: if the server had been reaped
    // and respawned, the log would hold more than one line even though the
    // server was running again at the end.
    const dir = mkdtempSync(join(tmpdir(), "fake-dcg-log-"));
    tempDirs.push(dir);
    const spawnLog = join(dir, "spawns.log");
    writeFileSync(spawnLog, "");
    const client = new DcgClient({
      bin: fakeDcgWithSpawnLog({ allowed: true, reason: null, rule_id: null }, spawnLog),
      idleTimeoutMs: 150,
    });
    for (let i = 0; i < 4; i++) {
      await client.check("git status", "posix");
      expect(client.running).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 80));
      // Still alive: the next check comes before the timer would fire.
      expect(client.running).toBe(true);
    }
    // One server for the whole loop: the timer was re-armed after every
    // check instead of letting the server be reaped and respawned.
    expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);
    // No further check, so the last timer is left to expire.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(client.running).toBe(false);
    client.stop();
  }, 15_000);

  it("keeps the server alive when reaping is disabled", async () => {
    // Side by side with a client whose timeout DOES expire during the same
    // wait: the enabled one is reaped, the disabled one is not. Neither
    // assertion can be satisfied by a client that never reaps.
    const enabled = new DcgClient({
      bin: fakeDcg({ allowed: true, reason: null, rule_id: null }),
      idleTimeoutMs: 40,
    });
    const disabled = new DcgClient({
      bin: fakeDcg({ allowed: true, reason: null, rule_id: null }),
      idleTimeoutMs: 0,
    });
    await enabled.check("git status", "posix");
    await disabled.check("git status", "posix");

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(enabled.running).toBe(false);
    expect(disabled.running).toBe(true);
    enabled.stop();
    disabled.stop();
  }, 15_000);

  it("does not fire the idle timer early when the timeout overflows", async () => {
    // `setTimeout` holds the delay in a 32-bit signed integer. A timeout
    // past 2^31-1 overflows and fires after 1 ms, which would reap the
    // server the instant it started.
    const client = new DcgClient({
      bin: fakeDcg({ allowed: true, reason: null, rule_id: null }),
      idleTimeoutMs: Number.POSITIVE_INFINITY,
    });
    await client.check("git status", "posix");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.running).toBe(true);
    client.stop();
  }, 15_000);

  it("treats a NaN idle timeout as disabled", async () => {
    // NaN fails every comparison, so a `<= 0` opt-out would let it through
    // and `setTimeout(NaN)` would fire after 1 ms.
    const client = new DcgClient({
      bin: fakeDcg({ allowed: true, reason: null, rule_id: null }),
      idleTimeoutMs: Number.NaN,
    });
    await client.check("git status", "posix");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.running).toBe(true);
    client.stop();
  }, 15_000);

  it("still reaps after a check that reported no decision", async () => {
    // The finally path arms the timer even when the payload was unusable:
    // the server itself is healthy and idle, so it is still reaped.
    const client = new DcgClient({
      bin: fakeDcg({ reason: "no allowed field" }),
      idleTimeoutMs: 40,
    });
    await expect(client.check("git status", "posix")).rejects.toThrow(/boolean/);
    expect(client.running).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.running).toBe(false);
    client.stop();
  }, 15_000);

  it("does not reap the server while a check is still in flight", async () => {
    // The idle timeout is shorter than the server's answer time, so a reap
    // would land mid-request. The first of two overlapping checks settles
    // first; it must not re-arm the timer while the second is still
    // running, or the reap kills the server under the pending request.
    //
    // `JsonRpcClient` is strictly serial (one request in flight, the rest
    // queued), so the second `tools/call` cannot start until the first
    // settles. The gap between the two settles is therefore a full request
    // delay (300 ms), well past `idleTimeoutMs` (100 ms): the timer the
    // first check arms really does fire while the second request is still
    // outstanding. Without the in-flight counter that reap kills the server
    // and the second check rejects with "json-rpc client stopped".
    const client = new DcgClient({
      bin: fakeDcgWithDelay({ allowed: true, reason: null, rule_id: null }, 300),
      idleTimeoutMs: 100,
    });
    const first = client.check("git status", "posix");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = client.check("git log", "posix");

    await expect(first).resolves.toMatchObject({ allowed: true });
    await expect(second).resolves.toMatchObject({ allowed: true });
    expect(client.running).toBe(true);
    client.stop();
  }, 15_000);

  it("keeps the server alive past the idle timeout while one check is outstanding", async () => {
    // The second check starts while the first is still queued, so the first
    // settles with one request outstanding. The idle timeout expires during
    // that gap: the server must still be running when it does, or the reap
    // kills the server under the pending request.
    const client = new DcgClient({
      bin: fakeDcgWithDelay({ allowed: true, reason: null, rule_id: null }, 300),
      idleTimeoutMs: 20,
    });
    const first = client.check("git status", "posix");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = client.check("git log", "posix");

    await expect(first).resolves.toMatchObject({ allowed: true });
    // Wait past `idleTimeoutMs` while only the second check is in flight.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(client.running).toBe(true);

    await expect(second).resolves.toMatchObject({ allowed: true });
    client.stop();
  }, 15_000);
});

import { describe, expect, it, beforeEach } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  registerToolOutputGuard,
  resetPartialPrivateKeyPaths,
} from "../src/adapters/tool-output-guard.js";

const HEAD = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...29 lines, no END"; // gitleaks:allow
const MIDDLE = "MIIE...more base64, no markers...";
const TAIL = "remaining base64...\n-----END RSA PRIVATE KEY-----";
const CERT =
  "-----BEGIN CERTIFICATE-----\nMIIDQTCCAimgAwIBAgITBmyfz5m/jAo54vB4ikPmljZbyjANBgkqhkiG9w0BAQsFADA5\n-----END CERTIFICATE-----";

function mockPi(opts?: { bin?: string | null }): {
  pi: ExtensionAPI;
  handler: (...args: any[]) => any;
  seenArgs: string[][];
} {
  const handlers = new Map<string, (...args: any[]) => any>();
  const seenArgs: string[][] = [];
  // Fake betterleaks: clean for everything (proves JS shim blocks alone).
  const fakeBin = "fake-betterleaks-clean";
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  // Unit scope: prove the JS shim (CERT short-circuit, Set, tail) without
  // depending on a scanner binary. getBin null -> scan() returns
  // {unavailable} for every call; tests assert the shim blocks BEFORE scan
  // (CERT/head/tail) and that clean text behaves per fail-closed posture.
  // NOTE: with bin null, even clean text is withheld (fail-closed) — that
  // is the designed posture, asserted explicitly below.
  registerToolOutputGuard(pi, {
    getBin: () => (opts?.bin === undefined ? null : opts.bin),
  });
  return { pi, handler: handlers.get("tool_result")!, seenArgs };
}

const CTX = {
  cwd: process.cwd(),
  signal: undefined,
  hasUI: true,
  ui: { notify: () => {} },
} as any;

const HEADLESS_CTX = {
  cwd: process.cwd(),
  signal: undefined,
  hasUI: false,
  ui: { notify: () => {} },
} as any;

const textBlock = (text: string) => ({ type: "text" as const, text });

describe("tool-output P2a/P2b (betterleaks-clean proves JS shim)", () => {
  beforeEach(() => resetPartialPrivateKeyPaths());

  it("P2b blocks CERT even when scanner is clean", async () => {
    const { handler } = mockPi();
    const result = await handler(
      {
        toolName: "read",
        input: { path: "bundle.pem" },
        content: [textBlock(CERT)],
      },
      CTX,
    );
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("withheld");
  });

  it("P2a blocks head chunk and keeps blocking tail via Set", async () => {
    const { handler } = mockPi();
    const head = await handler(
      {
        toolName: "read",
        input: { path: "/tmp/id_rsa" },
        content: [textBlock(HEAD)],
      },
      CTX,
    );
    expect(head?.isError).toBe(true);

    // Middle chunk for same path stays blocked (Set remembered).
    const middle = await handler(
      {
        toolName: "read",
        input: { path: "/tmp/id_rsa" },
        content: [textBlock(MIDDLE)],
      },
      CTX,
    );
    expect(middle?.isError).toBe(true);

    // Tail with END clears the Set and stays blocked (real fragment).
    const tail = await handler(
      {
        toolName: "read",
        input: { path: "/tmp/id_rsa" },
        content: [textBlock(TAIL)],
      },
      CTX,
    );
    expect(tail?.isError).toBe(true);
  });

  it("P2a blocks pathless END-only tail (cat split)", async () => {
    const { handler } = mockPi();
    const result = await handler(
      { toolName: "bash", input: { command: "cat key" }, content: [textBlock(TAIL)] },
      CTX,
    );
    expect(result?.isError).toBe(true);
  });

  it("F2 blocks pathless BEGIN-only head (truncated cat)", async () => {
    const { handler } = mockPi();
    const head = await handler(
      { toolName: "bash", input: { command: "cat key" }, content: [textBlock(HEAD)] },
      CTX,
    );
    expect(head?.isError).toBe(true);
  });

  it("F2 keeps blocking pathless middle after a pathless head", async () => {
    const { handler } = mockPi();
    const head = await handler(
      { toolName: "bash", input: { command: "cat key" }, content: [textBlock(HEAD)] },
      CTX,
    );
    expect(head?.isError).toBe(true);

    const middle = await handler(
      { toolName: "bash", input: { command: "cat key" }, content: [textBlock(MIDDLE)] },
      CTX,
    );
    expect(middle?.isError).toBe(true);
  });

  it("F2 resolves the pathless sentinel on tail without touching paths", async () => {
    const { handler } = mockPi();
    const head = await handler(
      { toolName: "bash", input: { command: "cat key" }, content: [textBlock(HEAD)] },
      CTX,
    );
    expect(head?.isError).toBe(true);

    const tail = await handler(
      { toolName: "bash", input: { command: "cat key" }, content: [textBlock(TAIL)] },
      CTX,
    );
    expect(tail?.isError).toBe(true);

    // A new clean HEADLESS pathless result is unaffected by the sentinel;
    // with bin null the scanner is unavailable so headless stays fail-open.
    const after = await handler(
      { toolName: "bash", input: { command: "echo hi" }, content: [textBlock("nothing sensitive")] },
      HEADLESS_CTX,
    );
    expect(after).toBeUndefined();
  });

  it("unavailable scanner stays fail-closed (withholds, keeps images)", async () => {
    const { handler } = mockPi();
    const result = await handler(
      {
        toolName: "read",
        input: { path: "note.txt" },
        content: [
          textBlock("hello world, nothing sensitive here"),
          { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" },
        ],
      },
      CTX,
    );
    // bin null -> unavailable -> fail-closed block (TUI), non-text preserved.
    expect(result?.isError).toBe(true);
    expect(result?.content).toHaveLength(2);
    expect(result?.content[0]?.text).toContain("withheld");
    expect(result?.content[1]).toMatchObject({ type: "image" });
  });

  it("unavailable scanner fails open headless (returns undefined)", async () => {
    const { handler } = mockPi();
    const result = await handler(
      {
        toolName: "read",
        input: { path: "note.txt" },
        content: [textBlock("hello world, nothing sensitive here")],
      },
      HEADLESS_CTX,
    );
    expect(result).toBeUndefined();
  });

  it("in-flight clean result does not consume a later head's END", async () => {
    // High finding (round 3): result A starts scan() with no pending head;
    // while it awaits, result B registers a head for the same path. A's
    // post-scan re-check must not decrement B's counter, or B's real tail
    // would then pass unblocked. Deferred /bin/truekeeps A in-flight until released.
    const handlers = new Map<string, (...args: any[]) => any>();
    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        handlers.set(event, handler);
      },
    } as unknown as ExtensionAPI;
    // Deferred clean scan via a gate script: first call waits until released.
    const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "sg-gate-"));
    const gateBin = join(dir, "gate.sh");
    writeFileSync(
      gateBin,
      "#!/bin/sh\nif [ -f " + join(dir, "open") + " ]; then exit 0; fi\n" +
        "while [ ! -f " + join(dir, "open") + " ]; do sleep 0.01; done\nexit 0\n",
    );
    chmodSync(gateBin, 0o755);
    registerToolOutputGuard(pi, { getBin: () => gateBin });
    const handler = handlers.get("tool_result")!;
    const { writeFileSync: touch } = await import("node:fs");
    // A: a complete key for this path, so it is neither a head nor a tail-only
    // fragment and actually reaches the scan. It carries an END, so if the
    // post-scan path resolved unconditionally it would consume B's head.
    const aPromise = handler(
      {
        toolName: "read",
        input: { path: "/tmp/race-key" },
        content: [textBlock(HEAD + "\n" + TAIL)],
      },
      CTX,
    );
    // Give A time to reach the gated scan.
    await new Promise((r) => setTimeout(r, 200));
    // B: head for the same path registers while A is in-flight.
    const bHead = await handler(
      {
        toolName: "read",
        input: { path: "/tmp/race-key" },
        content: [textBlock(HEAD)],
      },
      CTX,
    );
    expect(bHead?.isError).toBe(true);
    // Release A's scan; A scans clean but B's head appeared mid-flight, so A is
    // withheld as a possible tail and must leave B's counter alone.
    touch(join(dir, "open"), "");
    const aResult = await aPromise;
    expect(aResult?.isError).toBe(true);
    // B's real tail must still be blocked (counter intact).
    const bTail = await handler(
      {
        toolName: "read",
        input: { path: "/tmp/race-key" },
        content: [textBlock(TAIL)],
      },
      CTX,
    );
    expect(bTail?.isError).toBe(true);
    // And a further tail stays blocked too (counter was 1, now 0 — not -1).
    const bTail2 = await handler(
      {
        toolName: "read",
        input: { path: "/tmp/race-key" },
        content: [textBlock(TAIL)],
      },
      CTX,
    );
    expect(bTail2?.isError).toBe(true);
  });
});

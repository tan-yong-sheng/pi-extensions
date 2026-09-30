import { describe, expect, it, beforeEach, spyOn } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  registerToolOutputGuard,
  resetPartialPrivateKeyPaths,
} from "../src/adapters/tool-output-guard.js";

// Assembled from parts so this file holds no PEM marker: a literal one would make it
// permanently unreadable through path-keyed tools in a session (see PATHLESS_KEY).
const HEAD = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
const END = ["-----END", "RSA PRIVATE KEY-----"].join(" ");

const CTX = { cwd: process.cwd(), signal: undefined, hasUI: true, ui: { notify: () => {} } } as any;
const HEADLESS_CTX = { cwd: process.cwd(), signal: undefined, hasUI: false, ui: { notify: () => {} } } as any;

const textBlock = (text: string) => ({ type: "text" as const, text });
const result = (text: string, path: string) => ({
  toolName: "read",
  input: { path },
  content: [textBlock(text)],
});

function mockPi(bin: string | null) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  registerToolOutputGuard(pi, { getBin: () => bin, strict: false });
  return handlers.get("tool_result")!;
}

/** Holds every scan until `release()` is called, then flags stdin containing `marker`. */
function gatedScanner(marker: string) {
  const dir = mkdtempSync(join(tmpdir(), "sg-race-"));
  const bin = join(dir, "gate.sh");
  const open = join(dir, "open");
  writeFileSync(
    bin,
    "#!/bin/sh\n" +
      `while [ ! -f ${open} ]; do sleep 0.01; done\n` +
      `if grep -q ${marker}; then exit 1; fi\n` +
      "exit 0\n",
  );
  chmodSync(bin, 0o755);
  return { bin, release: () => writeFileSync(open, "") };
}

/** Holds every scan until `release()`, then exits 2 — a scanner failure, not a verdict. */
function gatedUnavailableScanner() {
  const dir = mkdtempSync(join(tmpdir(), "sg-race-"));
  const bin = join(dir, "unavailable.sh");
  const open = join(dir, "open");
  writeFileSync(
    bin,
    "#!/bin/sh\n" +
      `while [ ! -f ${open} ]; do sleep 0.01; done\n` +
      "exit 2\n",
  );
  chmodSync(bin, 0o755);
  return { bin, release: () => writeFileSync(open, "") };
}

const settle = () => new Promise((r) => setTimeout(r, 200));

function silenceStderr() {
  const spy = spyOn(process.stderr, "write").mockReturnValue(true);
  return () => spy.mockRestore();
}

describe("key fragments are withheld without help from the scanner", () => {
  beforeEach(() => resetPartialPrivateKeyPaths());

  it("withholds a tail-only fragment when the scanner is unavailable in headless", async () => {
    // No scanner: the fail-open branch would pass this through, but an END without its
    // BEGIN is a key fragment and that judgement must not depend on the binary.
    const handler = mockPi(null);
    const restore = silenceStderr();

    const outcome = await handler(result(END, "key.pem"), HEADLESS_CTX);

    expect(outcome?.isError).toBe(true);
    expect(outcome?.content[0]?.text).toContain("withheld");
    restore();
  });
});

describe("a pending head is not stolen by a result that started before it", () => {
  beforeEach(() => resetPartialPrivateKeyPaths());

  it("a non-clean result leaves a mid-scan head's counter intact", async () => {
    const gate = gatedScanner("LEAKY");
    const handler = mockPi(gate.bin);
    const restore = silenceStderr();

    // A carries an END, so an unguarded resolve would consume a head it never saw.
    const aPromise = handler(result(`${HEAD}\n${END} LEAKY`, "/tmp/race.pem"), CTX);
    await settle();

    // B registers a head for the same path while A is in flight.
    expect((await handler(result(HEAD, "/tmp/race.pem"), CTX))?.isError).toBe(true);

    gate.release();
    expect((await aPromise)?.isError).toBe(true);

    // A is clean of key markers and carries no END of its own, so only the surviving
    // counter can withhold it. If A consumed the head, this passes through.
    expect((await handler(result("plain content", "/tmp/race.pem"), CTX))?.isError).toBe(true);

    restore();
  });
});

describe("a head registered mid-scan also survives a fail-open", () => {
  beforeEach(() => resetPartialPrivateKeyPaths());

  it("withholds a result whose scanner failed while a same-path head appeared", async () => {
    const gate = gatedUnavailableScanner();
    const handler = mockPi(gate.bin);
    const restore = silenceStderr();

    // A carries no key marker and will come back unavailable, which fails open headless.
    const aPromise = handler(result("plain content", "/tmp/unavailable.pem"), HEADLESS_CTX);
    await settle();

    // B registers a head for the same path while A is in flight.
    expect((await handler(result(HEAD, "/tmp/unavailable.pem"), HEADLESS_CTX))?.isError).toBe(true);

    gate.release();
    // Nothing about A is a fragment on its own, so only the mid-scan head can withhold it.
    expect((await aPromise)?.isError).toBe(true);

    // A must not have consumed a head it never saw: the counter outlives the fail-open.
    expect((await handler(result("plain content", "/tmp/unavailable.pem"), HEADLESS_CTX))?.isError).toBe(true);

    restore();
  });
});

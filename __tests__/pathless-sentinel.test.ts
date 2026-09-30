import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerToolOutputGuard } from "../src/adapters/tool-output-guard.js";

// Assembled from parts so this file holds no PEM marker: a literal one would make the
// file permanently unreadable through path-keyed tools in a session (see PATHLESS_KEY).
const HEAD = ["-----BEGIN", "RSA PRIVATE KEY", "-----"].join(" ");
const END = ["-----END", "RSA PRIVATE KEY", "-----"].join(" ");

function mockPi(opts?: any) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  registerToolOutputGuard(pi, { getBin: () => null, strict: false, ...opts });
  return handlers.get("tool_result")!;
}

const ctx = {
  cwd: process.cwd(),
  signal: undefined,
  hasUI: false,
  ui: { notify: () => {} },
} as any;

const result = (text: string, input: Record<string, unknown> = {}) => ({
  toolName: "bash",
  input: { command: "cat" },
  content: [{ type: "text" as const, text }],
  ...input,
});

function silenceStderr() {
  const spy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  return () => spy.mockRestore();
}

describe("pathless sentinel is single-use", () => {
  it("withholds a key head and its successor, then stops withholding", async () => {
    const restore = silenceStderr();
    const handler = mockPi();

    expect((await handler(result(HEAD), ctx))?.isError).toBe(true);
    // The successor may be the key's tail, so it is withheld too — that is where the
    // sentinel is consumed. Before the fix, this and every later result were withheld.
    expect((await handler(result("echo hi"), ctx))?.isError).toBe(true);
    expect(await handler(result("echo hi"), ctx)).toBeUndefined();
    expect(await handler(result("echo hi again"), ctx)).toBeUndefined();

    restore();
  });

  it("re-arms on a new head without accumulating", async () => {
    const restore = silenceStderr();
    const handler = mockPi();

    await handler(result(HEAD), ctx);
    await handler(result("echo hi"), ctx);
    expect(await handler(result("echo hi"), ctx)).toBeUndefined();

    expect((await handler(result(HEAD), ctx))?.isError).toBe(true);
    expect((await handler(result("echo hi"), ctx))?.isError).toBe(true);
    expect(await handler(result("echo hi"), ctx)).toBeUndefined();

    restore();
  });
});

describe("path-keyed heads keep pairing with a real END", () => {
  it("stays withheld across intermediate results until the END arrives", async () => {
    const restore = silenceStderr();
    const handler = mockPi();
    const path = { path: "key.pem" };

    expect((await handler(result(HEAD, path), ctx))?.isError).toBe(true);
    expect((await handler(result("more file content", path), ctx))?.isError).toBe(true);

    await handler(result(END, path), ctx);

    // Tail resolved the head, so the next read of the same path is scanned normally.
    expect(await handler(result("plain content", path), ctx)).toBeUndefined();

    restore();
  });
});

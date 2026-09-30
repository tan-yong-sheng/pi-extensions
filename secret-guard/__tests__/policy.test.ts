import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import secretGuard from "../src/index.js";
import { fakeKey } from "./fake-key.js";

/**
 * A Stripe test token, assembled from parts. A credential-shaped literal in this
 * file would be flagged by the guard under test before the assertion could run,
 * which is why the original was base64-encoded and decoded at runtime.
 */
function stripeToken(): string {
  return ["sk_test_", "4eC39Hq", "LyjWDarjtT1zdp7dc"].join("");
}

const hasBetterleaks =
  existsSync("/home/linuxbrew/.linuxbrew/bin/betterleaks") ||
  spawnSync("betterleaks", ["--version"], { stdio: "ignore" }).status === 0;

const CTX = {
  cwd: process.cwd(),
  signal: undefined,
  ui: { notify: () => {} },
} as any;

function mockPi(): (...args: any[]) => any {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  secretGuard(pi);
  return handlers.get("tool_result")!;
}

const textBlock = (text: string) => ({ type: "text" as const, text });

describe("text-output-secret-guard policy", () => {
  it("passes unscanned image content through", async () => {
    const handler = mockPi();
    const image = {
      type: "image" as const,
      data: "base64-data",
      mimeType: "image/png",
    };
    const result = await handler({
      toolName: "image-tool",
      input: {},
      content: [image],
    }, CTX);

    expect(result).toBeUndefined();
  });
});

describe.skipIf(!hasBetterleaks)("with BetterLeaks", () => {
  it("passes clean text through unchanged", async () => {
    const handler = mockPi();
    const result = await handler({
      toolName: "read",
      input: { path: "note.txt" },
      content: [textBlock("hello world, nothing sensitive here")],
    }, CTX);

    expect(result).toBeUndefined();
  });

  it("withholds a detected secret without exposing scanner details", async () => {
    const handler = mockPi();
    const result = await handler({
      toolName: "read",
      input: { path: "/tmp/private-key" },
      content: [textBlock(fakeKey())],
    }, CTX);

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain("withheld");
    expect(result.content[0].text).not.toContain(fakeKey());
    expect(result.content[0].text).not.toContain("private-key");
    expect(result.content[0].text).not.toContain("/tmp/private-key");
  });

  it("does not allow gitleaks allow comments to bypass scanning", async () => {
    const handler = mockPi();
    const result = await handler({
      toolName: "bash",
      input: { command: "cat secret" },
      content: [textBlock(`${stripeToken()} # gitleaks:allow`)],
    }, CTX);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("withheld");
  });
});

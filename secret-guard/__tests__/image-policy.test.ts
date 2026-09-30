import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import textOutputSecretGuard from "../src/index.js";

function mockHandler(): (...args: any[]) => any {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  textOutputSecretGuard(pi);
  return handlers.get("tool_result")!;
}

describe("text-output-secret-guard image policy", () => {
  it("passes image-only tool results through untouched", async () => {
    const handler = mockHandler();
    const image = {
      type: "image" as const,
      data: "aGVsbG8=",
      mimeType: "image/png",
    };

    const result = await handler(
      {
        toolName: "computer-use-linux",
        input: { action: "screenshot" },
        content: [image],
      },
      { cwd: process.cwd(), signal: undefined, ui: { notify: () => {} } },
    );

    expect(result).toBeUndefined();
  });
});

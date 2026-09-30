import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import secretGuard from "../src/index.js";
import { fakeKey } from "./fake-key.js";

const key = fakeKey();
const hasBetterleaks =
  existsSync("/home/linuxbrew/.linuxbrew/bin/betterleaks") ||
  spawnSync("betterleaks", ["--version"], { stdio: "ignore" }).status === 0;

function mockHandler(): (...args: any[]) => any {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  secretGuard(pi);
  return handlers.get("tool_result")!;
}

describe.skipIf(!hasBetterleaks)("integration", () => {
  it("withholds secrets even when UTF-8 precedes them", async () => {
    const handler = mockHandler();
    const result = await handler(
      {
        toolName: "bash",
        input: { command: "printf" },
        content: [{ type: "text", text: `😀 ${key}` }],
      },
      { cwd: process.cwd(), signal: undefined, ui: { notify: () => {} } },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).not.toContain(key);
  });
});

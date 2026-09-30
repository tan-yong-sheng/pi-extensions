import { describe, expect, it, mock, spyOn } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInputGuard } from "../src/adapters/input-guard.js";
import { registerToolOutputGuard } from "../src/adapters/tool-output-guard.js";
import { decideInput } from "../src/core/policy.js";

const CLEAN_TEXT = "hello world, nothing sensitive here";

function mockPi(event: string, register: (pi: ExtensionAPI, opts?: any) => void, opts?: any) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = {
    on(e: string, handler: (...args: any[]) => any) {
      handlers.set(e, handler);
    },
  } as unknown as ExtensionAPI;
  register(pi, opts);
  return handlers.get(event)!;
}

const ctx = (hasUI: boolean) =>
  ({
    cwd: process.cwd(),
    signal: undefined,
    hasUI,
    ui: {
      select: mock(async () => "Cancel & edit"),
      notify: mock(),
      setEditorText: mock(),
    },
  }) as any;

function captureStderr() {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write")
    .mockImplementation((chunk: any) => {
      lines.push(String(chunk));
      return true;
    });
  return { lines, restore: () => spy.mockRestore() };
}

describe("decideInput: strict changes only the unavailability path", () => {
  it("keeps failing open headless by default", () => {
    expect(decideInput({ clean: false, unavailable: true }, false)).toEqual({
      action: "continue",
    });
  });

  it("withholds an unavailable scan headless under strict", () => {
    expect(decideInput({ clean: false, unavailable: true }, false, true)).toEqual({
      action: "handled",
      reason: "unavailable",
    });
  });

  it("still continues a confirmed leak headless even under strict", () => {
    expect(decideInput({ clean: false }, false, true)).toEqual({ action: "continue" });
    expect(decideInput({ clean: true }, false, true)).toEqual({ action: "continue" });
  });

  it("is unchanged in the TUI", () => {
    expect(decideInput({ clean: false, unavailable: true }, true, false)).toEqual({
      action: "handled",
      reason: "unavailable",
    });
    expect(decideInput({ clean: false }, true, true)).toEqual({ action: "needs_dialog" });
  });
});

describe("input guard: strict headless", () => {
  const input = (opts?: any) =>
    mockPi("input", registerInputGuard, { getBin: () => null, ...opts });

  it("warns on stderr and continues when strict is off", async () => {
    const stderr = captureStderr();
    const handler = input({ strict: false });

    const result = await handler({ text: CLEAN_TEXT, source: "interactive" }, ctx(false));

    expect(result).toEqual({ action: "continue" });
    expect(stderr.lines.join("")).toContain("could not scan prompt");
    stderr.restore();
  });

  it("warns on stderr and withholds when strict is on", async () => {
    const stderr = captureStderr();
    const handler = input({ strict: true });

    const result = await handler({ text: CLEAN_TEXT, source: "interactive" }, ctx(false));

    expect(result).toEqual({ action: "handled" });
    // strict came from opts here, so the message must name the posture and not
    // blame PI_SECRET_GUARD_STRICT — a source the user never turned on.
    expect(stderr.lines.join("")).toContain("strict mode is enabled");
    expect(stderr.lines.join("")).not.toContain("PI_SECRET_GUARD_STRICT");
    stderr.restore();
  });

  it("never writes to stderr in the TUI (it would corrupt the display)", async () => {
    const stderr = captureStderr();
    const handler = input({ strict: true });
    const tuiCtx = ctx(true);

    await handler({ text: CLEAN_TEXT, source: "interactive" }, tuiCtx);

    expect(tuiCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("betterleaks error or missing"),
      "warning",
    );
    expect(stderr.lines).toEqual([]);
    stderr.restore();
  });
});

describe("tool-output guard: strict headless", () => {
  const toolResult = (opts?: any) =>
    mockPi("tool_result", registerToolOutputGuard, { getBin: () => null, ...opts });

  const event = {
    toolName: "read",
    input: { path: "note.txt" },
    content: [{ type: "text" as const, text: CLEAN_TEXT }],
  };

  it("warns on stderr and passes through when strict is off", async () => {
    const stderr = captureStderr();
    const handler = toolResult({ strict: false });

    const result = await handler(event, ctx(false));

    expect(result).toBeUndefined();
    expect(stderr.lines.join("")).toContain("could not scan tool output");
    stderr.restore();
  });

  it("withholds the result when strict is on", async () => {
    const stderr = captureStderr();
    const handler = toolResult({ strict: true });

    const result = await handler(event, ctx(false));

    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("withheld");
    stderr.restore();
  });
});

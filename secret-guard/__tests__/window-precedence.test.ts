import { describe, expect, it, mock, spyOn } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInputGuard } from "../src/adapters/input-guard.js";
import { MAX_SCAN_CHARS } from "../src/core/policy.js";

/**
 * Window aggregation precedence. An oversized prompt is scanned as head + tail in
 * separate processes, so a window set can be mixed: one window reports a leak while
 * another fails. A leak must outrank "unavailable" — otherwise a scanner timeout
 * downgrades a detected secret to "cannot tell", which fails open in headless.
 *
 * A real shell script stands in for betterleaks: it reads stdin and decides by
 * content, so which window reports what is deterministic rather than racy. This
 * file therefore holds no PEM marker and stays readable through path-keyed tools.
 */

const MARKER = "SECRET-MARKER-IN-TAIL-WINDOW";

function fakeScanner(): string {
  const dir = mkdtempSync(join(tmpdir(), "sg-precedence-"));
  const bin = join(dir, "scanner.sh");
  writeFileSync(
    bin,
    "#!/bin/sh\n" +
      "if grep -q '" + MARKER + "'; then exit 1; fi\n" + "exit 2\n",
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** Padding longer than MAX_SCAN_CHARS so the text splits into head + tail windows, with the marker only in the tail. */
const oversized = (): string => "A".repeat(MAX_SCAN_CHARS + 512) + " " + MARKER;

function mockPi(bin: string) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const select = mock(async () => "Cancel & edit");
  const notify = mock();
  const setEditorText = mock();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  registerInputGuard(pi, { getBin: () => bin, strict: false });
  return {
    handler: handlers.get("input")!,
    select,
    notify,
    setEditorText,
  };
}

const ctx = (ui: unknown, hasUI: boolean) =>
  ({ cwd: process.cwd(), signal: undefined, hasUI, ui }) as any;

function captureStderr() {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, "write")
    .mockImplementation((chunk: any) => {
      lines.push(String(chunk));
      return true;
    });
  return { text: () => lines.join(""), restore: () => spy.mockRestore() };
}

describe("window aggregation: a leak outranks an unavailable window", () => {
  it("TUI offers the secret dialog instead of the missing-scanner message", async () => {
    const { handler, select, setEditorText } = mockPi(fakeScanner());

    const result = await handler(
      { text: oversized(), source: "interactive" },
      ctx({ select, notify: () => {}, setEditorText }, true),
    );

    // The dialog is the whole point: the unavailable path would withhold silently.
    expect(select).toHaveBeenCalledTimes(1);
    expect(setEditorText).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ action: "handled" });
  });

  it("headless warns about a secret, not about a missing scanner", async () => {
    const stderr = captureStderr();
    const { handler, select } = mockPi(fakeScanner());

    const result = await handler(
      { text: oversized(), source: "interactive" },
      ctx({ select, notify: () => {}, setEditorText: () => {} }, false),
    );

    // Headless cannot dialog, so the message is the only signal — it must name the secret.
    expect(stderr.text()).toContain("potential secret detected");
    expect(stderr.text()).not.toContain("could not scan prompt");
    expect(select).not.toHaveBeenCalled();
    expect(result).toEqual({ action: "continue" });
    stderr.restore();
  });

  it("still reports unavailable when no window leaked", async () => {
    const stderr = captureStderr();
    const { handler, select } = mockPi(fakeScanner());

    // Oversized, but the marker sits past the tail window: every window fails.
    const result = await handler(
      { text: "A".repeat(MAX_SCAN_CHARS + 512) + " no marker here", source: "interactive" },
      ctx({ select, notify: () => {}, setEditorText: () => {} }, false),
    );

    expect(stderr.text()).toContain("could not scan prompt");
    expect(result).toEqual({ action: "continue" });
    stderr.restore();
  });
});

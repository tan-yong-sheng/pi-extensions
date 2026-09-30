import { describe, expect, it, mock, spyOn, beforeEach } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerInputGuard } from "../src/adapters/input-guard.js";
import { MAX_SCAN_CHARS, TAIL_SCAN_CHARS } from "../src/core/policy.js";

const CERT =
  "-----BEGIN CERTIFICATE-----\nMIIDQTCCAimgAwIBAgITBmyfz5m/jAo54vB4ikPmljZbyjANBgkqhkiG9w0BAQsFADA5\n-----END CERTIFICATE-----";

function mockPi(ui: {
  select?: (...args: any[]) => any;
  notify?: (...args: any[]) => any;
  setEditorText?: (...args: any[]) => any;
}): { handler: (...args: any[]) => any; ui: any } {
  const handlers = new Map<string, (...args: any[]) => any>();
  const mockUi = {
    select: ui.select ?? (async () => "Cancel & edit"),
    notify: ui.notify ?? (() => {}),
    setEditorText: ui.setEditorText ?? (() => {}),
  };
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  registerInputGuard(pi, { getBin: () => "/bin/true" });
  return { handler: handlers.get("input")!, ui: mockUi };
}

const baseCtx = (ui: any, hasUI = true) => ({
  cwd: process.cwd(),
  signal: undefined,
  hasUI,
  ui,
});

describe("input P2b CERT (prompt parity with tool-output)", () => {
  it("dialogs on CERT in TUI and restores on Cancel", async () => {
    const setEditorText = mock();
    const notify = mock();
    const select = mock(async () => "Cancel & edit");
    const { handler } = mockPi({ select, notify, setEditorText });
    const result = await handler(
      { text: CERT, source: "interactive" },
      baseCtx({ select, notify, setEditorText }, true),
    );
    expect(select).toHaveBeenCalledTimes(1);
    expect(setEditorText).toHaveBeenCalledWith(CERT);
    expect(result).toEqual({ action: "handled" });
  });

  it("Send anyway continues", async () => {
    const select = mock(async () => "Send anyway");
    const ui = { select, notify: () => {}, setEditorText: () => {} };
    const { handler } = mockPi(ui);
    const result = await handler(
      { text: CERT, source: "interactive" },
      baseCtx(ui, true),
    );
    expect(result).toEqual({ action: "continue" });
  });

  it("headless warns on stderr and continues (fail-open, same as leaks)", async () => {
    const notify = mock();
    const ui = { select: mock(), notify, setEditorText: mock() };
    const { handler } = mockPi(ui);
    const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
    const result = await handler(
      { text: CERT, source: "interactive" },
      baseCtx(ui, false),
    );
    // Headless binds a no-op UI, so the warning goes to stderr, not notify.
    expect(notify).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ action: "continue" });
    stderr.mockRestore();
  });
});

describe("input F1/F2 scan windows (oversized + partial key)", () => {
  function mockPiWithScanner(bin: string | null): (ui: any) => { handler: (...args: any[]) => any } {
    return (ui: any) => {
      const handlers = new Map<string, (...args: any[]) => any>();
      const pi = {
        on(event: string, handler: (...args: any[]) => any) {
          handlers.set(event, handler);
        },
      } as unknown as ExtensionAPI;
      registerInputGuard(pi, { getBin: () => bin });
      return { handler: handlers.get("input")! };
    };
  }

  function fakeLeakScanner(): string {
    // Leak iff the scanned window contains MARKER; doubles as the bin via a
    // tiny shell shim. Keeps the test hermetic (no betterleaks dependency).
    const dir = mkdtempSync(join(tmpdir(), "sg-fake-scan-"));
    const bin = join(dir, "fake-scan.sh");
    writeFileSync(
      bin,
      "#!/bin/sh\ninput=$(cat)\ncase \"$input\" in\n*MARKER*) exit 1;;\n*) exit 0;;\nesac\n",
    );
    chmodSync(bin, 0o755);
    return bin;
  }

  it("F1 scans the tail window: leak past 8KB is dialoged, not passed", async () => {
    const bin = fakeLeakScanner();
    const select = mock(async () => "Cancel & edit");
    const setEditorText = mock();
    const notify = mock();
    const { handler } = mockPiWithScanner(bin)({ select, notify, setEditorText });
    const text = "A".repeat(MAX_SCAN_CHARS + 100) + " MARKER ";
    const result = await handler(
      { text, source: "interactive" },
      baseCtx({ select, notify, setEditorText }, true),
    );
    expect(select).toHaveBeenCalledTimes(1);
    expect(setEditorText).toHaveBeenCalledWith(text);
    expect(result).toEqual({ action: "handled" });
  });

  it("F1 still passes oversized clean input without a dialog", async () => {
    const bin = fakeLeakScanner();
    const select = mock(async () => "Cancel & edit");
    const notify = mock();
    const { handler } = mockPiWithScanner(bin)({ select, notify, setEditorText: () => {} });
    const text = "A".repeat(MAX_SCAN_CHARS + TAIL_SCAN_CHARS + 100);
    const result = await handler(
      { text, source: "interactive" },
      baseCtx({ select, notify, setEditorText: () => {} }, true),
    );
    expect(select).not.toHaveBeenCalled();
    expect(result).toEqual({ action: "continue" });
  });

  it("F2 dialogs on a partial private-key head in the prompt", async () => {
    const select = mock(async () => "Cancel & edit");
    const setEditorText = mock();
    const notify = mock();
    const ui = { select, notify, setEditorText };
    const { handler } = mockPi(ui);
    const head = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...29 lines, no END"; // gitleaks:allow
    const result = await handler(
      { text: head, source: "interactive" },
      baseCtx(ui, true),
    );
    expect(select).toHaveBeenCalledTimes(1);
    expect(setEditorText).toHaveBeenCalledWith(head);
    expect(result).toEqual({ action: "handled" });
  });

  it("F2 warns headless on a partial private-key head", async () => {
    const notify = mock();
    const ui = { select: mock(), notify, setEditorText: mock() };
    const { handler } = mockPi(ui);
    const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
    const head = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...29 lines, no END";
    const result = await handler(
      { text: head, source: "interactive" },
      baseCtx(ui, false),
    );
    // Headless binds a no-op UI, so the warning goes to stderr, not notify.
    expect(notify).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toContain("partial private key");
    expect(result).toEqual({ action: "continue" });
    stderr.mockRestore();
  });
});

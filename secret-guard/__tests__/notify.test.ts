import { describe, expect, it, mock, spyOn } from "bun:test";
import { strictEnabled } from "../src/core/config.js";
import { notifyWarning } from "../src/core/notify.js";

describe("notifyWarning", () => {
  it("uses the UI notification when a dialog-capable UI is bound", () => {
    const notify = mock();
    const stderr = spyOn(process.stderr, "write").mockReturnValue(true);

    notifyWarning({ hasUI: true, ui: { notify } }, "leak detected");

    expect(notify).toHaveBeenCalledWith("leak detected", "warning");
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();
  });

  it("writes to stderr when hasUI is false (headless binds a no-op UI)", () => {
    const notify = mock();
    const stderr = spyOn(process.stderr, "write").mockReturnValue(true);

    notifyWarning({ hasUI: false, ui: { notify } }, "leak detected");

    expect(notify).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toContain("secret-guard: leak detected");
    stderr.mockRestore();
  });
});

describe("strictEnabled", () => {
  it("is off unless explicitly enabled", () => {
    expect(strictEnabled({})).toBe(false);
    expect(strictEnabled({ PI_SECRET_GUARD_STRICT: "" })).toBe(false);
    expect(strictEnabled({ PI_SECRET_GUARD_STRICT: "0" })).toBe(false);
    expect(strictEnabled({ PI_SECRET_GUARD_STRICT: "yes" })).toBe(false);
  });

  it("accepts 1 and true, case- and whitespace-tolerant", () => {
    expect(strictEnabled({ PI_SECRET_GUARD_STRICT: "1" })).toBe(true);
    expect(strictEnabled({ PI_SECRET_GUARD_STRICT: "true" })).toBe(true);
    expect(strictEnabled({ PI_SECRET_GUARD_STRICT: " TRUE " })).toBe(true);
  });
});

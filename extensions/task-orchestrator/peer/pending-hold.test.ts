// pending-hold.test.ts
//
// The hold reason of a pending inbound row decides how long the row
// survives and what a viewer is told about it.

import { describe, expect, test } from "bun:test";
import { BUSY_HOLD_TTL_MS, LATCH_HOLD_TTL_MS, QUEUE_TTL_MS } from "./protocol.ts";
import { holdField, holdFlags, holdKind, holdTtl } from "./pending-hold.ts";

describe("pending hold", () => {
	test("each reason keeps its own lifetime", () => {
		expect(holdTtl("held")).toBe(LATCH_HOLD_TTL_MS);
		expect(holdTtl("busy")).toBe(BUSY_HOLD_TTL_MS);
		expect(holdTtl(undefined)).toBe(QUEUE_TTL_MS);
	});

	test("a row written before the busy hold existed still belongs to the latch", () => {
		expect(holdKind({ held: true })).toBe("held");
		expect(holdKind({ hold: "busy" })).toBe("busy");
		expect(holdKind({})).toBeUndefined();
	});

	test("the hold field wins over the legacy flag", () => {
		expect(holdKind({ hold: "busy", held: true })).toBe("busy");
		expect(holdKind({ hold: "held", held: true })).toBe("held");
	});

	test("an unrecognized hold reads as no hold, never a long one", () => {
		expect(holdKind({ hold: "bogus" })).toBeUndefined();
		expect(holdKind({ hold: 1 })).toBeUndefined();
		// A bad `hold` does not fall back to the legacy flag: the row gets
		// the plain queue TTL, not the latch's.
		expect(holdKind({ hold: "bogus", held: true })).toBeUndefined();
	});

	test("the inbox flags name the wait", () => {
		expect(holdFlags({ hold: "held" })).toEqual({ held: true, busy: false });
		expect(holdFlags({ hold: "busy" })).toEqual({ held: false, busy: true });
		expect(holdFlags({})).toEqual({ held: false, busy: false });
		// A legacy row carries only the `held` flag; the inbox reads it the
		// same way `holdKind` does.
		expect(holdFlags({ held: true })).toEqual({ held: true, busy: false });
	});

	test("a plain queued row persists no hold field", () => {
		expect(holdField(undefined)).toEqual({});
		expect(holdField("busy")).toEqual({ hold: "busy" });
	});
});

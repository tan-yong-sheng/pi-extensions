// peer-params.test.ts
//
// The peer tool's parameter checks, without a live peer service.

import { describe, expect, test } from "bun:test";

import { peerParamRefusal } from "./peer-params.ts";
import { TARGET_FORMS } from "./refusal-text.ts";

describe("peerParamRefusal", () => {
	test("a complete send passes", () => {
		expect(peerParamRefusal({ action: "send", target: "alpha", message: "hi" })).toBeUndefined();
	});

	test("a missing target names the parameter and the accepted forms", () => {
		const refusal = peerParamRefusal({ action: "send", message: "hi" });
		expect(refusal).toContain("send requires target");
		expect(refusal).toContain(TARGET_FORMS);
	});

	test("a blank target is a missing target", () => {
		expect(peerParamRefusal({ action: "send", target: "   ", message: "hi" })).toContain("send requires target");
	});

	test("a missing message names the parameter", () => {
		expect(peerParamRefusal({ action: "send", target: "alpha" })).toBe("send requires message");
	});

	test("a missing id names the parameter for retry and cancel", () => {
		expect(peerParamRefusal({ action: "retry" })).toBe("retry requires id");
		expect(peerParamRefusal({ action: "cancel", id: "  " })).toBe("cancel requires id");
	});

	test("an id satisfies retry and cancel", () => {
		expect(peerParamRefusal({ action: "retry", id: "row-1" })).toBeUndefined();
		expect(peerParamRefusal({ action: "cancel", id: "row-1" })).toBeUndefined();
	});

	test("actions that take no parameter always pass", () => {
		for (const action of ["peers", "outbox", "inbox", "resume"]) {
			expect(peerParamRefusal({ action })).toBeUndefined();
		}
	});
});

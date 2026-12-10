// peer-params.test.ts
//
// The peer tool's parameter checks, without a live peer service.

import { describe, expect, test } from "bun:test";

import { peerParamRefusal, PEER_ACTIONS } from "./peer-params.ts";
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

	test("an unknown action names the action and the accepted actions", () => {
		const refusal = peerParamRefusal({ action: "sendd", target: "alpha", message: "hi" });
		expect(refusal).toContain('unknown action "sendd"');
		for (const action of PEER_ACTIONS) {
			expect(refusal).toContain(action);
		}
	});

	test("an unknown action is refused before the missing-parameter checks", () => {
		// Otherwise the caller sees "send requires target" for an action
		// that is not "send" at all.
		expect(peerParamRefusal({ action: "retryy" })).toContain('unknown action "retryy"');
	});

	test("an unknown action is echoed bounded and without control characters", () => {
		// The action is caller-supplied text shown in transcripts, so a
		// newline must not forge a second line and a long action must not
		// bloat the refusal.
		const refusal = peerParamRefusal({ action: "sendd\nInjected: line" });
		expect(refusal).toContain('unknown action "sendd Injected: line"');
		expect(refusal).not.toContain("\n");
		const long = peerParamRefusal({ action: "x".repeat(500) });
		expect(long).toContain(`unknown action "${"x".repeat(120)}"`);
		expect(long).not.toContain("x".repeat(121));
	});
});

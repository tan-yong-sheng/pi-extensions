// peer-params.test.ts
//
// The peer tool's parameter checks, without a live peer service.

import { describe, expect, test } from "bun:test";

import { flushPeerOutboxBestEffort, peerParamRefusal, PEER_ACTIONS, replayedPeerNote } from "./peer-params.ts";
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
});

describe("replayedPeerNote", () => {
	test("no replayed rows gives no note", () => {
		expect(replayedPeerNote([])).toBe("");
	});

	test("replayed rows are listed with their state", () => {
		const note = replayedPeerNote([
			{ row: { id: "row-1", state: "delivered" } },
			{ row: { id: "row-2", state: "refused" } },
		]);
		expect(note).toBe("Replayed 2 pending peer message(s): row-1 delivered, row-2 refused. ");
	});
});

describe("flushPeerOutboxBestEffort", () => {
	test("a refused call still replays due rows and reports them", async () => {
		const seen: (string | undefined)[] = [];
		const note = await flushPeerOutboxBestEffort(async (id) => {
			seen.push(id);
			return [{ row: { id: "row-1", state: "delivered" } }];
		}, "row-9");
		expect(seen).toEqual(["row-9"]);
		expect(note).toBe("Replayed 1 pending peer message(s): row-1 delivered. ");
	});

	test("a blank id flushes everything", async () => {
		const seen: (string | undefined)[] = [];
		await flushPeerOutboxBestEffort(async (id) => {
			seen.push(id);
			return [];
		}, "   ");
		expect(seen).toEqual([undefined]);
	});

	test("a flush failure still returns the empty note, not a throw", async () => {
		const note = await flushPeerOutboxBestEffort(async () => {
			throw new Error("outbox not running");
		}, "");
		expect(note).toBe("");
	});
});

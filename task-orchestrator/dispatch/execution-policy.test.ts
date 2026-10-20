import { describe, expect, test } from "bun:test";
import { ExecutionPolicy, duplicateBackgroundReason } from "./execution-policy.ts";

describe("duplicateBackgroundReason", () => {
	test("names the pueue id so the agent can inspect it directly", () => {
		const reason = duplicateBackgroundReason({ owner: "background", command: "sleep 60", taskId: 42 });
		expect(reason).toContain("pueue:42");
		expect(reason).toContain("bg_task action=status id=pueue:42");
	});

	test("degrades without an id instead of printing undefined", () => {
		const reason = duplicateBackgroundReason({ owner: "background", command: "sleep 60" });
		expect(reason).toContain("a background task");
		expect(reason).not.toContain("undefined");
	});
});

describe("duplicate lock check", () => {
	test("in-lock check blocks a concurrent same-text submit", () => {
		// Mirrors the ensureGroupAndRun closure in handleAction start:
		// live sync, then findBackground decides add vs refuse.
		const policy = new ExecutionPolicy();
		let adds = 0;
		const dispatch = (live: Array<{ id: number; command: string }>, cmd: string): string => {
			policy.syncBackground(live);
			const raced = policy.findBackground(cmd);
			if (raced) return duplicateBackgroundReason(raced);
			adds++;
			return `added:${adds}`;
		};
		expect(dispatch([{ id: 7, command: "sleep 60" }], "sleep 60")).toContain("pueue:7");
		expect(adds).toBe(0);
		expect(dispatch([], "sleep 60")).toBe("added:1");
		expect(adds).toBe(1);
	});
});

describe("duplicate policy", () => {
	test("same text collides, finished tasks stay re-runnable", () => {
		const policy = new ExecutionPolicy();
		policy.syncBackground([{ id: 7, command: "sleep 60" }]);
		// Whitespace-only difference still collides (no shell parsing).
		// Normalization is trim + line-ending only (no shell parsing):
		// surrounding whitespace collides, interior spacing does not.
		expect(policy.findBackground("  sleep 60\n")?.taskId).toBe(7);
		expect(policy.findBackground("sleep  60")).toBeUndefined();
		expect(policy.findBackground("sleep 60")?.taskId).toBe(7);
		expect(policy.findBackground("sleep 61")).toBeUndefined();
		// Clearing (task finished/cleaned) lifts the block: retry is legitimate.
		policy.syncBackground([]);
		expect(policy.findBackground("sleep 60")).toBeUndefined();
	});
});

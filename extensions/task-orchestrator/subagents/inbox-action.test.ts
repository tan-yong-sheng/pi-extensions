import { describe, expect, test } from "bun:test";
import { controlTargetId, parseInboxOp, runInboxAction } from "./inbox-action.ts";
import type { PueueTask } from "../model/task-state.ts";

// The control-channel action is shared by the `subagent` tool (primary
// surface) and `bg_task` (read-only fallback). These tests pin the
// behaviour both callers depend on.

const TASK: PueueTask = { id: 42, group: "g", status: "Running" } as PueueTask;

describe("parseInboxOp", () => {
	test("an absent op means read", () => {
		expect(parseInboxOp(undefined)).toEqual({ op: "read" });
	});
	test("read is read", () => {
		expect(parseInboxOp("read")).toEqual({ op: "read" });
	});
	test("steer, followup and close are accepted", () => {
		expect(parseInboxOp("steer")).toEqual({ op: "steer" });
		expect(parseInboxOp("followup")).toEqual({ op: "followup" });
		expect(parseInboxOp("close")).toEqual({ op: "close" });
	});
	test("an unknown op is an error, not a silent fallback to read", () => {
		// A typo must not look like a successful read — that would hide
		// the caller's mistake behind a plausible-looking result.
		const parsed = parseInboxOp("sterr");
		expect("error" in parsed).toBe(true);
		if ("error" in parsed) expect(parsed.error).toContain("sterr");
	});
});

describe("controlTargetId", () => {
	// execute() takes the inbox path only when this helper returns a
	// value, so a blank id must be undefined. The call card reads the
	// same helper, so the card and the execution decision cannot
	// disagree about which calls are control calls.
	test("a blank or whitespace-only id means no control call", () => {
		expect(controlTargetId({ id: "" })).toBeUndefined();
		expect(controlTargetId({ id: "   " })).toBeUndefined();
		expect(controlTargetId({})).toBeUndefined();
		expect(controlTargetId({ id: 42 })).toBeUndefined();
	});
	test("a real id is returned trimmed", () => {
		expect(controlTargetId({ id: "pueue:42" })).toBe("pueue:42");
		expect(controlTargetId({ id: "  pueue:42  " })).toBe("pueue:42");
	});
});

describe("runInboxAction op=read", () => {
	test("a shell task is refused with a reason naming the shell case", async () => {
		// No subagentAgent on the task -> control-client refuses it. The
		// caller must learn WHY, not get a plausible-looking empty status.
		const outcome = await runInboxAction({
			op: "read",
			task: TASK,
			numericId: 42,
			controlInboxOf: () => undefined,
			readLog: async () => "",
		});
		expect(outcome.refused).toBe(true);
		expect(outcome.text).toContain("shell task, not a subagent");
	});
});

describe("runInboxAction op=steer", () => {
	test("an empty message is refused with a reason", async () => {
		const outcome = await runInboxAction({
			op: "steer",
			task: TASK,
			numericId: 42,
			message: "   ",
			controlInboxOf: () => undefined,
			readLog: async () => "",
		});
		expect(outcome.refused).toBe(true);
		expect(outcome.text).toContain("empty");
	});
});

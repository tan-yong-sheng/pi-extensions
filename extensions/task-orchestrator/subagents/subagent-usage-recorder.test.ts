import { describe, expect, test } from "bun:test";
import {
	bindUsageRecorder,
	clearUsageRecorder,
	recordBackgroundUsage,
	recordForegroundUsage,
	recordSubagentLogUsage,
	type UsageRecord,
} from "./subagent-usage-recorder.ts";
import { GROUP, type PueueTask } from "../model/task-state.ts";

const SID = "recorder-session";

/** A `pi --mode json` stream carrying one assistant turn of `input` tokens. */
function stream(input: number): string {
	return (
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "magpie",
				model: "grok/grok-4.7",
				usage: {
					input,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: input + 5,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
				},
			},
		}) + "\n"
	);
}

function subagentTask(id: number, label = `pi-session:${SID};completion:follow-up;subagent:scout`): PueueTask {
	return {
		id,
		group: GROUP,
		status: { Done: { result: "success" } },
		label,
		command: "pi -p work",
		created_at: "2026-12-05T00:00:00Z",
	} as unknown as PueueTask;
}

/** Bind a recorder that collects records; returns the collector. */
function collect(): UsageRecord[] {
	const records: UsageRecord[] = [];
	bindUsageRecorder((record) => {
		records.push(record);
	});
	return records;
}

describe("recordBackgroundUsage", () => {
	test("records a subagent log's usage once per captured log", () => {
		const records = collect();
		const output = stream(100);
		expect(recordBackgroundUsage(1, output, { kind: "subagent", note: "scout" })).toBe(true);
		// The same log re-read (a re-enqueue) must not count the cost twice.
		expect(recordBackgroundUsage(1, output, { kind: "subagent", note: "scout" })).toBe(false);
		expect(records).toHaveLength(1);
		expect(records[0]?.usage.input).toBe(100);
		expect(records[0]?.note).toBe("scout");
		clearUsageRecorder();
	});

	test("a restarted task (same id, new log) is recorded again", () => {
		const records = collect();
		expect(recordBackgroundUsage(2, stream(100), { kind: "subagent" })).toBe(true);
		// `pueue restart` reuses the task id but overwrites the log: the
		// second run's usage is new spend and must not be deduped away.
		expect(recordBackgroundUsage(2, stream(250), { kind: "subagent" })).toBe(true);
		expect(records.map((r) => r.usage.input)).toEqual([100, 250]);
		clearUsageRecorder();
	});

	test("a shell log (no event stream) records nothing", () => {
		const records = collect();
		expect(recordBackgroundUsage(3, "plain output\nmore output\n", { kind: "subagent" })).toBe(false);
		expect(records).toHaveLength(0);
		clearUsageRecorder();
	});
});

describe("recordSubagentLogUsage", () => {
	test("records only tasks labelled as a subagent dispatch", () => {
		const records = collect();
		recordSubagentLogUsage(subagentTask(4), stream(40));
		recordSubagentLogUsage(
			subagentTask(5, `pi-session:${SID};completion:follow-up`),
			stream(40),
		);
		expect(records).toHaveLength(1);
		expect(records[0]?.note).toBe("scout");
		clearUsageRecorder();
	});
});

describe("recordForegroundUsage", () => {
	const assistant = (input: number, stopReason = "stop") => ({
		role: "assistant",
		provider: "magpie",
		model: "grok/grok-4.7",
		stopReason,
		usage: {
			input,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 5,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
		},
	});

	test("records one subagent entry named for the agent", () => {
		const records = collect();
		expect(recordForegroundUsage([assistant(30)], { kind: "subagent", note: "scout" })).toBe(true);
		expect(records).toHaveLength(1);
		expect(records[0]?.kind).toBe("subagent");
		expect(records[0]?.note).toBe("scout");
		expect(records[0]?.usage.input).toBe(30);
		clearUsageRecorder();
	});

	test("records a failed run's usage too (execute() records before the error branch)", () => {
		const records = collect();
		// A run that stopped on an error still spent tokens; the parent
		// session must account for them.
		expect(
			recordForegroundUsage([assistant(70, "error")], { kind: "subagent", note: "reviewer" }),
		).toBe(true);
		expect(records.map((r) => r.usage.input)).toEqual([70]);
		clearUsageRecorder();
	});

	test("an empty run records nothing", () => {
		const records = collect();
		expect(recordForegroundUsage([], { kind: "subagent", note: "scout" })).toBe(false);
		expect(records).toHaveLength(0);
		clearUsageRecorder();
	});
});

describe("a failing recorder", () => {
	test("returns false and reports the error instead of throwing", () => {
		const errors: unknown[] = [];
		bindUsageRecorder(
			() => {
				throw new Error("session is closing");
			},
			(error) => {
				errors.push(error);
			},
		);
		expect(recordBackgroundUsage(6, stream(10), { kind: "subagent" })).toBe(false);
		expect(errors).toHaveLength(1);
		clearUsageRecorder();
	});

	test("an unbound seam records nothing and does not throw", () => {
		clearUsageRecorder();
		expect(recordBackgroundUsage(7, stream(10), { kind: "subagent" })).toBe(false);
	});
});

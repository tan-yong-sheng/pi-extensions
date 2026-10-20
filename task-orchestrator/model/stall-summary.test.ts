import { describe, expect, test } from "bun:test";
import {
	formatStallAge,
	PARALLEL,
	STALL_AGENT_MS,
	STALL_COMMAND_MS,
	stallSummary,
	type PueueTask,
} from "./task-state.ts";

const NOW = Date.parse("2026-09-25T12:00:00Z");
const iso = (agoMs: number): string => new Date(NOW - agoMs).toISOString();

function running(id: number, startAgoMs: number, extra: Record<string, unknown> = {}): PueueTask {
	return {
		id,
		status: { Running: { start: iso(startAgoMs) } },
		created_at: iso(startAgoMs),
		command: `cmd-${id}`,
		...extra,
	} as unknown as PueueTask;
}

describe("unified parallel default", () => {
	test("PARALLEL defaults to 16 (single group carries shell + agents)", () => {
		expect(PARALLEL).toBe(16);
	});
});

describe("stall thresholds", () => {
	test("defaults are unified 15m shell / 15m agent (queued-only passive)", () => {
		expect(STALL_COMMAND_MS).toBe(15 * 60 * 1000);
		expect(STALL_AGENT_MS).toBe(15 * 60 * 1000);
	});
});

describe("stallSummary", () => {
	test("flags only running tasks past threshold, longest first", () => {
		const tasks = [
			running(1, 20 * 60 * 1000),
			running(2, 2 * 60 * 1000),
			running(3, 40 * 60 * 1000),
		];
		const summary = stallSummary(tasks, NOW);
		expect(summary.stalled.map((entry) => entry.id)).toEqual([3, 1]);
		expect(summary.running).toBe(3);
		expect(summary.queued).toBe(0);
	});

	test("boundary: exactly at threshold is quiet, 1ms over stalls", () => {
		expect(stallSummary([running(1, STALL_COMMAND_MS)], NOW).stalled).toEqual([]);
		expect(stallSummary([running(1, STALL_COMMAND_MS + 1)], NOW).stalled).toHaveLength(1);
	});

	test("queued/stashed/terminal never stall but still count", () => {
		const tasks = [
			{ id: 1, status: { Queued: {} }, command: "q" },
			{ id: 2, status: { Stashed: {} }, command: "s" },
			{ id: 3, status: { Done: { result: "success" } }, command: "d" },
		] as unknown as PueueTask[];
		const summary = stallSummary(tasks, NOW);
		expect(summary.stalled).toEqual([]);
		expect(summary.queued).toBe(2);
		expect(summary.running).toBe(0);
	});

	test("silent tasks are skipped (same rule as chain-graph)", () => {
		const tasks = [running(1, 60 * 60 * 1000), running(2, 60 * 60 * 1000)];
		const summary = stallSummary(tasks, NOW, (task) => task.id === 1);
		expect(summary.stalled.map((entry) => entry.id)).toEqual([2]);
		expect(summary.running).toBe(2);
	});

	test("agents and shell share the unified 15m threshold", () => {
		const tasks = [running(1, 10 * 60 * 1000), running(2, 20 * 60 * 1000)];
		// Both thresholds are 15m, so isAgent distinction no longer matters
		const shellStalled = stallSummary(tasks, NOW, () => false, () => false);
		const agentStalled = stallSummary(tasks, NOW, () => false, (task) => task.id === 1);
		expect(shellStalled.stalled.map((entry) => entry.id)).toEqual([2]);
		expect(agentStalled.stalled.map((entry) => entry.id)).toEqual([2]);
	});

	test("missing/malformed startedAt never stalls", () => {
		const tasks = [
			{ id: 1, status: { Running: {} }, command: "no-start" },
			{ id: 2, status: { Running: { start: "not-a-date" } }, command: "bad-start" },
			{ id: 3, status: "Running", command: "string-state" },
		] as unknown as PueueTask[];
		expect(stallSummary(tasks, NOW).stalled).toEqual([]);
	});
});

describe("formatStallAge", () => {
	test("renders minutes, hours, days", () => {
		expect(formatStallAge(10 * 60 * 1000)).toBe("10m");
		expect(formatStallAge(90 * 60 * 1000)).toBe("1h 30m");
		expect(formatStallAge(60 * 60 * 1000)).toBe("1h");
		expect(formatStallAge(25 * 60 * 60 * 1000)).toBe("1d");
	});
});

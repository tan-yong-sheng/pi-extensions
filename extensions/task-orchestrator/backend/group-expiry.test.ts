// Tests for the age-TTL group expiry decision (plan: "Stale session cleanup").
//
// The sweep's safety claim lives entirely in this function: it must never
// select a group holding in-flight work, never touch a preserved or foreign
// group, and must require the NEWEST row — not the oldest — to be past the TTL.

import { describe, expect, test } from "bun:test";
import { expiredGroups } from "./group-expiry.ts";
import type { PueueTask } from "../model/task-state.ts";

const NOW = Date.parse("2026-10-02T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const TTL = 3 * DAY;
const PREFIX = "pi-bg-tasks-";
const GROUP_A = "pi-bg-tasks-s-aaa";
const GROUP_B = "pi-bg-tasks-s-bbb";
const GROUP_LEGACY = "pi-bg-tasks-ccc";

type Status = Record<string, unknown>;

function done(endOffsetDays: number, extra: Status = {}): PueueTask {
	return {
		id: Math.floor(Math.abs(endOffsetDays) * 100) + 1,
		group: GROUP_A,
		status: { Done: { start: new Date(NOW - 5 * DAY).toISOString(), end: new Date(NOW + endOffsetDays * DAY).toISOString(), result: "Success" } },
		...extra,
	};
}

function running(group = GROUP_A): PueueTask {
	return { id: 900, group, status: { Running: { start: new Date(NOW).toISOString() } } };
}

function queued(group = GROUP_A): PueueTask {
	return { id: 901, group, status: { Queued: { enqueued_at: new Date(NOW).toISOString() } } };
}

function paused(group = GROUP_A): PueueTask {
	return { id: 902, group, status: { Paused: { start: new Date(NOW).toISOString() } } };
}

function stashed(group = GROUP_A): PueueTask {
	return { id: 903, group, status: { Stashed: { enqueued_at: new Date(NOW).toISOString() } } };
}

function input(tasks: PueueTask[], overrides: Partial<Parameters<typeof expiredGroups>[0]> = {}) {
	return {
		groups: [GROUP_A],
		tasks,
		preserve: new Set<string>(),
		prefix: PREFIX,
		nowMs: NOW,
		ttlMs: TTL,
		...overrides,
	};
}

describe("expiredGroups", () => {
	test("an empty group expires immediately, with no rows to lose", () => {
		const result = expiredGroups(input([], { groups: [GROUP_A, GROUP_B] }));
		expect(result).toEqual([{ group: GROUP_A, tasks: 0 }, { group: GROUP_B, tasks: 0 }]);
	});

	test("a group whose newest row is past the TTL expires", () => {
		const result = expiredGroups(input([done(-10), done(-4), done(-4.5)]));
		expect(result).toHaveLength(1);
		expect(result[0]?.group).toBe(GROUP_A);
		expect(result[0]?.tasks).toBe(3);
		expect(result[0]?.newestFinishedAt).toBe(new Date(NOW - 4 * DAY).toISOString());
	});

	test("one fresh row holds the whole group back (newest wins, not oldest)", () => {
		const result = expiredGroups(input([done(-40), done(-0.5)]));
		expect(result).toEqual([]);
	});

	test("the TTL boundary is exclusive: exactly at the cutoff is kept, one ms older expires", () => {
		expect(expiredGroups(input([done(-3)]))).toEqual([]);
		expect(expiredGroups(input([done(-3 - 1 / 86_400_000)]))).toHaveLength(1);
	});

	test("any active state blocks the group — running, paused, queued, and stashed", () => {
		expect(expiredGroups(input([done(-40), running()]))).toEqual([]);
		expect(expiredGroups(input([done(-40), paused()]))).toEqual([]);
		expect(expiredGroups(input([done(-40), queued()]))).toEqual([]);
		expect(expiredGroups(input([done(-40), stashed()]))).toEqual([]);
	});

	test("a lone paused or stashed row holds an otherwise expired group back", () => {
		expect(expiredGroups(input([done(-40), done(-40), paused()]))).toEqual([]);
		expect(expiredGroups(input([done(-40), done(-40), stashed()]))).toEqual([]);
	});

	test("failed rows expire on the same flat TTL as successes", () => {
		const failed: PueueTask = {
			id: 42,
			group: GROUP_A,
			status: { Done: { start: new Date(NOW - 9 * DAY).toISOString(), end: new Date(NOW - 5 * DAY).toISOString(), result: "Failed(1)" } },
		};
		expect(expiredGroups(input([failed]))).toHaveLength(1);
	});

	test("the current session's own groups are never expired, empty or not", () => {
		const result = expiredGroups(input([done(-40)], { preserve: new Set([GROUP_A, GROUP_B]) }));
		expect(result).toEqual([]);
	});

	test("foreign groups are never expired, even when empty and ancient", () => {
		const result = expiredGroups(input([], { groups: ["default", "prio-sched", GROUP_LEGACY] }));
		// GROUP_LEGACY still matches the pi- prefix: legacy session groups are
		// ours to clean, only non-session groups are off limits.
		expect(result.map((entry) => entry.group)).toEqual([GROUP_LEGACY]);
	});

	test("an inactive row with no parsable finish is treated as unknown age, not expired", () => {
		const noEnd: PueueTask = { id: 77, group: GROUP_A, status: { Done: { result: "Success" } } };
		const badEnd: PueueTask = { id: 78, group: GROUP_A, status: { Done: { end: "not-a-date" } } };
		expect(expiredGroups(input([noEnd]))).toEqual([]);
		expect(expiredGroups(input([badEnd]))).toEqual([]);
	});

	test("one undated row holds back the whole group, not just itself", () => {
		const undated: PueueTask = { id: 79, group: GROUP_A, status: { Done: { result: "Success" } } };
		expect(expiredGroups(input([done(-40), undated]))).toEqual([]);
	});

	test("rows are attributed to their own group only", () => {
		const other: PueueTask = { ...done(-40), group: GROUP_B };
		const result = expiredGroups(input([done(-40), other], { groups: [GROUP_A, GROUP_B] }));
		expect(result.map((entry) => entry.group).sort()).toEqual([GROUP_A, GROUP_B]);
	});

	test("a group with rows is not treated as empty just because another group has none", () => {
		const result = expiredGroups(input([done(-40)], { groups: [GROUP_A, GROUP_B] }));
		expect(result).toEqual([
			{ group: GROUP_A, tasks: 1, newestFinishedAt: new Date(NOW - 40 * DAY).toISOString() },
			{ group: GROUP_B, tasks: 0 },
		]);
	});
});
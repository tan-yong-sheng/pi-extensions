import { describe, expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { bgTasksTmpDir, listRowLine, pausedGroupsOf, stashedGroupsOf, taskActivity, taskTiming } from "./task-state.ts";

const NOW = Date.parse("2026-10-12T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

describe("taskActivity running bucket (issue #11)", () => {
	test("recent output shows seconds, distinct from started-age", () => {
		const task = {
			id: 1,
			status: { Running: {} },
			created_at: iso(NOW - 3 * 3_600_000),
		} as never;
	 expect(taskActivity(task, NOW, NOW - 20_000)).toEqual({ label: "Last active ", value: "20s ago" });
	});

	test("long-silent running shows large recency, not started-age", () => {
		const task = {
			id: 2,
			status: { Running: {} },
			created_at: iso(NOW - 3 * 3_600_000),
		} as never;
		expect(taskActivity(task, NOW, NOW - 15 * 60_000)).toEqual({ label: "Last active ", value: "15m ago" });
	});
});

describe("taskActivity fallback (issue #11)", () => {
	test("missing mtime or non-active state omits the row; future mtime clamps, never negative", () => {
		const runningNoMtime = { id: 8, status: { Running: {} } } as never;
		const done = { id: 9, status: { Done: { end: iso(NOW - 60_000), result: "Success" } } } as never;
		const queued = { id: 10, status: { Queued: {} }, created_at: iso(NOW - 60_000) } as never;
		const futureLog = { id: 11, status: { Running: {} } } as never;
		expect(taskActivity(runningNoMtime, NOW)).toBeUndefined();
		expect(taskActivity(done, NOW)).toBeUndefined();
		expect(taskActivity(queued, NOW)).toBeUndefined();
		expect(taskActivity(futureLog, NOW, NOW + 60_000)).toEqual({ label: "Last active ", value: "0s ago" });
	});
});

describe("taskActivity date-range guard (OCR robustness)", () => {
	test("out-of-range log mtime omits the row instead of throwing", () => {
		const running = { id: 11, status: { Running: {} } } as never;
		expect(taskActivity(running, NOW, 8.64e15 * 2)).toBeUndefined();
	});

	test("out-of-range nowMs omits the row instead of throwing", () => {
		const running = { id: 12, status: { Running: {} } } as never;
		expect(taskActivity(running, 8.64e15 * 2, NOW)).toBeUndefined();
	});
});

describe("bgTasksTmpDir", () => {
	test("creates an owner-only directory", () => {
		const dir = bgTasksTmpDir();
		const stat = lstatSync(dir);
		expect(stat.isDirectory()).toBe(true);
		expect(stat.mode & 0o777).toBe(0o700);
		const uid = process.getuid?.();
		if (typeof uid === "number") expect(stat.uid).toBe(uid);
	});
});

describe("taskTiming scheduledAt (delayed stash)", () => {
	test("reads the Stashed enqueue_at stamp; held/queued/running do not", () => {
		// pueue 4.0.4: Stashed carries `enqueue_at` (delayed) — the other
		// states spell it `enqueued_at` and never schedule a start.
		const at = iso(NOW + 40 * 60_000);
		const delayed = { id: 1, status: { Stashed: { enqueue_at: at } } } as never;
		const held = { id: 2, status: { Stashed: {} } } as never;
		const heldNull = { id: 3, status: { Stashed: { enqueue_at: null } } } as never;
		const queued = { id: 4, status: { Queued: { enqueued_at: iso(NOW) } } } as never;
		const running = { id: 5, status: { Running: { enqueued_at: iso(NOW), start: iso(NOW) } } } as never;
		expect(taskTiming(delayed).scheduledAt).toBe(at);
		expect(taskTiming(held).scheduledAt).toBeUndefined();
		expect(taskTiming(heldNull).scheduledAt).toBeUndefined();
		expect(taskTiming(queued).scheduledAt).toBeUndefined();
		expect(taskTiming(running).scheduledAt).toBeUndefined();
	});
});

describe("listRowLine", () => {
	test("a multi-line command stays one physical row, counted", () => {
		// The confirmed defect: the raw `.slice(0, 100)` passed the embedded
		// newline through, so row 2 rendered at column 0 with no `pueue:` prefix.
		const line = listRowLine({ id: "pueue:21", state: "running", command: "echo A\necho B\necho C" });
		expect(line).not.toContain("\n");
		expect(line).toBe("  pueue:21 [running] :: echo A (+2 lines)");
	});

	test("format contract: age, exit, and state/result stay in place", () => {
		expect(
			listRowLine({ id: "pueue:5", state: "done", result: "success", exitCode: 0, age: "3m", command: "true" }),
		).toBe("  pueue:5 [done/success] age=3m exit=0 :: true");
		expect(listRowLine({ id: "pueue:6", state: "queued", command: "sleep 1" })).toBe("  pueue:6 [queued] :: sleep 1");
	});

	test("long command is cut inside 100 chars with a mark, not mid-word", () => {
		const row = listRowLine({ id: "pueue:1", state: "done", command: "x".repeat(150) }).split(" :: ")[1]!;
		expect(row.length).toBeLessThanOrEqual(100);
		expect(row.endsWith("…")).toBe(true);
	});
});

describe("stashedGroupsOf (issue #29)", () => {
	const state = (tasks: Record<string, unknown>) => ({ tasks }) as never;
	const task = (id: number, group: string | undefined, stateName: string, payload: Record<string, unknown> = {}) => ({
		id,
		...(group === undefined ? {} : { group }),
		status: { [stateName]: payload },
	});

	test("collects every group holding a stashed task, and only those", () => {
		// Asymmetric on purpose: the scope filter (session label, working
		// directory) hides a stashed task from a caller's target list while
		// leaving it in the group `-g` selects, so the snapshot is read whole.
		// A fixture where every group holds both a stashed and a settled task
		// would still pass with the predicate inverted.
		const groups = stashedGroupsOf(
			state({
				"1": task(1, "pi-bg-tasks-s-only-stashed", "Stashed"),
				"2": task(2, "pi-bg-tasks-s-only-settled", "Done"),
				"3": task(3, "pi-bg-tasks-s-only-running", "Running"),
				"4": task(4, "pi-bg-tasks-s-mixed", "Done"),
				"5": task(5, "pi-bg-tasks-s-mixed", "Stashed"),
				"6": task(6, "pi-bg-tasks-s-delayed", "Stashed", { enqueue_at: "2026-10-20T12:00:00Z" }),
			}),
		);
		expect([...groups].sort()).toEqual([
			"pi-bg-tasks-s-delayed",
			"pi-bg-tasks-s-mixed",
			"pi-bg-tasks-s-only-stashed",
		]);
	});

	test("ignores a stashed task with no group, which no managed-group flag can select", () => {
		// Size, not contents: bun's `toEqual` ignores an `undefined` element, so
		// `[...groups]` compares equal to `[]` even with the type guard dropped.
		const groups = stashedGroupsOf(state({ "1": task(1, undefined, "Stashed") }));
		expect(groups.size).toBe(0);
	});

	test("an empty snapshot yields no groups", () => {
		expect(stashedGroupsOf({} as never).size).toBe(0);
	});
});

describe("pausedGroupsOf (issue #41)", () => {
	const state = (tasks: Record<string, unknown>) => ({ tasks }) as never;
	const task = (id: number, group: string | undefined, stateName: string) => ({
		id,
		...(group === undefined ? {} : { group }),
		status: { [stateName]: {} },
	});

	test("collects every group holding a paused task, and only those", () => {
		// Asymmetric on purpose: a group holding both a paused and a settled
		// task would still pass with the predicate inverted, and so would a
		// group holding only a paused task if the stashed set were returned.
		const groups = pausedGroupsOf(
			state({
				"1": task(1, "pi-bg-tasks-s-only-paused", "Paused"),
				"2": task(2, "pi-bg-tasks-s-only-done", "Done"),
				"3": task(3, "pi-bg-tasks-s-only-running", "Running"),
				"4": task(4, "pi-bg-tasks-s-mixed", "Done"),
				"5": task(5, "pi-bg-tasks-s-mixed", "Paused"),
				"6": task(6, "pi-bg-tasks-s-stashed", "Stashed"),
			}),
		);
		expect([...groups].sort()).toEqual([
			"pi-bg-tasks-s-mixed",
			"pi-bg-tasks-s-only-paused",
		]);
	});

	test("ignores a paused task with no group, which no managed-group flag can select", () => {
		// Size, not contents: bun's `toEqual` ignores an `undefined` element, so
		// `[...groups]` compares equal to `[]` even with the type guard dropped.
		const groups = pausedGroupsOf(state({ "1": task(1, undefined, "Paused") }));
		expect(groups.size).toBe(0);
	});

	test("an empty snapshot yields no groups", () => {
		expect(pausedGroupsOf({} as never).size).toBe(0);
	});
});

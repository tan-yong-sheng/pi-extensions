import { describe, expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { bgTasksTmpDir, listRowLine, taskActivity } from "./task-state.ts";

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

describe("taskActivity terminal bucket (issue #11)", () => {
	test("done/success shows completed from the end stamp", () => {
		const task = {
			id: 3,
			status: { Done: { end: iso(NOW - 2 * 60_000), result: "Success" } },
			created_at: iso(NOW - 3_600_000),
		} as never;
		expect(taskActivity(task, NOW)).toEqual({ label: "Completed   ", value: "2m ago" });
	});

	test("done/failed shows failed, killed shows stopped", () => {
		const failed = { id: 4, status: { Done: { end: iso(NOW - 5 * 60_000), result: "Failed" } } } as never;
		const killed = { id: 5, status: { Done: { end: iso(NOW - 5 * 60_000), result: "Killed" } } } as never;
		expect(taskActivity(failed, NOW)).toEqual({ label: "Failed      ", value: "5m ago" });
		expect(taskActivity(killed, NOW)).toEqual({ label: "Stopped     ", value: "5m ago" });
	});
});

describe("taskActivity queued bucket + fallback (issue #11)", () => {
	test("queued shows queued from created_at, stashed likewise", () => {
		const queued = { id: 6, status: { Queued: {} }, created_at: iso(NOW - 60_000) } as never;
		const stashed = { id: 7, status: { Stashed: {} }, created_at: iso(NOW - 60_000) } as never;
		expect(taskActivity(queued, NOW)).toEqual({ label: "Queued      ", value: "1m ago" });
		expect(taskActivity(stashed, NOW)).toEqual({ label: "Queued      ", value: "1m ago" });
	});

	test("missing/stale timestamps degrade gracefully: omit, never negative", () => {
		const runningNoMtime = { id: 8, status: { Running: {} } } as never;
		const doneNoEnd = { id: 9, status: { Done: { result: "Success" } } } as never;
		const futureEnd = { id: 10, status: { Done: { end: iso(NOW + 60_000), result: "Success" } } } as never;
		expect(taskActivity(runningNoMtime, NOW)).toBeUndefined();
		expect(taskActivity(doneNoEnd, NOW)).toBeUndefined();
		expect(taskActivity(futureEnd, NOW)).toEqual({ label: "Completed   ", value: "0s ago" });
	});
});

describe("taskActivity date-range guard (OCR robustness)", () => {
	test("out-of-range log mtime omits the row instead of throwing", () => {
		const running = { id: 11, status: { Running: {} } } as never;
		expect(taskActivity(running, NOW, 8.64e15 * 2)).toBeUndefined();
	});

	test("out-of-range nowMs omits the row instead of throwing", () => {
		const queued = { id: 12, status: { Queued: {} }, created_at: iso(NOW - 60_000) } as never;
		expect(taskActivity(queued, 8.64e15 * 2)).toBeUndefined();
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

import { afterEach, beforeEach, describe, expect, test, setSystemTime } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Scheduler } from "../lib/scheduler.ts";
import { schedulerDockLines } from "../lib/scheduler-dock.ts";
import type { ArmedSchedule } from "../lib/scheduler-status.ts";
import { fakeCtx, fakeHost, tick } from "./scheduler-helpers.ts";

// Pure renderer tests for the panel above the editor. The Scheduler-level
// dock-sink wiring lives in scheduler.test.ts next to the other sink tests.

describe("schedulerDockLines — the panel above the editor", () => {
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		strikethrough: (text: string) => text,
	} as unknown as Parameters<typeof schedulerDockLines>[2];

	// Frozen so the same-day / cross-day split cannot depend on when the suite
	// runs: noon on 2030-01-02, with the cross-day case on 2030-01-03.
	const NOW = new Date(2030, 0, 2, 12, 0, 0);
	beforeEach(() => setSystemTime(NOW));
	afterEach(() => setSystemTime());

	test("one line per armed item: what fires, when, and the prompt", () => {
		const fireAt = new Date(2030, 0, 2, 14, 37).getTime();
		const items: ArmedSchedule[] = [
			{ kind: "wakeup", prompt: "check the build", fireAt },
			{ kind: "loop", prompt: "ping", intervalSeconds: 540, fireAt: fireAt + 60_000 },
			{ kind: "self-paced", prompt: "keep going" },
		];
		const lines = schedulerDockLines(items, 100, theme);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe('* wakeup at 14:37 "check the build"');
		expect(lines[1]).toBe('~ loop every 9m | next 14:38 "ping"');
		// A self-paced loop is re-armed by the model, so it has no deadline.
		expect(lines[2]).toBe('~ self-paced loop "keep going"');
	});

	test("a due wakeup says now, and a fire on another day carries the date", () => {
		const later = new Date(2030, 0, 3, 0, 0).getTime();
		const lines = schedulerDockLines(
			[
				{ kind: "wakeup", prompt: "", fireAt: later, due: true },
				{ kind: "wakeup", prompt: "", fireAt: later },
			],
			100,
			theme,
		);
		expect(lines[0]).toBe("* wakeup now");
		// Not the frozen day, so the dock adds the date: a bare 00:00 would read as today.
		expect(lines[1]).toBe("* wakeup at 01-03 00:00");
	});

	test("the panel is capped at three items and clipped to the widget width", () => {
		const items: ArmedSchedule[] = Array.from({ length: 5 }, (_, i) => ({
			kind: "self-paced" as const,
			prompt: `item ${i} ${"x".repeat(200)}`,
		}));
		const lines = schedulerDockLines(items, 40, theme);
		expect(lines).toHaveLength(3);
		for (const line of lines) {
			// truncateToWidth appends ANSI resets, so measure visible columns.
			expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		}
	});

	test("control characters in a prompt cannot reach the widget", () => {
		const lines = schedulerDockLines(
			[{ kind: "self-paced", prompt: "a\u0007b\u001Bc" }],
			100,
			theme,
		);
		// replaceControlCharacters turns them into spaces rather than stripping.
		expect(lines[0]).toContain('"a b c"');
		expect(lines[0]).not.toMatch(/[\u0000-\u001f]/);
	});

	test("a long prompt is ellipsized to the prompt budget, not just the width", () => {
		const lines = schedulerDockLines([{ kind: "self-paced", prompt: "y".repeat(80) }], 200, theme);
		// MAX_PROMPT_CHARS is 48: 45 characters plus the "..." ellipsis.
		expect(lines[0]).toContain(`${"y".repeat(45)}...`);
		expect(lines[0]).not.toContain("y".repeat(46));
	});
});

describe("Scheduler — the dock sink", () => {
	test("arming emits the items once, disarming emits undefined", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => seen.push(items));

		// Arming runs several refreshStatus() passes internally; the dock must
		// still emit a single snapshot, not one per pass.
		scheduler.scheduleWakeup(30, "check the build", fakeCtx({ idle: true }));
		const armed = seen.filter((items) => items !== undefined);
		expect(armed).toHaveLength(1);
		expect(armed[0]?.[0]).toMatchObject({ kind: "wakeup", prompt: "check the build" });

		scheduler.stopAll();
		expect(seen.at(-1)).toBeUndefined();
	});

	test("a pending wakeup does not re-emit on the 1s footer ticker", async () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => seen.push(items));
		scheduler.scheduleWakeup(120, "x", fakeCtx({ idle: true }));

		const afterArm = seen.length;
		await tick(1_200);
		expect(seen.length).toBe(afterArm);
		scheduler.stopAll();
	});

	test("the dock re-emits when the armed set changes, not when it does not", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => seen.push(items));

		scheduler.startLoop(60, "again", fakeCtx({ idle: true }));
		const afterLoop = seen.length;
		// A 60s loop cannot tick inside this test, so the only thing that can
		// move the dock is the wakeup arming beside it.
		scheduler.scheduleWakeup(30, "check the build", fakeCtx({ idle: true }));
		expect(seen.length).toBe(afterLoop + 1);
		expect(seen.at(-1)?.map((item) => item.kind)).toEqual(["wakeup", "loop"]);
		scheduler.stopAll();
	});

	test("a replacement sink receives the current items immediately", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const first: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => first.push(items));
		scheduler.scheduleWakeup(120, "still armed", fakeCtx({ idle: true }));

		// /reload swaps the UI object, so the sink is replaced while work is
		// armed. The new sink must not wait for the next change: it would render
		// nothing at all until then.
		const second: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => second.push(items));
		expect(second).toHaveLength(1);
		expect(second[0]?.map((item) => item.kind)).toEqual(["wakeup"]);
		expect(second[0]?.[0]).toMatchObject({ prompt: "still armed" });
		scheduler.stopAll();
	});
});

import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { schedulerDockLines } from "../lib/scheduler-dock.ts";
import type { ArmedSchedule } from "../lib/scheduler-status.ts";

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

	test("one line per armed item: what fires, when, and the prompt", () => {
		const fireAt = new Date(2030, 0, 2, 14, 37).getTime();
		const items: ArmedSchedule[] = [
			{ kind: "wakeup", prompt: "check the build", fireAt },
			{ kind: "loop", prompt: "ping", intervalSeconds: 540, fireAt: fireAt + 60_000 },
			{ kind: "self-paced", prompt: "keep going" },
		];
		const lines = schedulerDockLines(items, 100, theme);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe('⏱ wakeup at 14:37 "check the build"');
		expect(lines[1]).toBe('↻ loop every 9m · next 14:38 "ping"');
		// A self-paced loop is re-armed by the model, so it has no deadline.
		expect(lines[2]).toBe('↻ self-paced loop "keep going"');
	});

	test("a due wakeup says now, and an empty prompt adds no quotes", () => {
		const lines = schedulerDockLines(
			[
				{ kind: "wakeup", prompt: "", fireAt: 1, due: true },
				{ kind: "wakeup", prompt: "", fireAt: 1 },
			],
			100,
			theme,
		);
		expect(lines[0]).toBe("⏱ wakeup now");
		expect(lines[1]).toBe("⏱ wakeup at 00:00");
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
});


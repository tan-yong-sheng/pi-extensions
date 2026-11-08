import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { TaskInspector } from "./background-task-inspector.ts";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { buildDetailsRows } from "./overlay-details.ts";

/**
 * Regressions from the operator's screenshots v6/v7.
 *
 * v7 showed `Details · #778` at the bottom of a short overlay with its fields
 * cut off. Reproduced at 9ce757c: at 20 rows the stacked layout gave Details
 * three rows — a heading and nothing else. Two separate causes were fixed
 * since: Details pages at narrow widths, and no pane renders a heading it
 * cannot follow with a line.
 *
 * These assert the property the screenshots violated: with Details open, the
 * pane must show at least one FIELD (not just its heading), at every terminal
 * size where the overlay can be drawn at all.
 */

const theme = { fg: (_c: string, v: string) => v, bold: (v: string) => v } as unknown as Theme;
const metrics = {
	visibleWidth,
	truncate: (v: string, w: number, e: string) => (w <= 0 ? "" : v.length <= w ? v : v.slice(0, Math.max(0, w - e.length)) + e),
	wrap: (v: string, w: number) => {
		if (w <= 0) return [];
		const out: string[] = [];
		for (const line of v.split("\n")) {
			if (line.length <= w) { out.push(line); continue; }
			for (let i = 0; i < line.length; i += w) out.push(line.slice(i, i + w));
		}
		return out;
	},
};

const NOW = "2026-10-22T00:00:00.000Z";
const task = (id: number) => ({
	id, group: "g", status: { Done: { result: "Success", start: NOW, end: NOW } },
	label: "pi-session:s;subagent:scout;completion:follow-up",
	command: "subagent scout", original_command: "pi x", path: "/tmp", created_at: NOW,
});

type TestInspector = {
	expanded: boolean;
	loading: boolean;
	selected: number;
	tasks: ReturnType<typeof task>[];
	timer: ReturnType<typeof setInterval>;
	output: string;
	detailsScroll: number;
	refresh(): Promise<void>;
	render(width: number): string[];
};

async function frame(cols: number, rows: number, detailsScroll = 0) {
	const tasks = [task(778), task(777)];
	const state = new TaskInspector(
		theme,
		() => {},
		new FakeTaskBackend(tasks as never, {}),
		() => {},
		undefined,
		() => rows,
	) as unknown as TestInspector;
	clearInterval(state.timer);
	await state.refresh();
	state.loading = false;
	state.tasks = tasks;
	state.selected = 0;
	state.expanded = true;
	state.output = "line";
	state.detailsScroll = detailsScroll;
	return (state.render(cols) as string[]).map((line) =>
		line.replace(/\u001b\[[0-9;]*m/g, ""),
	);
}

describe("screenshot v7: Details fields are never cut off", () => {
	test("a heading is always followed by at least one field", async () => {
		for (const rows of [10, 12, 14, 16, 18, 20, 24, 30, 40]) {
			for (const cols of [80, 100, 120, 140]) {
				const out = await frame(cols, rows);
				const at = out.findIndex((line) => line.includes("Details · #"));
				expect({ cols, rows, heading: at >= 0 }).toEqual({
					cols,
					rows,
					heading: true,
				});
				const fields = out.slice(at + 1)
					.filter((line) =>
						!line.includes("Output") && !line.includes("Recent Logs"),
					);
				expect(fields.some((line) => line.includes("Status"))).toBe(true);
			}
		}
	});

	test("the overlay is never an empty box: a task is always shown", async () => {
		for (const rows of [5, 6, 7, 8, 9, 10]) {
			const out = await frame(80, rows);
			const content = out.slice(1, out.length - 1)
				.filter((line) => line.replace(/[│\s]/g, "") !== "");
			expect({ rows, shown: content.length >= 1 }).toEqual({
				rows,
				shown: true,
			});
			// At six rows the content is ONE row, and the Details pane spends it
			// on the task's state: the pinned heading ("Details · #778") would
			// be a label with nothing under it, so the state row wins instead.
			// From seven rows on the heading is back, and it names the task.
			if (rows === 6) {
				// The one row is the task's state, not merely "some content":
				// without this the test would still pass if the pane rendered
				// an unrelated row.
				expect(out.some((line) => line.includes("Status") || line.includes("Completed"))).toBe(true);
			}
			expect(out.some((line) => line.includes("#778"))).toBe(rows >= 7);
		}
	});

	test("a scrolled one-row Details pane still shows the task's state", async () => {
		// The lone row of a one-row pane is the task's state. A scrolled pane
		// that landed on an output row would hide the only thing that says
		// what the task is doing — and the scroll is the user's own doing.
		const out = await frame(80, 6, Number.MAX_SAFE_INTEGER);

		expect(out.some((line) => line.includes("Status"))).toBe(true);
		// The output row is what the scroll would have landed on instead.
		expect(out.some((line) => line.replace(/[│\s]/g, "") === "line")).toBe(false);
	});
});

describe("status row fits the pane", () => {
	test("a multi-day runtime wraps instead of overflowing", () => {
		const start = new Date(Date.now() - 3 * 86_400_000).toISOString();
		const long = { ...task(1), status: { Running: { start } } } as never;

		for (const width of [30, 40, 52, 64]) {
			const rows = buildDetailsRows({
				task: long, siblings: [], theme, metrics, width,
				output: "", pendingReason: null, loading: false, activityMtime: undefined,
			});
			const worst = Math.max(...rows.map((r) => metrics.visibleWidth(r)));
			expect({ width, fits: worst <= width }).toEqual({ width, fits: true });
		}
	});
});

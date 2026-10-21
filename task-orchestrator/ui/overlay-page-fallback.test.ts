import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { TaskInspector } from "./background-task-inspector.ts";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { twoPaneSplit, TWO_PANE_MIN_INNER_WIDTH } from "./overlay-budget.ts";

/**
 * The two shapes a narrow terminal can produce:
 *
 * - Too narrow to split, Details closed → one full-width list.
 * - Too narrow to split, Details OPEN → Details on its own full-height PAGE
 *   (the list is not shown). Esc collapses back, which is the same key that
 *   closes an expanded task, so the page needs no new binding.
 *
 * Plus the honesty rule: a pane that cannot show a heading AND one line of
 * content renders nothing, rather than a heading over empty space.
 */

const theme = { fg: (_c: string, v: string) => v, bold: (v: string) => v } as unknown as Theme;

const NOW = "2026-10-22T00:00:00.000Z";
const task = (id: number) => ({
	id, group: "g", status: { Done: { result: "Success", start: NOW, end: NOW } },
	label: "pi-session:s;subagent:scout;completion:follow-up",
	command: "subagent scout", original_command: "pi x", path: "/tmp", created_at: NOW,
});

async function view(cols: number, rows: number, expanded: boolean) {
	const tasks = [task(781), task(780), task(779)];
	const i: any = new TaskInspector(theme, () => {}, new FakeTaskBackend(tasks as never, {}), () => {}, undefined, () => rows);
	clearInterval(i.timer);
	await i.refresh();
	i.loading = false;
	i.tasks = tasks;
	i.selected = 0;
	i.expanded = expanded;
	i.output = "log a\nlog b";
	return (i.render(cols) as string[]).map((l) => l.replace(/\u001b\[[0-9;]*m/g, ""));
}

const hasList = (rows: string[]) => rows.some((l) => /Agents \(\d+\)/.test(l));
const hasDetails = (rows: string[]) => rows.some((l) => l.includes("Details · #781"));

describe("full-height Details page on a narrow terminal", () => {
	test("a narrow terminal with Details open shows Details only", async () => {
		// 90 columns is below the 95-column gate.
		expect(twoPaneSplit(90 - 3)).toBeNull();
		const rows = await view(90, 40, true);

		expect(hasDetails(rows)).toBe(true);
		expect(hasList(rows)).toBe(false);
	});

	test("the page uses the full content height, not a share of it", async () => {
		// The point of the page: a narrow terminal gives Details the WHOLE
		// height instead of a sliver under a stacked list.
		const rows = await view(90, 40, true);
		const detailsStart = rows.findIndex((l) => l.includes("Details · #781"));
		const bodyRows = rows.filter((l) => l.includes("│")).length;

		// Details starts at the top of the CONTENT area (after the 3-row header
		// band and its spacer) and runs to the bottom border.
		expect(detailsStart).toBeLessThanOrEqual(4);
		expect(bodyRows).toBeGreaterThanOrEqual(10);
	});

	test("collapsing returns to the list", async () => {
		const tasks = [task(1)];
		const i: any = new TaskInspector(theme, () => {}, new FakeTaskBackend(tasks as never, {}), () => {}, undefined, () => 40);
		clearInterval(i.timer);
		await i.refresh();
		i.tasks = tasks;
		i.selected = 0;
		i.expanded = true;
		i.handleInput("\u001b");
		const rows = (i.render(90) as string[]).map((l: string) => l.replace(/\u001b\[[0-9;]*m/g, ""));

		expect(i.expanded).toBe(false);
		expect(hasList(rows)).toBe(true);
	});

	test("a wide terminal still splits rather than paging", async () => {
		const rows = await view(140, 40, true);

		expect(hasList(rows)).toBe(true);
		expect(hasDetails(rows)).toBe(true);
	});

	test("a 110-column terminal splits, which is the operator's window", async () => {
		// The regression that started this: 90% of 110 leaves 96 content columns.
		expect(twoPaneSplit(TWO_PANE_MIN_INNER_WIDTH)).not.toBeNull();
		const rows = await view(110, 40, true);

		expect(hasList(rows)).toBe(true);
		expect(hasDetails(rows)).toBe(true);
	});
});

describe("Details never renders a heading with nothing under it", () => {
	test("a budget with room for one body line shows that line", async () => {
		const rows = await view(90, 8, true);
		const start = rows.findIndex((l) => l.includes("Details · #781"));

		expect(start).toBeGreaterThanOrEqual(0);
		// At least one line after the heading, before the bottom border.
		expect(rows.length - 1 - start).toBeGreaterThanOrEqual(1);
	});

	test("a budget with no room for a body line renders no heading at all", async () => {
		// 6 terminal rows leaves a 4-row budget: frame + title, nothing else.
		const rows = await view(90, 6, true);

		expect(hasDetails(rows)).toBe(false);
		expect(rows.some((l) => !/[╭╰]/.test(l) && l.includes("Details"))).toBe(false);
	});

	test("no pager ever reads '1-0 of'", async () => {
		for (const termRows of [6, 7, 8, 9, 10, 12]) {
			const rows = await view(90, termRows, true);

			expect(rows.some((l) => /1-0 of/.test(l))).toBe(false);
		}
	});
});

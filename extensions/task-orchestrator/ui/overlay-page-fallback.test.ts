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

type TestInspector = {
	expanded: boolean;
	loading: boolean;
	selected: number;
	tasks: ReturnType<typeof task>[];
	timer: ReturnType<typeof setInterval>;
	output: string;
	handleInput(key: string): void;
	refresh(): Promise<void>;
	render(width: number): string[];
};

async function view(cols: number, rows: number, expanded: boolean) {
	const tasks = [task(781), task(780), task(779)];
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
	state.expanded = expanded;
	state.output = Array.from({ length: 30 }, (_, index) => `log ${index}`)
		.join("\n");
	return (state.render(cols) as string[]).map((line) =>
		line.replace(/\u001b\[[0-9;]*m/g, ""),
	);
}

const hasList = (rows: string[]) => rows.some((l) => /Subagents \(\d+\)/.test(l));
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
		const detailsStart = rows.findIndex((line) =>
			line.includes("Details · #781"),
		);
		const bottom = rows.findIndex((line) => line.includes("╰"));
		const body = rows.slice(detailsStart + 1, bottom)
			.filter((line) => line.replace(/[│\s]/g, "") !== "");

		expect(detailsStart).toBeLessThanOrEqual(4);
		expect(body.length).toBeGreaterThanOrEqual(20);
		expect(body.some((line) => line.includes("log 0"))).toBe(true);
	});

	test("collapsing returns to the list", async () => {
		const tasks = [task(1)];
		const i = new TaskInspector(theme, () => {}, new FakeTaskBackend(tasks as never, {}), () => {}, undefined, () => 40) as unknown as TestInspector;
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
		const shared = rows.find((line) =>
			line.includes("Details · #781") && line.includes("Subagents ("),
		);

		expect(hasList(rows)).toBe(true);
		expect(hasDetails(rows)).toBe(true);
		expect(shared).toBeDefined();
	});

	test("a 110-column terminal splits, which is the operator's window", async () => {
		// The regression that started this: 90% of 110 leaves 96 content columns.
		expect(twoPaneSplit(TWO_PANE_MIN_INNER_WIDTH)).not.toBeNull();
		const rows = await view(110, 40, true);
		const shared = rows.find((line) =>
			line.includes("Details · #781") && line.includes("Subagents ("),
		);

		expect(hasList(rows)).toBe(true);
		expect(hasDetails(rows)).toBe(true);
		expect(shared).toBeDefined();
	});
});

describe("Details never renders a heading with nothing under it", () => {
	test("a budget with room for one body line shows that line", async () => {
		const rows = await view(90, 8, true);
		const start = rows.findIndex((l) => l.includes("Details · #781"));

		expect(start).toBeGreaterThanOrEqual(0);
		// At least one line after the heading, before the bottom border.
		expect(rows.length - 1 - start).toBeGreaterThanOrEqual(1);
		// ...and that line is a Details FIELD, not another section heading
		// or the pager: a heading over an empty body is the defect.
		const body = rows.slice(start + 1)
			.filter((line) => line.replace(/[│\s]/g, "") !== "");
		expect(body.some((line) => line.includes("Status"))).toBe(true);
	});

	test("a budget with no room for a body line renders no heading at all", async () => {
		// 6 terminal rows leaves a 4-row budget: frame + title, nothing else.
		const rows = await view(90, 6, true);

		expect(hasDetails(rows)).toBe(false);
		expect(rows.some((l) => !/[╭╰]/.test(l) && l.includes("Details"))).toBe(false);
	});

	test("pager boundaries are reachable and never read 1-0", async () => {
		for (const termRows of [6, 7, 8, 9, 10, 12, 14, 20]) {
			const rows = await view(90, termRows, true);
			const pager = rows.find((line) =>
				line.includes("↕") && line.includes(" of "),
			);

			expect(rows.some((line) => /1-0 of/.test(line))).toBe(false);
			if (termRows >= 12) expect(pager).toBeDefined();
		}
	});
});

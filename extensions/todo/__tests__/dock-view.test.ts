import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatDockHeader, renderDockLines } from "../dock-view.ts";
import type { TodoState } from "../types.ts";

const fakeTheme: any = {
	fg: (_col: string, val: string) => val,
	bold: (val: string) => val,
	strikethrough: (val: string) => val,
};

describe("dock view formatting", () => {
	const sampleState: TodoState = {
		nextId: 4,
		items: [
			{ id: 1, text: "Explore architecture", status: "completed" },
			{ id: 2, text: "Write reducer", status: "in_progress" },
			{ id: 3, text: "Ship unit tests", status: "pending" },
		],
	};

	test("hides widget (returns undefined) when items list is empty", () => {
		const empty: TodoState = { nextId: 1, items: [] };
		expect(renderDockLines(empty, fakeTheme, 80)).toBeUndefined();
	});

	test("renders header with counts", () => {
		const header = formatDockHeader(sampleState, fakeTheme, false);
		expect(header).toContain("☑ Plan");
		expect(header).toContain("1/3 done");
		expect(header).toContain("1 active");
		expect(header).toContain("1 left");
		expect(header).toContain("[- collapse]");
	});

	test("appends the toggle command hint to the header", () => {
		const header = formatDockHeader(sampleState, fakeTheme, false, "/todos");
		expect(header).toContain("[- collapse]");
		expect(header).toContain("/todos");
	});

	test("renders items when expanded", () => {
		const lines = renderDockLines(sampleState, fakeTheme, 80, { collapsed: false });
		expect(lines).toBeDefined();
		expect(lines?.length).toBe(4); // 1 header + 3 items
		expect(lines?.[1]).toContain("#1");
		expect(lines?.[1]).toContain("✓");
		expect(lines?.[2]).toContain("#2");
		expect(lines?.[2]).toContain("◐");
		expect(lines?.[3]).toContain("#3");
		expect(lines?.[3]).toContain("○");
	});

	test("marks the dependency edges on both sides", () => {
		const state: TodoState = {
			nextId: 3,
			items: [
				{ id: 1, text: "Design", status: "completed" },
				{ id: 2, text: "Write code", status: "pending", blockedBy: [1] },
			],
		};

		const lines = renderDockLines(state, fakeTheme, 80, { collapsed: false });
		expect(lines?.[1]).toContain("blocks #2");
		expect(lines?.[2]).toContain("blocked by #1");
	});

	test("renders only header when collapsed", () => {
		const lines = renderDockLines(sampleState, fakeTheme, 80, { collapsed: true });
		expect(lines).toBeDefined();
		expect(lines?.length).toBe(1);
		expect(lines?.[0]).toContain("[+ expand]");
	});

	test("strips terminal control bytes from task text and cancellation notes", () => {
		const hostile: TodoState = {
			nextId: 5,
			items: [
				{ id: 1, text: "Pending\x1b[2J\x9b text", status: "pending" },
				{ id: 2, text: "Active\x07 text", status: "in_progress" },
				{ id: 3, text: "Done text", status: "completed" },
				{ id: 4, text: "Abandoned", status: "cancelled", note: "bad\x1b[31m reason\x07\x9b" },
			],
		};
		const lines = renderDockLines(hostile, fakeTheme, 80, { collapsed: false }) ?? [];
		expect(lines).toHaveLength(5);
		for (const line of lines) {
			expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
		}
		const rendered = lines.join("\n");
		expect(rendered).toContain("Pending");
		expect(rendered).toContain("Active");
		expect(rendered).toContain("bad");
		expect(rendered).toContain("reason");
	});

	test("keeps the cancellation reason visible when the task label is long", () => {
		const width = 60;
		const state: TodoState = {
			nextId: 2,
			items: [
				{
					id: 1,
					text: "Explore the architecture of the entire codebase before touching anything",
					status: "cancelled",
					note: "blocked upstream",
				},
			],
		};
		const lines = renderDockLines(state, fakeTheme, width, { collapsed: false }) ?? [];
		const itemLine = lines[1] ?? "";
		expect(itemLine).toContain("blocked upstream");
		expect(visibleWidth(itemLine)).toBeLessThanOrEqual(width);
	});

	test("truncates every line to the requested width", () => {
		const width = 24;
		const wideState: TodoState = {
			nextId: 4,
			items: [
				{ id: 1, text: "Explore the architecture of the whole system", status: "in_progress" },
				{ id: 2, text: "Write the reducer with exhaustive transition tests", status: "pending" },
			],
		};

		const lines = renderDockLines(wideState, fakeTheme, width, { collapsed: false });
		expect(lines).toBeDefined();
		for (const line of lines ?? []) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});
});

describe("dock dependency markers", () => {
	test("keeps the line within the width when the marker cannot fit", () => {
		const state = {
			nextId: 3,
			items: [
				{ id: 1, text: "Design", status: "completed" as const, blockedBy: [2] },
				{ id: 2, text: "Code", status: "pending" as const, blockedBy: [1] },
			],
		};
		const lines = renderDockLines(state, fakeTheme, 20);
		expect(lines).toBeDefined();
		for (const line of lines ?? []) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(20);
		}
		// The marker must not survive by eating the task: at this width it is
		// dropped, so the id and a readable label stay on the line.
		const taskLine = lines?.[2] ?? "";
		expect(taskLine).not.toContain("blocked by");
		expect(taskLine).toContain("#2");
		expect(taskLine.length).toBeGreaterThan(6);
	});
});

describe("dock dependency markers on a cancelled task", () => {
	test("keeps the cancellation reason visible", () => {
		const state = {
			nextId: 3,
			items: [
				{ id: 1, text: "Design", status: "cancelled" as const, note: "superseded", blockedBy: [2] },
				{ id: 2, text: "Code", status: "pending" as const, blockedBy: [1] },
			],
		};
		const lines = renderDockLines(state, fakeTheme, 60) ?? [];
		expect(lines[1]).toContain("superseded");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		}
	});
});

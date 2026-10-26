import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { composeFrame, frameTailRows, type FrameInput } from "./overlay-frame.ts";
import { twoPaneSplit } from "./overlay-budget.ts";

/** Identity theme: these tests assert layout, so colour must not add width. */
// Identity theme for layout assertions: a fake `Theme` (the host supplies a
// real one at runtime), so the frame sees colour functions that add no width.
const theme = { fg: (_c: string, v: string) => v, bold: (v: string) => v } as unknown as Theme;
/** Mirrors pi-tui's behaviour for the parts this module uses. */
const metrics = {
	visibleWidth: (v: string) => v.length,
	truncate: (v: string, w: number, e: string) => (w <= 0 ? "" : v.length <= w ? v : e ? v.slice(0, w - e.length) + e : v.slice(0, w)),
	wrap: (v: string, w: number) => (w <= 0 ? [] : [v.slice(0, w)]),
};

const base = (over: Partial<FrameInput> = {}): FrameInput => ({
	theme,
	metrics,
	innerWidth: 40,
	rightPadding: 1,
	pane: null,
	title: "Tasks · Current session (2)",
	frame: { top: true, title: true, bottom: true },
	hint: "w/s move · Enter details",
	topSpacer: true,
	listRows: ["row a", "row b"],
	detailRows: [],
	contentRows: 2,
	tail: [],
	bottomSpacer: true,
	...over,
});

describe("composeFrame: one column", () => {
	test("every line is exactly the reserved width", () => {
		const lines = composeFrame(base());

		for (const line of lines) expect(line.length).toBe(42);
	});

	test("content rows reserve the right padding inside the border", () => {
		const lines = composeFrame(base({ listRows: ["x".repeat(40)] }));
		const row = lines.find((line) => line.includes("x"))!;

		expect(row).toMatch(/x │$/);
		expect(row.length).toBe(42);
	});

	test("header, hint, spacer, content, spacer, rule in order", () => {
		const lines = composeFrame(base()).map((l) => l.replace(/│/g, "|"));

		expect(lines[0]!.startsWith("╭")).toBe(true);
		expect(lines[1]).toContain("Tasks · Current session (2)");
		expect(lines[2]).toContain("w/s move");
		expect(lines[3]!.replace(/\|/g, "").trim()).toBe(""); // spacer: borders only
		expect(lines[4]).toContain("row a");
		expect(lines[5]).toContain("row b");
		expect(lines[6]!.replace(/\|/g, "").trim()).toBe(""); // spacer
		expect(lines[7]!.startsWith("╰")).toBe(true);
	});

	test("a null hint and a disabled spacer drop those rows", () => {
		const lines = composeFrame(base({ hint: null, topSpacer: false, bottomSpacer: false }));

		expect(lines.join("\n")).not.toContain("w/s move");
		// top rule, title, 2 content, bottom rule.
		expect(lines.length).toBe(5);
	});

	test("content rows are exactly the rows the caller supplied", () => {
		// Stacked mode concatenates list then Details, so the frame is as tall as
		// the content the caller windowed — not a padded column of blanks.
		const lines = composeFrame(base({ listRows: ["only one"], contentRows: 4 }));

		for (const line of lines) expect(line.length).toBe(42);
		const framed = lines.filter((l) => l.startsWith("│"));
		// title, hint, spacer, 1 content, spacer
		expect(framed.length).toBe(5);
	});
});

describe("composeFrame: two panes", () => {
	// Derive the split from the real allocator so the fixture cannot encode an
	// impossible geometry: list + separator + details must equal
	// innerWidth - rightPadding.
	const INNER = 120;
	const PANE = twoPaneSplit(INNER - 1)!;
	const twoPane = (over: Partial<FrameInput> = {}): FrameInput =>
		base({ innerWidth: INNER, pane: PANE, listRows: ["L1", "L2"], detailRows: ["D1", "D2"], ...over });

	test("both cells appear on the same row, separated", () => {
		const lines = composeFrame(twoPane());
		const content = lines.find((l) => l.includes("L1"))!;

		expect(content).toContain("D1");
		expect(content.match(/│/g)!.length).toBe(3);
	});

	test("rows are aligned by index", () => {
		const lines = composeFrame(twoPane());
		// Rows: rule, title, hint, spacer, L1/D1, L2/D2, spacer, rule.
		const second = lines[5]!;

		expect(second).toContain("L2");
		expect(second).toContain("D2");
	});

	test("every line still fills the reserved width exactly", () => {
		const lines = composeFrame(twoPane());

		for (const line of lines) expect(line.length).toBe(INNER + 2);
	});

	test("a missing right cell keeps both separators and the width", () => {
		const lines = composeFrame(twoPane({ detailRows: ["D1"] }));
		const row = lines.find((l) => l.includes("L2"))!;

		expect(row.match(/│/g)!.length).toBe(3);
		expect(row.length).toBe(INNER + 2);
	});

	test("the pane share plus the separator plus padding equals the inner width", () => {
		const pane = PANE;
		const lines = composeFrame(twoPane({ listRows: ["a"], detailRows: ["b"], contentRows: 1 }));
		const content = lines.find((l) => l.includes("a"))!;

		// 1 (left border) + list + 1 (sep) + (details + padding) + 1 (right border)
		expect(content.length).toBe(1 + pane.list + 1 + pane.details + 1 + 1);
		expect(content.length).toBe(INNER + 2);
	});
});

describe("frameTailRows", () => {
	test("tail rows span the inner width and are framed", () => {
		const rows = frameTailRows([" error ", " prompt "], theme, metrics, 40, 1);

		for (const row of rows) expect(row.length).toBe(42);
		expect(rows[0]).toContain("error");
	});

	test("an over-long tail row is clipped, not spilled past the border", () => {
		const rows = frameTailRows(["x".repeat(100)], theme, metrics, 40, 1);

		expect(rows[0]!.length).toBe(42);
	});
});

describe("composeFrame contract", () => {
	test("a confirmation tail stays inside a three-row budget", () => {
		const tail = frameTailRows(["", "Confirm?"], theme, metrics, 40, 1);
		const lines = composeFrame(base({ tail, maxRows: 3 }));

		expect(lines.length).toBe(3);
		expect(lines.some((line) => line.includes("Confirm?"))).toBe(true);
	});

	test("stacked mode is as tall as its content, not as tall as the budget", () => {
		// 1 top rule + 1 title + 1 hint + 1 spacer + N content + 1 spacer + 1 rule.
		// A short list must not be padded out to `contentRows`.
		const lines = composeFrame(base({ contentRows: 5, listRows: ["a", "b"] }));

		expect(lines.length).toBe(6 + 2);
	});

	test("two-pane mode IS as tall as the budget, because both panes are windowed to it", () => {
		const lines = composeFrame(base({ pane: { list: 15, details: 24 }, listRows: ["a"], detailRows: ["b"], contentRows: 4 }));

		expect(lines.length).toBe(6 + 4);
	});

	test("an empty tail adds no rows", () => {
		const withTail = composeFrame(base({ tail: frameTailRows([""], theme, metrics, 40, 1) }));
		const without = composeFrame(base());

		expect(withTail.length - without.length).toBe(1);
	});
});

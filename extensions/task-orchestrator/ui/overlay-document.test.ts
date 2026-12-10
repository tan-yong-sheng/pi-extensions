import { describe, expect, test } from "bun:test";
import {
	buildDocument,
	cursorRow,
	firstSectionIndex,
	jumpSection,
	moveCursor,
	rowIndexOfMessage,
	rowIndexOfPeer,
	rowIndexOfTask,
	viewport,
	type DocRow,
} from "./overlay-document.ts";

function task(id: number, text = `task ${id}`): DocRow {
	return { kind: "task", id: `task:${id}`, text, taskId: id };
}

function peer(instanceId: string): DocRow {
	return { kind: "peer", id: `peer:${instanceId}`, text: `peer ${instanceId}`, peerInstanceId: instanceId };
}

function message(id: string): DocRow {
	return { kind: "message", id: `msg:${id}`, text: `message ${id}`, messageId: id };
}

function section(id: string, title: string, rows: DocRow[]): DocRow[] {
	return buildDocument([{ id, title, rows }]);
}

describe("buildDocument", () => {
	test("keeps section order and drops empty sections", () => {
		const rows = buildDocument([
			{ id: "agents", title: " Subagents (1)", rows: [task(1)] },
			{ id: "empty", title: " Peers (0)", rows: [] },
			{ id: "shell", title: " Shell commands (1)", rows: [task(2)] },
		]);
		expect(rows.map((row) => row.id)).toEqual([
			"section:agents",
			"task:1",
			"section:shell",
			"task:2",
		]);
		expect(rows[0]!.kind).toBe("section");
		expect(rows[0]!.title).toBe(" Subagents (1)");
		expect(rows[0]!.text).toBe(" Subagents (1)");
	});

	test("a section without a title contributes only its rows", () => {
		const rows = buildDocument([{ id: "agents", title: "", rows: [task(1)] }]);
		expect(rows.map((row) => row.id)).toEqual(["task:1"]);
	});

	test("an empty document is empty", () => {
		expect(buildDocument([])).toEqual([]);
	});
});

describe("moveCursor", () => {
	const rows = [
		...section("agents", " Subagents (1)", [task(1)]),
		...section("shell", " Shell commands (1)", [task(2)]),
		...section("peers", " Peers (2)", [peer("a1b2c3d4"), peer("e5f6a7b8")]),
	];

	test("moves one data row at a time and skips section headers", () => {
		const start = rows.findIndex((row) => row.kind === "task");
		const after = moveCursor(rows, start, 1);
		expect(rows[after]!.kind).toBe("task");
		expect(rows[after]!.taskId).toBe(2);
	});

	test("stops at the first and last data rows", () => {
		const first = rows.findIndex((row) => row.kind === "task");
		expect(moveCursor(rows, first, -1)).toBe(first);
		const last = rows.length - 1;
		expect(moveCursor(rows, last, 1)).toBe(last);
	});

	test("wraps from the last data row to the first when asked", () => {
		const first = rows.findIndex((row) => row.kind === "task");
		const last = rows.length - 1;
		expect(moveCursor(rows, last, 1, { wrap: true })).toBe(first);
		expect(moveCursor(rows, first, -1, { wrap: true })).toBe(last);
	});

	test("wrapping skips section headers", () => {
		const last = rows.length - 1;
		const wrapped = moveCursor(rows, last, 1, { wrap: true });
		expect(rows[wrapped]!.kind).not.toBe("section");
	});

	test("a delta of zero keeps the cursor", () => {
		expect(moveCursor(rows, 2, 0)).toBe(2);
	});

	test("an empty document has no cursor", () => {
		expect(moveCursor([], 0, 1)).toBe(0);
	});
});

describe("jumpSection", () => {
	const rows = [
		...section("agents", " Subagents (1)", [task(1)]),
		...section("shell", " Shell commands (1)", [task(2)]),
		...section("peers", " Peers (1)", [peer("a1b2c3d4")]),
	];

	test("forward jumps to the first row of the next section, not its header", () => {
		const from = rows.findIndex((row) => row.kind === "task");
		const to = jumpSection(rows, from, 1);
		// 3A: headers are labels, never cursor stops.
		expect(rows[to]!.kind).toBe("task");
		expect(rows[to]!.text).toBe("task 2");
	});

	test("backward jumps to the first row of the previous section, not its header", () => {
		const from = rows.findIndex((row) => row.kind === "peer");
		const to = jumpSection(rows, from, -1);
		expect(rows[to]!.kind).toBe("task");
		expect(rows[to]!.text).toBe("task 2");
	});

	test("wraps around at the edges instead of stopping", () => {
		const firstData = rows.findIndex((row) => row.kind !== "section");
		const last = rows.length - 1;
		// Forward from the last row lands on the first section's first data row.
		expect(jumpSection(rows, last, 1)).toBe(firstData);
		// Backward from the first data row lands on the last section's first data row.
		expect(jumpSection(rows, firstData, -1)).toBe(rows.findIndex((row) => row.kind === "peer"));
		// Backward from a section header itself wraps the same way.
		const firstHeader = rows.findIndex((row) => row.kind === "section");
		expect(jumpSection(rows, firstHeader, -1)).toBe(rows.findIndex((row) => row.kind === "peer"));
	});

	test("wrap skips lead rows, which carry no data", () => {
		// The real document prepends summary/empty lead rows (kind "section"
		// with no rows under them). Wrap must land on data, never on a lead.
		const withLead: DocRow[] = [
			{ kind: "section", id: "section:summary", title: " Tasks (1)", text: " Tasks (1)" },
			{ kind: "section", id: "section:summary-gap", text: "" },
			...rows,
		];
		const firstData = withLead.findIndex((row) => row.kind !== "section");
		const last = withLead.length - 1;
		expect(jumpSection(withLead, last, 1)).toBe(firstData);
		expect(jumpSection(withLead, firstData, -1)).toBe(withLead.findIndex((row) => row.kind === "peer"));
	});

	test("a document with no data row keeps the cursor instead of landing on a header", () => {
		// Lead-only document: every row is a header (summary/empty/gap), so
		// there is nothing to jump to. Wrapping must not park the cursor on a
		// header.
		const leadOnly: DocRow[] = [
			{ kind: "section", id: "section:summary", title: " Tasks (0)", text: " Tasks (0)" },
			{ kind: "section", id: "section:summary-gap", text: "" },
			{ kind: "section", id: "section:empty", title: " Nothing running.", text: " Nothing running." },
		];
		expect(jumpSection(leadOnly, 0, 1)).toBe(0);
		expect(jumpSection(leadOnly, leadOnly.length - 1, -1)).toBe(leadOnly.length - 1);
	});
});

describe("viewport", () => {
	const rows = [
		...section("shell", " Shell commands (4)", [task(1), task(2), task(3), task(4)]),
	];

	test("returns every row when the document fits", () => {
		const view = viewport(rows, 0, 10);
		expect(view.start).toBe(0);
		expect(view.lines.length).toBe(rows.length);
	});

	test("scrolls the smallest amount that keeps the cursor visible", () => {
		const view = viewport(rows, 3, 2);
		expect(view.start).toBe(2);
		expect(view.lines).toEqual(["task 2", "task 3"]);
	});

	test("scrolls back up when the cursor moves above the window", () => {
		const view = viewport(rows, 0, 2, 3);
		expect(view.start).toBe(0);
		expect(view.lines).toEqual([" Shell commands (4)", "task 1"]);
	});

	test("a cursor below the document start cannot scroll past the end", () => {
		const view = viewport(rows, 99, 2);
		expect(view.start).toBe(3);
	});

	test("the first data row of the first block reopens the lead rows and header", () => {
		// The document's lead rows (summary, its gap) and the first section
		// header are all section-kind, so the cursor cannot rest on them: its
		// topmost stop is the first task row. Without the block-top floor a
		// deep scroll comes back to that row and strands all three above the
		// fold with no key able to reach them.
		const doc: DocRow[] = [
			{ kind: "section", id: "section:summary", title: " Background 2 active", text: " Background 2 active" },
			{ kind: "section", id: "section:summary-gap", text: "" },
			...section("subagents", " Subagents (4)", [task(1), task(2), task(3), task(4)]),
			{ kind: "section", id: "section:shell-gap", text: "" },
			...section("shell", " Shell commands (3)", [task(5), task(6), task(7)]),
		];
		// Deep scroll, then the cursor back on the first data row (index 3).
		const view = viewport(doc, 3, 4, 8);
		expect(view.start).toBe(0);
		expect(view.lines).toEqual([
			" Background 2 active",
			"",
			" Subagents (4)",
			"task 1",
		]);
	});

	test("the first data row of a later block reopens on its own header", () => {
		const doc: DocRow[] = [
			{ kind: "section", id: "section:summary", title: " Background 2 active", text: " Background 2 active" },
			{ kind: "section", id: "section:summary-gap", text: "" },
			...section("subagents", " Subagents (4)", [task(1), task(2), task(3), task(4)]),
			{ kind: "section", id: "section:shell-gap", text: "" },
			...section("shell", " Shell commands (3)", [task(5), task(6), task(7)]),
		];
		// Index 9 is the first shell task; its block top is the gap row (7),
		// so the window opens on the separator + header instead of the row.
		const view = viewport(doc, 9, 4, 10);
		expect(view.start).toBe(7);
		expect(view.lines).toEqual(["", " Shell commands (3)", "task 5", "task 6"]);
	});

	test("a cursor mid-block still scrolls to the cursor alone", () => {
		const doc: DocRow[] = [
			{ kind: "section", id: "section:summary", title: " Background 2 active", text: " Background 2 active" },
			{ kind: "section", id: "section:summary-gap", text: "" },
			...section("subagents", " Subagents (4)", [task(1), task(2), task(3), task(4)]),
			{ kind: "section", id: "section:shell-gap", text: "" },
			...section("shell", " Shell commands (3)", [task(5), task(6), task(7)]),
		];
		// Index 5 is the third subagent task: a data row sits above it, so the
		// block-top floor does not apply and the window opens on the cursor.
		const view = viewport(doc, 5, 4, 8);
		expect(view.start).toBe(5);
		expect(view.lines).toEqual(["task 3", "task 4", "", " Shell commands (3)"]);
	});

	test("a first block one window above the cursor scrolls up but keeps the cursor visible", () => {
		// The block's lead run (summary + gap + header) is three rows and the
		// window is three rows: the header cannot share the window with the
		// cursor row and the lead run below it. The window scrolls up as far
		// as it can without losing the cursor: it opens on the gap, shows
		// the header, and keeps the cursor row as the last row.
		const doc: DocRow[] = [
			{ kind: "section", id: "section:summary", title: " Background 2 active", text: " Background 2 active" },
			{ kind: "section", id: "section:summary-gap", text: "" },
			...section("subagents", " Subagents (4)", [task(1), task(2), task(3), task(4)]),
		];
		// top = 0, cursor = 3, height = 3: the cursor can only sit in the
		// window if start >= 1, so the window opens on the gap row (1).
		const view = viewport(doc, 3, 3, 5);
		expect(view.start).toBe(1);
		expect(view.lines).toEqual(["", " Subagents (4)", "task 1"]);
	});

	test("a cursor past the end of the document scrolls to the end without a floor", () => {
		// The cursor is clamped by the callers, but viewport() must not fall
		// over on an out-of-range index: the floor reads rows[cursor - 1], so
		// it has to survive a cursor past the last row.
		const doc: DocRow[] = [
			{ kind: "section", id: "section:summary", title: " Background 2 active", text: " Background 2 active" },
			{ kind: "section", id: "section:summary-gap", text: "" },
			...section("subagents", " Subagents (4)", [task(1), task(2), task(3), task(4)]),
		];
		const view = viewport(doc, doc.length + 5, 3, 0);
		expect(view.start).toBe(doc.length - 3);
		expect(view.lines.length).toBe(3);
	});

	test("an empty document or height renders nothing", () => {
		expect(viewport([], 0, 5).lines).toEqual([]);
		expect(viewport(rows, 0, 0).lines).toEqual([]);
	});
});

describe("row lookups", () => {
	const rows = [
		...section("shell", " Shell commands (1)", [task(7)]),
		...section("peers", " Peers (1)", [peer("a1b2c3d4")]),
		...section("messages", " Messages (1)", [message("m1")]),
	];

	test("finds rows by identity, not position", () => {
		expect(rowIndexOfTask(rows, 7)).toBe(1);
		expect(rowIndexOfPeer(rows, "a1b2c3d4")).toBe(3);
		expect(rowIndexOfMessage(rows, "m1")).toBe(5);
		expect(rowIndexOfMessage(rows, "nope")).toBe(-1);
		expect(rowIndexOfTask(rows, 999)).toBe(-1);
	});

	test("the first section header is found", () => {
		expect(firstSectionIndex(rows)).toBe(0);
		expect(firstSectionIndex([task(1)])).toBe(-1);
	});

	test("cursorRow clamps to the document", () => {
		expect(cursorRow(rows, 99)!.id).toBe(rows[rows.length - 1]!.id);
		expect(cursorRow([], 0)).toBeUndefined();
	});
});

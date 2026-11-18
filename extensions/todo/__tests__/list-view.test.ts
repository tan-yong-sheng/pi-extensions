import { describe, expect, test } from "bun:test";
import { formatTodoList } from "../list-view.ts";
import type { TodoState } from "../types.ts";

describe("formatTodoList", () => {
	test("says so when there are no tasks", () => {
		expect(formatTodoList({ items: [], nextId: 1 })).toBe("No tasks.");
	});

	test("lists every task with its id and status", () => {
		const state: TodoState = {
			nextId: 4,
			items: [
				{ id: 1, text: "Read the code", status: "completed" },
				{ id: 2, text: "Write the test", status: "in_progress" },
				{ id: 3, text: "Ship it", status: "pending" },
			],
		};

		const out = formatTodoList(state);
		expect(out).toContain("3 task(s)");
		expect(out).toContain("1 completed");
		expect(out).toContain("1 in progress");
		expect(out).toContain("1 pending");
		expect(out).toContain("#1 [completed] Read the code");
		expect(out).toContain("#2 [in_progress] Write the test");
		expect(out).toContain("#3 [pending] Ship it");
	});

	test("keeps one line per task when the text carries newlines", () => {
		const state: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "first\nsecond", status: "pending" }],
		};

		const out = formatTodoList(state);
		const body = out.slice(out.indexOf("\n") + 1);
		expect(body.split("\n")).toHaveLength(1);
		// The newline becomes a space: folding to nothing would weld two words.
		expect(body).toContain("first second");
	});

	test("keeps one line per task when the text is over the per-task cap", () => {
		const state: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "A".repeat(380), status: "pending" }],
		};

		const out = formatTodoList(state);
		const body = out.slice(out.indexOf("\n") + 1);
		expect(body.split("\n")).toHaveLength(1);
		expect(body).toContain("truncated");
	});

	test("counts cancelled tasks in the header", () => {
		const state: TodoState = {
			nextId: 3,
			items: [
				{ id: 1, text: "Dropped", status: "cancelled", note: "superseded" },
				{ id: 2, text: "Done", status: "completed" },
			],
		};

		const out = formatTodoList(state);
		expect(out).toContain("2 task(s)");
		expect(out).toContain("1 cancelled");
		expect(out).toContain("1 completed");
	});

	test("strips control bytes but keeps the line structure", () => {
		const state: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "esc\x1b[31m and bel\x07", status: "pending" }],
		};

		const out = formatTodoList(state);
		expect(out).not.toContain("\x1b");
		expect(out).not.toContain("\x07");
		expect(out).toContain("#1 [pending] esc[31m and bel");
	});

	test("shows the cancel reason", () => {
		const state: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "Blocked task", status: "cancelled", note: "no API key" }],
		};

		expect(formatTodoList(state)).toContain("#1 [cancelled] Blocked task (reason: no API key)");
	});

	test("omits an empty cancel reason", () => {
		const state: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "Blocked task", status: "cancelled", note: "   " }],
		};

		expect(formatTodoList(state)).toContain("#1 [cancelled] Blocked task");
		expect(formatTodoList(state)).not.toContain("reason:");
	});

	test("shows the dependency edges on both sides", () => {
		const state: TodoState = {
			nextId: 3,
			items: [
				{ id: 1, text: "Design", status: "completed" },
				{ id: 2, text: "Write code", status: "pending", blockedBy: [1] },
			],
		};

		const listing = formatTodoList(state);
		expect(listing).toContain("#1 [completed] Design [blocks #2]");
		expect(listing).toContain("#2 [pending] Write code [blocked by #1]");
	});

	test("bounds the whole listing and says how many tasks were left out", () => {
		const items = Array.from({ length: 500 }, (_, i) => ({
			id: i + 1,
			text: `Task ${i + 1}`,
			status: "pending" as const,
		}));
		const out = formatTodoList({ items, nextId: 501 });

		expect(out.length).toBeLessThanOrEqual(2000);
		expect(out).toContain("500 task(s)");

		// Every task is either rendered or counted as dropped: nothing vanishes.
		const rendered = out.split("\n").filter((line) => line.startsWith("#")).length;
		const dropped = Number(/\.\.\. and (\d+) more task/.exec(out)?.[1] ?? 0);
		expect(rendered + dropped).toBe(500);
		expect(dropped).toBeGreaterThan(0);
	});

	test("keeps a task line within the cap, prefix included", () => {
		// "#1 [pending] " is 13 chars, so the text budget is 200 - 13 = 187.
		const fits: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "B".repeat(187), status: "pending" }],
		};
		const over: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "B".repeat(188), status: "pending" }],
		};

		const fitsLine = formatTodoList(fits).split("\n")[1]!;
		const overLine = formatTodoList(over).split("\n")[1]!;

		expect(fitsLine).not.toContain("truncated");
		expect(fitsLine.length).toBeLessThanOrEqual(200);
		expect(overLine).toContain("truncated");
		expect(overLine.length).toBeLessThanOrEqual(200);
	});

	test("bounds a line with both a long text and a long cancel note", () => {
		const state: TodoState = {
			nextId: 2,
			items: [
				{
					id: 1,
					text: "T".repeat(300),
					status: "cancelled",
					note: "N".repeat(300),
				},
			],
		};

		const body = formatTodoList(state).split("\n")[1]!;
		expect(body.length).toBeLessThanOrEqual(200);
		expect(body.split("\n")).toHaveLength(1);
		expect(body).toContain("(reason:");
	});

	test("drops whole tasks at the list cap across the boundary", () => {
		const make = (n: number): TodoState => ({
			nextId: n + 1,
			items: Array.from({ length: n }, (_, i) => ({
				id: i + 1,
				text: `Task ${i + 1}`,
				status: "pending" as const,
			})),
		});

		let sawFooter = false;
		let sawFull = false;
		for (let n = 1; n <= 120; n++) {
			const out = formatTodoList(make(n));
			expect(out.length).toBeLessThanOrEqual(2000);

			const rendered = out.split("\n").filter((line) => line.startsWith("#")).length;
			const dropped = Number(/\.\.\. and (\d+) more task/.exec(out)?.[1] ?? 0);
			expect(rendered + dropped).toBe(n);

			if (dropped > 0) sawFooter = true;
			if (rendered === n) sawFull = true;
		}
		expect(sawFull).toBe(true);
		expect(sawFooter).toBe(true);
	});

	test("shows every task when they all fit", () => {
		const items = Array.from({ length: 5 }, (_, i) => ({
			id: i + 1,
			text: `Task ${i + 1}`,
			status: "pending" as const,
		}));
		const out = formatTodoList({ items, nextId: 6 });

		expect(out).not.toContain("not shown");
		expect(out).toContain("#5 [pending] Task 5");
	});

	test("folds newlines and control bytes in a cancel note", () => {
		const state: TodoState = {
			nextId: 2,
			items: [
				{ id: 1, text: "Blocked", status: "cancelled", note: "line one\nline two\x1b[31m" },
			],
		};

		const out = formatTodoList(state);
		const body = out.slice(out.indexOf("\n") + 1);
		expect(body.split("\n")).toHaveLength(1);
		expect(body).toContain("(reason: line one line two[31m)");
		expect(body).not.toContain("\x1b");
	});

	test("ignores a note on a task that is not cancelled", () => {
		const state: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "Active", status: "in_progress", note: "stale reason" }],
		};

		const out = formatTodoList(state);
		expect(out).toContain("#1 [in_progress] Active");
		expect(out).not.toContain("reason:");
		expect(out).not.toContain("stale reason");
	});

	test("bounds a long cancel note to one line", () => {
		const state: TodoState = {
			nextId: 2,
			items: [{ id: 1, text: "Blocked", status: "cancelled", note: "N".repeat(380) }],
		};

		const out = formatTodoList(state);
		const body = out.slice(out.indexOf("\n") + 1);
		expect(body.split("\n")).toHaveLength(1);
		expect(body).toContain("truncated");
	});
});

describe("list dependency markers", () => {
	test("keeps a long dependency list inside the per-line budget", () => {
		const blockedBy = Array.from({ length: 40 }, (_, index) => index + 1);
		const state = {
			nextId: 42,
			items: [
				{ id: 41, text: "Do the thing", status: "pending" as const, blockedBy },
			],
		};
		const output = formatTodoList(state);
		for (const line of output.split("\n")) {
			expect(line.length).toBeLessThanOrEqual(200);
		}
		// The dependency marker itself is rendered as a complete, closed label,
		// never as a half-written "[blocked b…".
		const taskLine = output.split("\n").find((line) => line.includes("Do the thing")) ?? "";
		expect(taskLine).toMatch(/\[blocked by #1\b[^\[\]]*\]/);
		expect(taskLine).not.toMatch(/\[[^\[\]]*…(?!\])/);
	});
});

describe("list dependency markers keep a readable task", () => {
	test("keeps the task text identifiable", () => {
		const blockedBy = Array.from({ length: 40 }, (_, index) => index + 1);
		const state = {
			nextId: 42,
			items: [{ id: 41, text: "Do the thing that matters", status: "pending" as const, blockedBy }],
		};
		const output = formatTodoList(state);
		expect(output).toContain("Do the thing");
		const taskLine = output.split("\n").find((line) => line.includes("Do the thing")) ?? "";
		expect(taskLine).toMatch(/\[blocked by #1\b[^\[\]]*\]/);
		for (const line of output.split("\n")) {
			expect(line.length).toBeLessThanOrEqual(200);
		}
	});
});

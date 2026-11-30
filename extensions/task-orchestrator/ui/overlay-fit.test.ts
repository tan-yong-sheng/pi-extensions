import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { PueueTask } from "../model/task-state.ts";
import { overlayRowBudget, TWO_PANE_MIN_INNER_WIDTH } from "./overlay-budget.ts";
import type { Modal } from "./overlay-modal.ts";

/**
 * The fitting invariant: `render()` must never emit more rows than pi-tui
 * will composite. pi-tui resolves the overlay's `maxHeight: "80%"`, then
 * HARD-SLICES the tail past it (`overlayLines.slice(0, maxHeight)`) with no
 * marker, so any surplus row is unreachable by every key — `detailsScroll`
 * cannot recover it because the slice always starts at the top.
 *
 * These tests are the regression for that: with 66 tasks (46 agents + 20
 * shell) the old constants (`maxRows = 10` per group, `MAX_VISIBLE_DETAILS =
 * 24`) rendered 33 rows for the list and 60 with Details open, against a
 * 32-row budget on a 40-row terminal.
 */

const theme = new Proxy({}, {
	get: (_target, property) => property === "bold"
		? (value: string) => value
		: (_color: string, value?: string) => value ?? "",
}) as unknown as Theme;

type TestInspector = {
	detailsScroll: number;
	expanded: boolean;
	loading: boolean;
	selected: number;
	output: string;
	tasks: PueueTask[];
	timer: ReturnType<typeof setInterval>;
	modal: Modal | null;
	error: string | undefined;
	busy: boolean;
	busyOp: "stop" | "restart" | null;
	refreshing: boolean;
	handleInput(key: string): void;
	refresh(): Promise<void>;
	render(width: number): string[];
};

const mkTask = (
	id: number,
	agent: boolean,
	opts: { running?: boolean } = {},
): PueueTask => {
	const now = new Date().toISOString();
	return {
		id,
		group: "g",
		status: opts.running ? { Running: { start: now } } : { Done: { result: "Success", start: now, end: now } },
		label: agent
			? "pi-session:s;subagent:reviewer;subagent-model:bansos/minimax-m3.1-flash-free;subagent-thinking:low;completion:follow-up"
			: "pi-session:s;completion:follow-up",
		command: agent ? "subagent reviewer" : "sh /tmp/gate.sh",
		original_command: agent ? "pi --subagent reviewer" : "sh /tmp/gate.sh",
		path: "/home/tys203831/.pi/agent/extensions",
		created_at: now,
	};
};

async function inspectorWith(tasks: PueueTask[], terminalRows: () => number) {
	const { TaskInspector } = await import("./background-task-inspector.ts");
	const { FakeTaskBackend } = await import("../backend/task-backend.ts");
	const inspector = new TaskInspector(
		theme,
		() => {},
		new FakeTaskBackend(tasks),
		() => {},
		undefined,
		terminalRows,
	) as unknown as TestInspector;
	clearInterval(inspector.timer);
	// The constructor fires `void this.refresh()`. Settle it here: an in-flight
	// refresh landing between two render() calls rewrites tasks/output and makes
	// these assertions racy (observed as a different test failing each run).
	// `refresh()` returns early while one is running, so awaiting it does not
	// wait for the constructor's refresh: wait until the flag clears.
	// The wait is bounded: a refresh that never settles must fail the test
	// with a diagnostic, not hang the suite forever.
	const deadline = Date.now() + 5_000;
	while (inspector.refreshing) {
		if (Date.now() > deadline) {
			throw new Error("the inspector's constructor refresh never settled");
		}
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	inspector.loading = false;
	inspector.tasks = tasks;
	inspector.selected = 0;
	return inspector;
}

/** 46 agents + 20 shell: the shape from the operator's screenshot. */
const sixtySix = (): PueueTask[] => [
	...Array.from({ length: 46 }, (_, i) => mkTask(767 - i, true)),
	...Array.from({ length: 20 }, (_, i) => mkTask(736 - i, false)),
];

/** 16 running agents (the BG_TASKS_PARALLEL default ceiling) + 50 finished. */
const sixteenRunning = (): PueueTask[] => [
	...Array.from({ length: 16 }, (_, i) => mkTask(800 - i, true, { running: true })),
	...Array.from({ length: 50 }, (_, i) => mkTask(700 - i, i % 2 === 0)),
];

describe("overlay fits its row budget", () => {
	for (const termRows of [30, 40, 50]) {
		test(`${termRows}-row terminal: 66 tasks, list only`, async () => {
			const inspector = await inspectorWith(sixtySix(), () => termRows);
			const rows = inspector.render(120);
			const budget = overlayRowBudget(termRows);

			expect(rows.length).toBeLessThanOrEqual(budget);
		});

		test(`${termRows}-row terminal: 66 tasks with Details open`, async () => {
			const inspector = await inspectorWith(sixtySix(), () => termRows);
			inspector.expanded = true;
			inspector.output = Array.from({ length: 200 }, (_, i) => `log line ${i}`).join("\n");
			const rows = inspector.render(120);
			const budget = overlayRowBudget(termRows);

			expect(rows.length).toBeLessThanOrEqual(budget);
		});
	}

	test("a tall terminal is not under-filled by the old fixed windows", async () => {
		// 60 rows => budget 48. The old code capped the list at 20 visible
		// rows (2 x 10) no matter how much room there was.
		const inspector = await inspectorWith(sixtySix(), () => 60);
		const rows = inspector.render(120);

		expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(60));
		expect(rows.length).toBeGreaterThan(overlayRowBudget(40));
	});
});

describe("every running task is reachable", () => {
	test("16 running tasks all appear in the list at 120 columns", async () => {
		// The old `maxRows = 10` silently dropped 6 running tasks and the
		// pager read `1-10 of 41`, so the omission looked intentional.
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		const out = inspector.render(120).join("\n");
		const missing = Array.from({ length: 16 }, (_, i) => 800 - i).filter((id) => !out.includes(`#${id}`));

		expect(missing).toEqual([]);
	});

	test("a filtered-out task is always reported by a pager", async () => {
		// Windowed is acceptable; silent is not. Any list window that hides
		// tasks must say how many rows it is showing — unconditionally, so a
		// regression that drops the pager entirely fails here.
		const tasks = Array.from({ length: 80 }, (_, i) => mkTask(900 - i, true, { running: true }));
		const inspector = await inspectorWith(tasks, () => 40);
		const out = inspector.render(120).join("\n");
		const shown = tasks.filter((t) => out.includes(`#${t.id}`)).length;

		expect(shown).toBeLessThan(tasks.length);
		expect(out).toMatch(/of 80/);
	});
});

describe("the two-pane split only exists while Details is open", () => {
	test("a collapsed list uses the full width on a wide terminal", async () => {
		// The split used to be a function of width alone, so a wide terminal drew
		// the divider with nothing expanded: the right half was empty space and
		// the list lost ~60% of its columns for no reason.
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		const rows = inspector.render(140);
		const framed = rows.filter((line: string) => !/[╭╰]/.test(line));

		// One column: only the two outer borders, no inner separator.
		for (const line of framed) expect((line.match(/│/g) ?? []).length).toBe(2);
	});

	test("a collapsed row is laid out against the whole inner width", async () => {
		// A collapsed row must be fitted against the full inner width, not the
		// narrow pane column: the divider being gone is not proof the command
		// column got its width back. Measured by where the command text ends.
		const longCommand = "sh /tmp/a-really-long-verification-command-name.sh --flag value";
		const task = { ...mkTask(900, false, { running: true }), command: longCommand, original_command: longCommand };
		const collapsed = await inspectorWith([task], () => 40);
		const expanded = await inspectorWith([task], () => 40);
		expanded.expanded = true;
		expanded.output = "line";
		const plain = (rows: string[]): number => {
			const row = rows.find((line: string) => line.includes("#900"))!;
			return row.replace(/\u001b\[[0-9;]*m/g, "").indexOf("--flag");
		};

		// The collapsed row shows more of the command, so `--flag` sits further
		// right (or is visible only there).
		expect(plain(collapsed.render(140))).toBeGreaterThan(plain(expanded.render(140)));
	});

	test("pressing Enter is what brings the divider in", async () => {
		// Driven through handleInput (not by setting `expanded`) so the binding
		// itself is covered: Enter is the documented way in.
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		const before = inspector.render(140).filter((line: string) => !/[╭╰]/.test(line));
		expect(before.every((line: string) => (line.match(/│/g) ?? []).length === 2)).toBe(true);

		inspector.handleInput("\r");
		// toggleDetails awaits the log fetch; settle it before rendering.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const after = inspector.render(140).filter((line: string) => !/[╭╰]/.test(line));

		expect(after.some((line: string) => (line.match(/│/g) ?? []).length === 3)).toBe(true);
		// And Esc brings the single column back.
		inspector.handleInput("\u001b");
		const collapsed = inspector.render(140).filter((line: string) => !/[╭╰]/.test(line));
		expect(collapsed.every((line: string) => (line.match(/│/g) ?? []).length === 2)).toBe(true);
	});

	test("a narrow terminal stays single-column either way", async () => {
		// Below the derived two-pane gate the overlay stays one column, with
		// Details on its own page.
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		inspector.expanded = true;
		inspector.output = "line";
		const framed = inspector.render(90).filter((line: string) => !/[╭╰]/.test(line));

		for (const line of framed) expect((line.match(/│/g) ?? []).length).toBe(2);
	});

	test("a narrow terminal with Details open shows the full-height page", async () => {
		// Below the derived gate the list is not drawn at all: Details gets the
		// whole height rather than a sliver under a stacked list.
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		inspector.expanded = true;
		inspector.output = "line";
		const rows = inspector.render(90).map((line: string) => line.replace(/\u001b\[[0-9;]*m/g, ""));

		expect(rows.some((line: string) => line.includes("Details ·"))).toBe(true);
		expect(rows.some((line: string) => /Subagents \(\d+\)/.test(line))).toBe(false);
	});
});

describe("wide terminals go two-pane", () => {
	test("list and Details share one screen at 140 columns", async () => {
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		inspector.expanded = true;
		inspector.output = Array.from({ length: 100 }, (_, i) => `log line ${i}`).join("\n");
		const out = inspector.render(140).join("\n");

		// Both panes are present in one frame: this is what stacking cannot do
		// at full concurrency.
		expect(out).toContain("Current session");
		expect(out).toContain("Details · #800");
		expect(out).toContain("Recent Logs");
		// Two separators per content row.
		const contentRow = out.split("\n").find((line: string) => line.includes("Details · #800"))!;
		expect(contentRow.match(/│/g)!.length).toBeGreaterThanOrEqual(3);
	});

	test("narrow terminals stay one column", async () => {
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		inspector.expanded = true;
		const rows = inspector.render(TWO_PANE_MIN_INNER_WIDTH);
		const out = rows.join("\n");

		expect(out).toContain("Details · #800");
		// Every framed row carries exactly the two outer borders: no inner
		// separator means one column, not two. The top and bottom rules use
		// corner glyphs, so they are excluded.
		const framed = rows.filter((line: string) => !/[╭╰]/.test(line));
		expect(framed.length).toBeGreaterThan(10);
		for (const line of framed) expect((line.match(/│/g) ?? []).length).toBe(2);
	});

	test("the two-pane header tells the truth about Esc", async () => {
		// Esc collapses Details in the two-pane layout; the header used to
		// say it closes the overlay, so users dismissed it by accident.
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		inspector.expanded = true;
		inspector.output = "line";
		const out = inspector.render(140).join("\n");

		expect(out).toContain("Esc collapse");
		expect(out).not.toContain("Esc close");
	});

	test("the two-pane row count still respects the budget", async () => {
		const inspector = await inspectorWith(sixtySix(), () => 40);
		inspector.expanded = true;
		inspector.output = Array.from({ length: 300 }, (_, i) => `log ${i}`).join("\n");
		const rows = inspector.render(200);

		expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(40));
	});
});

describe("review findings on the composed frame", () => {
	test("two-pane rows fill the reserved width exactly", async () => {
		// The pane share divides `innerWidth - rightPadding`, so the last cell
		// must carry the padding column back. Missing it left every two-pane
		// row one column short, which pi-tui pads as a gutter outside the box.
		for (const reserved of [110, 120, 130, 140]) {
			const inspector = await inspectorWith(sixteenRunning(), () => 40);
			inspector.expanded = true;
			inspector.output = "line";
			const widths = new Set(inspector.render(reserved).map((line: string) => line.replace(/\u001b\[[0-9;]*m/g, "").length));

			expect([...widths]).toEqual([reserved]);
		}
	});

	test("an empty session still says it is loading or empty", async () => {
		const loading = await inspectorWith([], () => 40);
		loading.loading = true;
		expect(loading.render(120).join("\n")).toContain("Loading tasks...");

		const empty = await inspectorWith([], () => 40);
		const out = empty.render(120).join("\n");
		expect(out).toContain("No tasks in the current session.");
		expect(out).toContain("Current session (0)");
	});

	test("scrolling to the end reaches the final Details line", async () => {
		// Computing the window against the unpaginated capacity left the last
		// body line at a scroll position the clamp forbids: unreachable.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 40);
		inspector.expanded = true;
		inspector.output = Array.from({ length: 200 }, (_, i) => `line ${i} END`).join("\n");
		// `End` sets the scroll to MAX_SAFE_INTEGER; the render clamps it.
		inspector.detailsScroll = Number.MAX_SAFE_INTEGER;
		const out = inspector.render(120).join("\n");

		expect(out).toContain("END");
		expect(out).toMatch(/line 199/);
	});

	test("the pager reports the real end, not one short of it", async () => {
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 40);
		inspector.expanded = true;
		inspector.output = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
		inspector.detailsScroll = Number.MAX_SAFE_INTEGER;
		const out = inspector.render(120).join("\n");
		const pager = out.split("\n").find((line: string) => line.includes("of") && line.includes("↕"));

		expect(pager).toBeDefined();
		const end = Number(/-(\d+) of/.exec(pager!)![1]);
		const total = Number(/of (\d+)/.exec(pager!)![1]);
		expect(end).toBe(total);
		expect(total).toBeGreaterThan(0);
	});

	test("every tail state stays inside the budget", async () => {
		// The confirmation, the busy line and the error banner are rows the
		// frame emits on top of its own. They used to be budgeted against the
		// frame alone, so a pending confirmation on a short terminal pushed
		// the composed frame past the compositor's limit and pi-tui cut the
		// bottom border off.
		const tails: Array<(inspector: TestInspector) => void> = [
			(inspector) => { inspector.modal = { kind: "clear" }; },
			(inspector) => { inspector.modal = { kind: "stop", taskId: 800 }; },
			(inspector) => { inspector.modal = { kind: "restart", taskId: 800, bulkOffer: null }; },
			(inspector) => { inspector.busy = true; inspector.busyOp = "stop"; },
		];
		for (const arm of tails) {
			for (let termRows = 3; termRows <= 40; termRows++) {
				const inspector = await inspectorWith(sixteenRunning(), () => termRows);
				arm(inspector);
				const rows = inspector.render(120);

				expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(termRows));
			}
		}
	});

	test("a long error with a pending confirmation stays inside the budget", async () => {
		// The error banner may spend a third of the free rows. The free rows
		// have to be what is left AFTER the tail, or the banner and the
		// confirmation together overrun the budget.
		for (let termRows = 3; termRows <= 40; termRows++) {
			const inspector = await inspectorWith(sixteenRunning(), () => termRows);
			inspector.modal = { kind: "clear" };
			inspector.error = Array.from({ length: 40 }, (_, i) => `error line ${i}`).join("\n");
			const rows = inspector.render(120);

			expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(termRows));
		}
	});

	test("a group whose only row went to the task does not also spend a pager row", async () => {
		// The pager row has to come out of the group's share: a pager that
		// pushes the list past its budget is a clipped frame. When the share
		// is a single row the task wins it and the count of the hidden tasks
		// is dropped.
		const tasks = [
			mkTask(10, true, { running: true }),
			...Array.from({ length: 40 }, (_, i) => mkTask(100 + i, false, { running: true })),
		];
		for (let termRows = 3; termRows <= 14; termRows++) {
			const inspector = await inspectorWith(tasks, () => termRows);
			// The cursor sits in the long group, whose share collapses to one
			// row on a short terminal.
			inspector.selected = 5;
			const rows = inspector.render(120);

			expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(termRows));
		}
	});

	test("a one-row error banner shows the cause, not a count of hidden lines", async () => {
		// At this height the banner may spend a single row. A marker row in
		// that place counts the lines it hid but says nothing about what
		// failed, so the cause wins the row and the count is dropped.
		const inspector = await inspectorWith(sixteenRunning(), () => 10);
		inspector.error = "the backend refused the connection\nsecond line\nthird line";
		const out = inspector.render(120).join("\n");

		expect(out).toContain("the backend refused the connection");
		expect(out).not.toContain("more error line");
	});

	test("a one-row Details pane shows the task state, not a bare label", async () => {
		// The pane's pinned header is the first thing to go: a lone title
		// tells the user nothing, while the Status row says what the task is
		// doing.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 6);
		inspector.expanded = true;
		inspector.output = "log";
		const out = inspector.render(120).join("\n");

		expect(out).toContain("Status");
		expect(out).not.toContain("Details · #1");
	});

	test("a two-row Details pane shows a body row, not a bare pager", async () => {
		// Two rows cannot hold the header, a body row and a pager. The body
		// row is what the user needs; the pager says the rest is below.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 7);
		inspector.expanded = true;
		inspector.output = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
		const out = inspector.render(120).join("\n");

		expect(out).toContain("Status");
		expect(out).not.toMatch(/1-0 of/);
	});

	test("the rows a group was funded for show the live tasks", async () => {
		// The allocator funds a group for its live and failed tasks. The
		// window used to slice the group's order anchored to the selection,
		// so the reserved rows showed finished history while the running
		// tasks stayed hidden below them. The running tasks sit past the
		// cursor's own window, and the group is long enough to be truncated,
		// so the pager has something to report.
		const tasks = [
			mkTask(10, false),
			mkTask(11, false),
			mkTask(12, false),
			mkTask(13, false, { running: true }),
			mkTask(14, false, { running: true }),
			mkTask(15, false),
			mkTask(16, false),
			mkTask(17, false),
		];
		const inspector = await inspectorWith(tasks, () => 14);
		const out = inspector.render(120).join("\n");

		expect(out).toContain("#13");
		expect(out).toContain("❯ #10");
		expect(out).toMatch(/\d+ of 8 shown/);
	});

	test("the summary fence only shows when a task can still follow it", async () => {
		// Two rows of "Background / blank" carry no task at all, and the
		// allocator releases a group it cannot give a task row to — leaving
		// the overlay with neither the fence nor a task.
		const tasks = [mkTask(10, false), mkTask(11, false), mkTask(12, false, { running: true }), mkTask(13, false, { running: true })];
		const tight = await inspectorWith(tasks, () => 14);
		const tightOut = tight.render(120).join("\n");

		expect(tightOut).not.toContain("Background 2 active");
		expect(tightOut).toContain("#12");

		const roomy = await inspectorWith(tasks, () => 20);
		expect(roomy.render(120).join("\n")).toContain("Background 2 active");
	});

	test("a frame-sized budget does not add a placeholder row", async () => {
		// At a three-row budget the content is zero rows. The empty state
		// used to add a fourth row, and pi-tui cut the bottom border off.
		const inspector = await inspectorWith([], () => 5);
		const rows = inspector.render(120);

		expect(rows.length).toBe(3);
		expect(rows.join("\n")).not.toContain("No tasks");
	});
});

describe("very short terminals", () => {
	for (const termRows of [1, 2, 3, 5, 7, 8]) {
		test(`${termRows}-row terminal still fits its budget`, async () => {
			// The irreducible frame is top border + title + bottom border. Before
			// the floor and the optional-row drops, these sizes emitted 7 rows
			// against a 1-row budget and pi-tui clipped the box.
			const inspector = await inspectorWith(sixtySix(), () => termRows);
			const rows = inspector.render(120);

			expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(termRows));
		});
	}

	test("the frame never exceeds what pi-tui will composite", async () => {
		// A frame taller than the host's own limit is a frame pi-tui clips,
		// and the rows under the cut are unreachable by any key.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 2);
		const rows = inspector.render(120);

		expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(2));
	});

	test("the frame never drops below what pi-tui will composite", async () => {
		// The other side of the same bound: the overlay uses every row the
		// host composites. pi-tui keeps one row at a two-row terminal, and the
		// frame spends exactly that one row instead of leaving the space
		// empty.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 2);
		const rows = inspector.render(120);

		expect(rows.length).toBe(overlayRowBudget(2));
	});

	test("a terminal too short for the frame keeps the rows pi-tui composites", async () => {
		// Two rows: pi-tui keeps one, so the frame spends one — the top border.
		// The bottom border is the row that goes; a box the host cannot show
		// whole is better than one whose tail is clipped away.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 2);
		const rows = inspector.render(120);

		expect(rows.length).toBe(1);
		expect(rows[0]).toContain("╭");
	});

	test("a pending confirmation survives a terminal that cannot hold the frame", async () => {
		// One row and a confirmation: the frame gives up its borders entirely,
		// because the confirmation is the user's outstanding action.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 1);
		inspector.modal = { kind: "stop", taskId: 1 };
		const rows = inspector.render(120);

		expect(rows.length).toBe(1);
		expect(rows[0]).toContain("Stop #1?");
	});

	test("a tiny budget shows a task, not just the summary fence", async () => {
		// Two content rows spent on "Background / blank" would carry no task at
		// all. Swept across every short height because the fence and the group
		// chrome interact: 12-14 rows used to render an empty box while 6-11
		// rendered a task.
		const tasks = [mkTask(900, true, { running: true }), mkTask(899, true)];
		for (let termRows = 6; termRows <= 16; termRows++) {
			const inspector = await inspectorWith(tasks, () => termRows);
			const out = inspector.render(120).join("\n");

			expect({ termRows, hasTask: out.includes("#900") || out.includes("#899") }).toEqual({ termRows, hasTask: true });
		}
	});

	test("a terminal too short for any content still closes the box", async () => {
		// 5 rows leaves only the three frame rows; nothing can be shown, and the
		// frame must still be intact rather than clipped.
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 5);
		const rows = inspector.render(120);

		expect(rows.length).toBeLessThanOrEqual(overlayRowBudget(5));
		expect(rows[rows.length - 1]).toContain("╰");
	});
});

describe("resize is read per render", () => {
	test("the same inspector re-windows when the terminal grows", async () => {
		let termRows = 30;
		const inspector = await inspectorWith(sixtySix(), () => termRows);
		inspector.expanded = true;
		inspector.output = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");

		const small = inspector.render(120).length;
		termRows = 60;
		const large = inspector.render(120).length;

		expect(small).toBeLessThanOrEqual(overlayRowBudget(30));
		expect(large).toBeLessThanOrEqual(overlayRowBudget(60));
		expect(large).toBeGreaterThan(small);
	});
});

describe("full output mode (`o`)", () => {
	// The toggle changes WHAT is fetched, so the fake records the deep flag
	// through the log call's second argument rather than through rendered text
	// alone: a render-only assertion would pass even if `o` never reached the
	// daemon, which is the whole point of the key.
	const deepFetching = async () => {
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const backend = new FakeTaskBackend([mkTask(1, true, { running: true })]);
		const seen: Array<boolean | undefined> = [];
		const original = backend.log.bind(backend);
		backend.log = async (task, deep) => { seen.push(deep); return original(task, deep); };
		const inspector = new TaskInspector(theme, () => {}, backend, () => {}, undefined, () => 40) as unknown as TestInspector & { deep: boolean };
		clearInterval(inspector.timer);
		while (inspector.refreshing) await new Promise((r) => setTimeout(r, 1));
		inspector.loading = false;
		inspector.tasks = await backend.list();
		inspector.selected = 0;
		return { inspector, seen };
	};

	test("`o` widens the fetch and `o` again narrows it back", async () => {
		const { inspector, seen } = await deepFetching();
		inspector.handleInput("\r");
		await new Promise((r) => setTimeout(r, 1));
		const before = seen.length;
		inspector.handleInput("o");
		await new Promise((r) => setTimeout(r, 1));
		expect(seen.slice(before)).toContain(true);
		expect(inspector.deep).toBe(true);

		const afterDeep = seen.length;
		inspector.handleInput("o");
		await new Promise((r) => setTimeout(r, 1));
		expect(inspector.deep).toBe(false);
		// Turning it off is free: no second round trip for a tail already held.
		expect(seen.slice(afterDeep)).toHaveLength(0);
	});

	test("`o` is inert on a collapsed list, so the key never fetches behind the user", async () => {
		const { inspector, seen } = await deepFetching();
		const before = seen.length;
		inspector.handleInput("o");
		await new Promise((r) => setTimeout(r, 1));
		expect(inspector.deep).toBe(false);
		expect(seen.slice(before)).toHaveLength(0);
	});

	test("moving the selection resets it, so the next task is not deep by accident", async () => {
		const { inspector } = await deepFetching();
		inspector.handleInput("\r");
		await new Promise((r) => setTimeout(r, 1));
		inspector.handleInput("o");
		expect(inspector.deep).toBe(true);
		inspector.handleInput("\u001b"); // esc collapses Details
		expect(inspector.deep).toBe(false);
	});

	test("`o` drops live watch, so the stream cannot overwrite the deep fetch", async () => {
		// The follow stream replaces `output` on every chunk and is seeded
		// with its own window, so leaving it running would put the watch
		// window under the "· full" label. `o` therefore ends the watch; `f`
		// brings it back, seeded to the current mode.
		const { inspector } = await deepFetching();
		inspector.handleInput("\r");
		await new Promise((r) => setTimeout(r, 1));
		(inspector as unknown as { following: boolean }).following = true;
		inspector.handleInput("o");
		await new Promise((r) => setTimeout(r, 1));
		expect((inspector as unknown as { following: boolean }).following).toBe(false);
		expect(inspector.deep).toBe(true);
	});

	test("a task removed at poll time does not leave deep mode on its replacement", async () => {
		// The selected task vanished (cleared, or another session's cleanup).
		// The index now points at a DIFFERENT task, so the deep flag must not
		// carry over: the replacement was never asked for a deep fetch.
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const backend = new FakeTaskBackend([mkTask(1, true, { running: true })]);
		const inspector = new TaskInspector(theme, () => {}, backend, () => {}, undefined, () => 40) as unknown as TestInspector & { deep: boolean };
		clearInterval(inspector.timer);
		while (inspector.refreshing) await new Promise((r) => setTimeout(r, 1));
		inspector.loading = false;
		inspector.tasks = await backend.list();
		inspector.selected = 0;
		inspector.handleInput("\r");
		await new Promise((r) => setTimeout(r, 1));
		inspector.handleInput("o");
		expect(inspector.deep).toBe(true);

		// The task disappears; the list still holds one task, so the index
		// stays in range and points at a replacement.
		backend.setTasks([mkTask(2, true, { running: true })]);
		await inspector.refresh();
		expect(inspector.deep).toBe(false);
		expect(inspector.output).toBe("");
	});

	test("the hint names the current meaning of `o`, not a fixed label", async () => {
		const { inspector } = await deepFetching();
		inspector.handleInput("\r");
		await new Promise((r) => setTimeout(r, 1));
		// The hint renders in the LIST pane's header, the narrow half of a
		// two-pane frame, so `o more` must survive there — and `a/d switch task`
		// beside it must still survive too, which is why the label is terse.
		for (const width of [80, 140]) {
			const header = inspector.render(width).join("\n");
			expect(header).toContain("o more");
			expect(header).toContain("a/d");
		}
		inspector.handleInput("o");
		await new Promise((r) => setTimeout(r, 1));
		for (const width of [80, 140]) {
			expect(inspector.render(width).join("\n")).toContain("o less");
		}
		// The section label states which mode is ACTIVE, so a deep pane is not
		// indistinguishable from a shallow one.
		expect(inspector.render(140).join("\n")).toContain("Recent Logs · full");
	});
});

describe("Details stays readable under load", () => {
	test("a full-concurrency list still leaves Details its floor", async () => {
		const inspector = await inspectorWith(sixteenRunning(), () => 40);
		inspector.expanded = true;
		inspector.output = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
		const out = inspector.render(TWO_PANE_MIN_INNER_WIDTH - 4).join("\n");

		// Status and the output block both survive beside 16 running tasks.
		expect(out).toContain("Status");
		expect(out).toMatch(/Recent Logs|Output/);
	});

	test("an empty output still renders its explicit placeholder", async () => {
		const inspector = await inspectorWith([mkTask(1, true, { running: true })], () => 40);
		inspector.expanded = true;
		inspector.output = "";
		const out = inspector.render(120).join("\n");

		expect(out).toContain("No output yet");
	});
});

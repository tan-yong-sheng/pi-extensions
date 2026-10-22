import { describe, expect, test } from "bun:test";
import { TaskInspector } from "./background-task-inspector.ts";
import { FakeTaskBackend } from "../backend/task-backend.ts";

/**
 * Behaviour pin for the render refactor.
 *
 * `render()` is being split into a frame module (see the architecture review:
 * one 460-line function with nine responsibilities). Before any structure
 * moves, the CURRENT composed output has to be captured exactly, so that a
 * refactor which changes one column, one colour, or one row fails here instead
 * of in a live terminal.
 *
 * These are characterization tests, not specifications: they record what the
 * code does today, including its warts. When the frame module lands, these
 * frames must be byte-identical. If a frame legitimately changes, that change
 * belongs in its own commit with the diff explained — never silently absorbed
 * by a "refactor".
 *
 * Colour: the theme proxy below returns plain text, so these frames pin
 * LAYOUT AND TEXT but not ANSI styling. Styling is covered elsewhere by the
 * theme-proxy tests and is not touched by the extraction.
 */

const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });

const NOW = "2026-10-22T00:00:00.000Z";

const task = (id: number, opts: { agent?: boolean; running?: boolean; failed?: boolean; stopped?: boolean } = {}) => {
	const agent = opts.agent ?? true;
	const status = opts.running
		? { Running: { start: NOW } }
		: opts.failed
			? { Done: { result: "Failed", start: NOW, end: NOW } }
			: opts.stopped
				? { Done: { result: "Killed", start: NOW, end: NOW } }
				: { Done: { result: "Success", start: NOW, end: NOW } };
	return {
		id,
		group: "pi-bg-tasks-s-test",
		status,
		label: agent
			? "pi-session:s;subagent:reviewer;subagent-model:bansos/minimax-m3.1-flash-free;subagent-thinking:low;completion:follow-up"
			: "pi-session:s;completion:follow-up",
		command: agent ? "subagent reviewer" : "sh /tmp/gate.sh",
		original_command: agent ? "pi --subagent reviewer" : "sh /tmp/gate.sh",
		path: "/home/tys203831/.pi/agent/extensions",
		created_at: NOW,
	};
};

async function frame(
	tasks: any[],
	opts: { width: number; rows: number; expanded?: boolean; output?: string; logs?: Record<number, string> } = { width: 120, rows: 40 },
): Promise<string[]> {
	const inspector: any = new TaskInspector(
		theme,
		() => {},
		new FakeTaskBackend(tasks as never, opts.logs ?? {}),
		() => {},
		undefined,
		() => opts.rows,
		{ nowIso: NOW },
	);
	clearInterval(inspector.timer);
	await inspector.refresh();
	inspector.loading = false;
	inspector.tasks = tasks;
	inspector.selected = 0;
	if (opts.expanded) {
		inspector.expanded = true;
		inspector.output = opts.output ?? "";
	}
	return (inspector.render(opts.width) as string[]).map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));
}

/** One task per interesting state, so one frame pins every row painter. */
const mixed = (): any[] => [
	task(1, { agent: true, running: true }),
	task(2, { agent: true, failed: true }),
	task(3, { agent: true, stopped: true }),
	task(4, { agent: true }),
	task(5, { agent: false, running: true }),
	task(6, { agent: false }),
];

describe("render behaviour pin (pre-refactor golden frames)", () => {
	test("list only, one task", async () => {
		expect(await frame([task(1)]).then((l) => l.join("\n"))).toMatchSnapshot("list-only-one");
	});

	test("list only, mixed states across both groups", async () => {
		expect(await frame(mixed()).then((l) => l.join("\n"))).toMatchSnapshot("list-only-mixed");
	});

	test("list only, narrow terminal", async () => {
		expect(await frame(mixed(), { width: 80, rows: 40 }).then((l) => l.join("\n"))).toMatchSnapshot("list-only-narrow");
	});

	test("list only, wide terminal stays one column", async () => {
		expect(await frame(mixed(), { width: 140, rows: 40 }).then((l) => l.join("\n"))).toMatchSnapshot("list-only-wide");
	});

	test("list only, many tasks with a pager", async () => {
		const many = Array.from({ length: 30 }, (_, i) => task(100 + i, { running: i < 16 }));
		expect(await frame(many, { width: 120, rows: 40 }).then((l) => l.join("\n"))).toMatchSnapshot("list-only-many");
	});

	test("list only, empty session", async () => {
		expect(await frame([], { width: 120, rows: 40 }).then((l) => l.join("\n"))).toMatchSnapshot("list-only-empty");
	});

	test("details open, narrow (stacked)", async () => {
		const out = await frame(mixed(), { width: 100, rows: 40, expanded: true, output: "line a\nline b\nline c" });
		expect(out.join("\n")).toMatchSnapshot("details-stacked");
	});

	test("details open, wide (two pane)", async () => {
		const out = await frame(mixed(), { width: 140, rows: 40, expanded: true, output: "line a\nline b\nline c" });
		expect(out.join("\n")).toMatchSnapshot("details-two-pane");
	});

	test("details open, long log with a pager", async () => {
		const log = Array.from({ length: 80 }, (_, i) => `log line ${i}`).join("\n");
		const out = await frame([task(1, { running: true })], { width: 120, rows: 40, expanded: true, output: log });
		expect(out.join("\n")).toMatchSnapshot("details-pager");
	});

	test("stopped task shows a stopped status", async () => {
		const out = await frame([task(9, { stopped: true })], { width: 120, rows: 40, expanded: true, output: "" });
		expect(out.join("\n")).toMatchSnapshot("details-stopped");
	});

	// The short-terminal band interaction: these heights were the source of
	// three separate defects (fence swallowing the budget, 12-14 rows rendering
	// nothing, stale title outrunning the task row). Pin every one of them.
	for (const rows of [3, 4, 5, 6, 8, 10, 12, 14, 16, 20]) {
		test(`short terminal ${rows} rows (list only)`, async () => {
			expect(await frame(mixed(), { width: 120, rows }).then((l) => l.join("\n"))).toMatchSnapshot(`short-${rows}-list`);
		});
	}

	for (const rows of [6, 10, 14, 20]) {
		test(`short terminal ${rows} rows (details open)`, async () => {
			const out = await frame(mixed(), { width: 120, rows, expanded: true, output: "x\ny" });
			expect(out.join("\n")).toMatchSnapshot(`short-${rows}-details`);
		});
	}

	test("confirm modal: stop armed", async () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([task(1, { running: true })] as never, {}), () => {}, undefined, () => 40, { nowIso: NOW });
		clearInterval(inspector.timer);
		await inspector.refresh();
		inspector.loading = false;
		inspector.tasks = [task(1, { running: true })];
		inspector.selected = 0;
		inspector.handleInput("k");
		expect((inspector.render(120) as string[]).map((l: string) => l.replace(/\u001b\[[0-9;]*m/g, "")).join("\n")).toMatchSnapshot("modal-stop");
	});

	test("confirm modal: clear armed", async () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([task(1)] as never, {}), () => {}, undefined, () => 40, { nowIso: NOW });
		clearInterval(inspector.timer);
		await inspector.refresh();
		inspector.loading = false;
		inspector.tasks = [task(1)];
		inspector.selected = 0;
		inspector.handleInput("c");
		expect((inspector.render(120) as string[]).map((l: string) => l.replace(/\u001b\[[0-9;]*m/g, "")).join("\n")).toMatchSnapshot("modal-clear");
	});

	test("error banner is capped and marked", async () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([task(1)] as never, {}), () => {}, undefined, () => 40, { nowIso: NOW });
		clearInterval(inspector.timer);
		await inspector.refresh();
		inspector.loading = false;
		inspector.tasks = [task(1)];
		inspector.selected = 0;
		inspector.error = Array.from({ length: 20 }, (_, i) => `daemon said ${i}`).join("\n");
		expect((inspector.render(120) as string[]).map((l: string) => l.replace(/\u001b\[[0-9;]*m/g, "")).join("\n")).toMatchSnapshot("error-capped");
	});
});

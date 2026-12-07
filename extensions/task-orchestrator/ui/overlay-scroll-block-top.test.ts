import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { PueueTask } from "../model/task-state.ts";

/**
 * Regression for the /tasks overlay stranding its top rows: the document's
 * lead rows (summary fence, its gap) and the first section header are
 * section-kind, so the cursor can never rest on them - its topmost stop is
 * the first task row. A deep scroll used to come back to that row with
 * start = cursor, leaving "Background ...", the gap and "Subagents (n)"
 * above the fold for the rest of the overlay's life. viewport() now opens
 * the window on the block's top when the cursor lands on a block's first
 * data row; this test drives the real inspector through that path.
 */

const theme = new Proxy({}, {
	get: (_target, property) => property === "bold"
		? (value: string) => value
		: (_color: string, value?: string) => value ?? "",
}) as unknown as Theme;

type TestInspector = {
	loading: boolean;
	selected: number;
	tasks: PueueTask[];
	refreshing: boolean;
	timer: ReturnType<typeof setInterval>;
	render(width: number): string[];
	handleInput(key: string): void;
};

const mkTask = (id: number, agent: boolean, opts: { running?: boolean } = {}): PueueTask => {
	const now = new Date().toISOString();
	return {
		id,
		group: "g",
		status: opts.running ? { Running: { start: now } } : { Done: { result: "Success", start: now, end: now } },
		label: agent
			? "pi-session:s;subagent:reviewer;subagent-model:x;subagent-thinking:low;completion:follow-up"
			: "pi-session:s;completion:follow-up",
		command: agent ? "subagent reviewer" : "sh /tmp/gate.sh",
		original_command: agent ? "pi --subagent reviewer" : "sh /tmp/gate.sh",
		path: "/tmp",
		created_at: now,
	} as PueueTask;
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
	const deadline = Date.now() + 5_000;
	while (inspector.refreshing) {
		if (Date.now() > deadline) throw new Error("the inspector's constructor refresh never settled");
		await new Promise((resolve) => setTimeout(resolve, 1));
	}
	inspector.loading = false;
	inspector.tasks = tasks;
	inspector.selected = 0;
	return inspector;
}

describe("scrolling back to the top", () => {
	test("restores the summary fence and the first section header", async () => {
		const tasks = [
			...Array.from({ length: 53 }, (_, i) => mkTask(500 - i, false, { running: i < 2 })),
			...Array.from({ length: 4 }, (_, i) => mkTask(430 - i, true)),
		];
		const inspector = await inspectorWith(tasks, () => 40);
		// Render after every key: the scroll offset only advances in render().
		for (let i = 0; i < 55; i++) {
			inspector.handleInput("s");
			inspector.render(120);
		}
		inspector.handleInput("\x1b[H"); // Home: first data row of the first block
		const out = inspector.render(120).join("\n");

		expect(out).toContain("Background 2 active");
		expect(out).toContain("Subagents (4)");
		expect(out).toContain("#430");
	});
});

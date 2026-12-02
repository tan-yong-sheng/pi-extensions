import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import type { PueueTask } from "../model/task-state.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { Modal } from "./overlay-modal.ts";

const NOW = "2026-10-22T00:00:00.000Z";
const theme = {
	fg: (_color: string, value: string) => value,
	bold: (value: string) => value,
} as unknown as Theme;

type TestState = {
	expanded: boolean;
	loading: boolean;
	modal: Modal | null;
	error: string | undefined;
	output: string;
	selected: number;
	tasks: PueueTask[];
	timer: ReturnType<typeof setInterval>;
	refresh(): Promise<void>;
	render(width: number): string[];
	handleInput(key: string): void;
};

const task = (id: number, agent: boolean, running = false): PueueTask => ({
	id,
	group: "g",
	status: running
		? { Running: { start: NOW } }
		: { Done: { result: "Success", start: NOW, end: NOW } },
	label: agent
		? "pi-session:s;subagent:reviewer;completion:follow-up"
		: "pi-session:s;completion:follow-up",
	command: agent ? "subagent reviewer" : "sh /tmp/task.sh",
	original_command: agent ? "pi --subagent reviewer" : "sh /tmp/task.sh",
	path: "/tmp",
	created_at: NOW,
});

async function inspector(
	tasks: PueueTask[],
	terminalRows: number,
): Promise<TestState> {
	const state = new TaskInspector(
		theme,
		() => {},
		new FakeTaskBackend(tasks),
		() => {},
		undefined,
		() => terminalRows,
		{ nowIso: NOW },
	) as unknown as TestState;
	clearInterval(state.timer);
	await state.refresh();
	state.loading = false;
	state.tasks = tasks;
	state.selected = 0;
	return state;
}

describe("overlay review regressions", () => {
	test("an error and confirmation never exceed a tiny row budget", async () => {
		for (const rows of [5, 6]) {
			const state = await inspector([task(1, true, true)], rows);
			state.error = "daemon failed\nwith details";
			state.handleInput("k");
			const rendered = state.render(120);

			expect(rendered.length).toBeLessThanOrEqual(rows === 5 ? 3 : 4);
			expect(rendered.some((line) => line.includes("Stop #1?"))).toBe(true);
		}
	});

	test("the error banner reserves room for the confirmation tail", async () => {
		// The tail is sized first, so the banner cannot take the row the
		// pending confirmation needs. What is left for the banner is one row,
		// and one row shows the CAUSE: a count of the hidden lines where the
		// cause should be tells the user nothing about what failed.
		const state = await inspector([task(1, true, true)], 12);
		state.error = "daemon failed\nwith details";
		state.handleInput("k");
		const rendered = state.render(120).join("\n");

		expect(rendered).toContain("Stop #1?");
		expect(rendered).toContain("daemon failed");
		expect(rendered).not.toContain("more error line");
	});

	test("the two-pane hint says Esc collapses Details", async () => {
		const state = await inspector([task(1, true)], 40);
		state.expanded = true;
		state.output = "line";
		const rendered = state.render(140)
			.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""))
			.join("\n");

		expect(rendered).toContain("Esc collapse");
		expect(rendered).not.toContain("Esc close");
	});

	test("the selected task stays visible in a short frame", async () => {
		// The list is one scrollable document, so a short frame shows a window
		// of it and the window follows the cursor. Both tasks are in the
		// document; the selected one is the row on screen.
		const state = await inspector([task(1, true), task(2, false)], 13);
		state.selected = 1;
		const rendered = state.render(120).join("\n");

		expect(rendered).toContain("#1");
		expect(rendered).toContain("❯ #2");
	});
});

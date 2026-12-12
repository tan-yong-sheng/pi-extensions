// program-status-host.test.ts — the mapping from a daemon snapshot to the
// tasks the reporter wants.

import { describe, expect, test } from "bun:test";
import { programStatusTasks } from "./program-status-host.ts";

const SUBAGENT_LABEL = "pi-session:s1;completion:follow-up;subagent:scout";
const SHELL_LABEL = "pi-session:s1;completion:follow-up";

describe("program status tasks", () => {
	test("a subagent task becomes a report task", () => {
		const tasks = programStatusTasks([{ id: 7, status: { Running: {} }, label: SUBAGENT_LABEL }]);
		expect(tasks).toEqual([{ numericId: 7, agent: "scout", state: "running" }]);
	});

	test("a shell task is not a program", () => {
		expect(programStatusTasks([{ id: 7, status: { Running: {} }, label: SHELL_LABEL }])).toEqual([]);
	});

	test("a done task carries its result", () => {
		const tasks = programStatusTasks([{ id: 8, status: { Done: { result: "Success" } }, label: SUBAGENT_LABEL }]);
		expect(tasks[0]).toMatchObject({ state: "done", result: "success" });
	});

	test("a failed task carries its result", () => {
		const tasks = programStatusTasks([{ id: 9, status: { Done: { result: "Failed(1)" } }, label: SUBAGENT_LABEL }]);
		expect(tasks[0]).toMatchObject({ state: "done", result: "failed(1)" });
	});
});

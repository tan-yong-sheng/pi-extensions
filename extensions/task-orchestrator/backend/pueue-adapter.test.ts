import { describe, expect, test } from "bun:test";
import { GROUP, isFailedTask, scopedTasks } from "../model/task-state.ts";
import { legacySessionGroup, parseSessionGroup, sessionGroup } from "./session-groups.ts";

describe("session group isolation", () => {
	test("does not collide when session IDs share their last eight characters", () => {
		const first = sessionGroup("agent-one-12345678");
		const second = sessionGroup("agent-two-12345678");

		expect(first).not.toBe(second);
		expect(first).toMatch(new RegExp(`^pi-${GROUP}-s-[0-9a-f]{16}$`));
		expect(parseSessionGroup(first)).toBe(first.slice(`pi-${GROUP}-`.length));
	});

	test("keeps the legacy name available for reload migration", () => {
		expect(legacySessionGroup("agent-one-12345678")).toBe(`pi-${GROUP}-12345678`);
	});
});

describe("task result classification", () => {
	const doneTask = (result: string) => ({
		id: 1,
		status: { Done: { result } },
	});

	test("counts genuine failures but not intentional stops", () => {
		expect(isFailedTask(doneTask("failed"))).toBe(true);
		expect(isFailedTask(doneTask("success"))).toBe(false);
		for (const result of ["killed", "removed", "cancelled", "canceled", "terminated"]) {
			expect(isFailedTask(doneTask(result))).toBe(false);
		}
	});
});

describe("task scoping", () => {
	test("directory scope stays inside the requested group and working directory", () => {
		const state = {
			tasks: {
				"1": { id: 1, group: `pi-${GROUP}-s-a`, path: process.cwd() },
				"2": { id: 2, group: `pi-${GROUP}-s-b`, path: process.cwd() },
				"3": { id: 3, group: "default", path: process.cwd() },
				"4": { id: 4, group: `pi-${GROUP}-s-c`, path: "/tmp" },
			},
		};

		expect(scopedTasks(state, "directory", undefined, `pi-${GROUP}-s-a`).map((task) => task.id)).toEqual([1]);
		expect(scopedTasks(state, "directory").map((task) => task.id)).toEqual([1, 2]);
		expect(scopedTasks(state, "directory", undefined, undefined, "/tmp").map((task) => task.id)).toEqual([4]);
		expect(scopedTasks(state, "all").map((task) => task.id)).toEqual([1, 2, 4]);
	});

	test("session scope filters tasks even when migration groups coexist", () => {
		const state = {
			tasks: {
				"1": { id: 1, group: `pi-${GROUP}-s-a`, label: "pi-session:session-a;completion:follow-up" },
				"2": { id: 2, group: `pi-${GROUP}-legacy`, label: "pi-session:session-a;completion:notify" },
				"3": { id: 3, group: `pi-${GROUP}-legacy`, label: "pi-session:session-b;completion:follow-up" },
			},
		};

		expect(scopedTasks(state, "session", "session-a").map((task) => task.id)).toEqual([1, 2]);
	});
});

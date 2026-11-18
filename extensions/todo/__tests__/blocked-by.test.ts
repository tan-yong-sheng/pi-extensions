import { describe, expect, test } from "bun:test";
import { reduceTodo, unresolvedBlockers } from "../reducer.ts";
import type { TodoState } from "../types.ts";

describe("todo dependency chains", () => {
	const emptyState: TodoState = { items: [], nextId: 1 };

	test("records blockedBy on add and keeps the state otherwise untouched", () => {
		const first = reduceTodo(emptyState, { type: "add", text: "Design" });
		expect(first.success).toBe(true);

		const second = reduceTodo(first.state, {
			type: "add",
			text: "Write code",
			blockedBy: [1],
		});
		expect(second.success).toBe(true);
		expect(second.state.items[1].blockedBy).toEqual([1]);
		expect(second.state.items[0].blockedBy).toBeUndefined();
		expect(second.message).toContain("blocked by #1");
	});

	test("rejects a blockedBy id that does not exist", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		const res = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [42] });
		expect(res.success).toBe(false);
		expect(res.error).toContain("does not exist");
		expect(res.state).toBe(state);
	});

	test("rejects a self-blocking task", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		// The next id is 2; asking for 2 as its own blocker must fail.
		const res = reduceTodo(state, { type: "add", text: "Design again", blockedBy: [2] });
		expect(res.success).toBe(false);
		expect(res.error).toContain("cannot block itself");
		expect(res.state).toBe(state);
	});

	test("rejects a non-integer blockedBy id", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		const res = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [1.5] });
		expect(res.success).toBe(false);
		expect(res.error).toContain("integer");
		expect(res.state).toBe(state);
	});

	test("deduplicates repeated blockedBy ids", () => {
		const first = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		const second = reduceTodo(first, { type: "add", text: "Write code", blockedBy: [1, 1] });
		expect(second.success).toBe(true);
		expect(second.state.items[1].blockedBy).toEqual([1]);
	});

	test("the dependency graph stays acyclic: a task can only be blocked by existing tasks", () => {
		// 1 <- 2 <- 3. Task 3 names task 2, which names task 1, so no edge can
		// point back at an existing task.
		const s1 = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		const s2 = reduceTodo(s1, { type: "add", text: "Write code", blockedBy: [1] }).state;
		const s3 = reduceTodo(s2, { type: "add", text: "Ship", blockedBy: [2] }).state;

		expect(s3.items[2].blockedBy).toEqual([2]);
		// Making task 1 depend on task 3 is impossible: task 3 must already exist.
		const res = reduceTodo(s3, { type: "add", text: "Retro", blockedBy: [3] });
		expect(res.success).toBe(true);
		expect(res.state.items[3].blockedBy).toEqual([3]);
		// There is no way to edit an existing task's blockers, so no cycle can form.
		expect(res.state.items[1].blockedBy).toEqual([1]);
	});

	test("blocks starting a task whose blocker is not completed", () => {
		const s1 = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		const s2 = reduceTodo(s1, { type: "add", text: "Write code", blockedBy: [1] }).state;

		const res = reduceTodo(s2, { type: "start", id: 2 });
		expect(res.success).toBe(false);
		expect(res.error).toContain("blocked by #1");
		expect(res.state.items[1].status).toBe("pending");
	});

	test("allows starting a task once its blocker is completed", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		state = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [1] }).state;
		state = reduceTodo(state, { type: "start", id: 1 }).state;
		state = reduceTodo(state, { type: "complete", id: 1 }).state;

		const res = reduceTodo(state, { type: "start", id: 2 });
		expect(res.success).toBe(true);
		expect(res.state.items[1].status).toBe("in_progress");
	});

	test("a cancelled blocker does not satisfy the dependency", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		state = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [1] }).state;
		state = reduceTodo(state, { type: "cancel", id: 1, note: "not needed" }).state;

		const res = reduceTodo(state, { type: "start", id: 2 });
		expect(res.success).toBe(false);
		expect(res.error).toContain("blocked by #1");
	});

	test("unresolvedBlockers lists only blockers that are not completed", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		state = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [1] }).state;

		const item = state.items[1]!;
		expect(unresolvedBlockers(state, item)).toEqual([1]);

		state = reduceTodo(state, { type: "start", id: 1 }).state;
		state = reduceTodo(state, { type: "complete", id: 1 }).state;
		expect(unresolvedBlockers(state, state.items[1]!)).toEqual([]);
	});
});

describe("todo dependency guards", () => {
	const emptyState: TodoState = { items: [], nextId: 1 };

	test("rejects a cancelled blocker, which could never be completed", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		state = reduceTodo(state, { type: "cancel", id: 1, note: "dropped" }).state;

		const res = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [1] });
		expect(res.success).toBe(false);
		expect(res.error).toContain("is cancelled");
		expect(res.state).toBe(state);
	});

	test("refuses to cancel a task that other tasks depend on", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		state = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [1] }).state;

		const res = reduceTodo(state, { type: "cancel", id: 1, note: "dropped" });
		expect(res.success).toBe(false);
		expect(res.error).toContain("blocks #2");
		expect(res.state).toBe(state);
	});

	test("allows cancelling a blocker whose dependents are already terminal", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Design" }).state;
		state = reduceTodo(state, { type: "add", text: "Write code", blockedBy: [1] }).state;
		state = reduceTodo(state, { type: "cancel", id: 2, note: "not needed" }).state;

		const res = reduceTodo(state, { type: "cancel", id: 1, note: "dropped" });
		expect(res.success).toBe(true);
		expect(res.state.items[0].status).toBe("cancelled");
	});

	test("trims a padded group label and drops a whitespace-only one", () => {
		const padded = reduceTodo(emptyState, { type: "add", text: "Design", group: "  design  " });
		expect(padded.success).toBe(true);
		expect(padded.state.items[0].group).toBe("design");
		expect(padded.message).toContain("[design]");

		const blank = reduceTodo(emptyState, { type: "add", text: "Design", group: "   " });
		expect(blank.success).toBe(true);
		expect(blank.state.items[0].group).toBeUndefined();
		expect(blank.message).not.toContain("[");
	});

	test("normalizes an empty dependency list away", () => {
		const res = reduceTodo(emptyState, { type: "add", text: "Design", blockedBy: [] });
		expect(res.success).toBe(true);
		expect(res.state.items[0].blockedBy).toBeUndefined();
		expect(res.message).not.toContain("blocked by");
	});

	test("rejects add when nextId reaches the safe integer limit", () => {
		const state: TodoState = { items: [], nextId: Number.MAX_SAFE_INTEGER };
		const res = reduceTodo(state, { type: "add", text: "Overflow" });
		expect(res.success).toBe(false);
		expect(res.error).toContain("ID limit");
		expect(res.state).toBe(state);
	});
});

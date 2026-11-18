import { describe, expect, test } from "bun:test";
import { reduceTodo } from "../reducer.ts";
import type { TodoState } from "../types.ts";

describe("todo reducer", () => {
	const emptyState: TodoState = { items: [], nextId: 1 };

	test("adds tasks in pending state", () => {
		const r1 = reduceTodo(emptyState, { type: "add", text: "Task 1" });
		expect(r1.success).toBe(true);
		expect(r1.state.items.length).toBe(1);
		expect(r1.state.items[0]).toEqual({ id: 1, text: "Task 1", status: "pending" });
		expect(r1.state.nextId).toBe(2);

		const r2 = reduceTodo(r1.state, { type: "add", text: "Task 2" });
		expect(r2.success).toBe(true);
		expect(r2.state.items.length).toBe(2);
		expect(r2.state.items[1].id).toBe(2);
		expect(r2.state.nextId).toBe(3);
	});

	test("rejects add with empty text", () => {
		const res = reduceTodo(emptyState, { type: "add", text: "   " });
		expect(res.success).toBe(false);
		expect(res.error).toContain("required");
		expect(res.state.items.length).toBe(0);
	});

	test("transitions pending -> in_progress on start", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		const res = reduceTodo(state, { type: "start", id: 1 });
		expect(res.success).toBe(true);
		expect(res.state.items[0].status).toBe("in_progress");
	});

	test("CRITICAL: rejects pending -> completed directly (anti-batching)", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		// Try to complete without starting:
		const res = reduceTodo(state, { type: "complete", id: 1 });
		expect(res.success).toBe(false);
		expect(res.error).toContain("must start the task ('start' action) before marking it completed");
		expect(res.state.items[0].status).toBe("pending");
	});

	test("allows in_progress -> completed", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		state = reduceTodo(state, { type: "start", id: 1 }).state;
		const res = reduceTodo(state, { type: "complete", id: 1 });
		expect(res.success).toBe(true);
		expect(res.state.items[0].status).toBe("completed");
	});

	test("idempotent complete for already completed task", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		state = reduceTodo(state, { type: "start", id: 1 }).state;
		state = reduceTodo(state, { type: "complete", id: 1 }).state;
		const res = reduceTodo(state, { type: "complete", id: 1 });
		expect(res.success).toBe(true);
		expect(res.state.items[0].status).toBe("completed");
	});

	test("enforces allowParallelInProgress = false", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		state = reduceTodo(state, { type: "add", text: "Task 2" }).state;

		// Start task 1
		state = reduceTodo(state, { type: "start", id: 1 }, { allowParallelInProgress: false }).state;
		expect(state.items[0].status).toBe("in_progress");

		// Attempt to start task 2 while task 1 is in_progress
		const fail = reduceTodo(state, { type: "start", id: 2 }, { allowParallelInProgress: false });
		expect(fail.success).toBe(false);
		expect(fail.error).toContain("already in_progress");
		expect(fail.state.items[1].status).toBe("pending");

		// Complete task 1, then task 2 can be started
		state = reduceTodo(state, { type: "complete", id: 1 }, { allowParallelInProgress: false }).state;
		const ok = reduceTodo(state, { type: "start", id: 2 }, { allowParallelInProgress: false });
		expect(ok.success).toBe(true);
		expect(ok.state.items[1].status).toBe("in_progress");
	});

	test("allows batch start when parallel is permitted", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		state = reduceTodo(state, { type: "add", text: "Task 2" }).state;

		const res = reduceTodo(state, { type: "start", ids: [1, 2] }, { allowParallelInProgress: true });
		expect(res.success).toBe(true);
		expect(res.state.items[0].status).toBe("in_progress");
		expect(res.state.items[1].status).toBe("in_progress");
	});

	test("handles cancel with optional note and clear", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		state = reduceTodo(state, { type: "cancel", id: 1, note: "Blocked by dependency" }).state;
		expect(state.items[0].status).toBe("cancelled");
		expect(state.items[0].note).toBe("Blocked by dependency");

		// Cannot complete a cancelled task
		const badComp = reduceTodo(state, { type: "complete", id: 1 });
		expect(badComp.success).toBe(false);

		// Clear
		const cleared = reduceTodo(state, { type: "clear" });
		expect(cleared.success).toBe(true);
		expect(cleared.state.items.length).toBe(0);
		expect(cleared.state.nextId).toBe(1);
	});

	test("lists the tasks without changing the state", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		state = reduceTodo(state, { type: "start", id: 1 }).state;

		const res = reduceTodo(state, { type: "list" });
		expect(res.success).toBe(true);
		expect(res.message).toContain("#1 [in_progress] Task 1");
		// Read-only: the very same state object comes back.
		expect(res.state).toBe(state);
	});

	test("lists an empty plan without failing", () => {
		const res = reduceTodo(emptyState, { type: "list" });
		expect(res.success).toBe(true);
		expect(res.message).toBe("No tasks.");
		expect(res.state).toBe(emptyState);
	});

	test("attaches a cancellation reason to a task cancelled without one", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Obsolete step" }).state;
		state = reduceTodo(state, { type: "cancel", id: 1 }).state;
		expect(state.items[0].note).toBeUndefined();

		const result = reduceTodo(state, { type: "cancel", id: 1, note: "Superseded by the rewrite" });
		expect(result.success).toBe(true);
		expect(result.state.items[0].note).toBe("Superseded by the rewrite");
		expect(result.message).toContain("Superseded by the rewrite");
	});

	test("keeps the existing cancellation reason on a repeat cancel", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Obsolete step" }).state;
		state = reduceTodo(state, { type: "cancel", id: 1, note: "first reason" }).state;

		const result = reduceTodo(state, { type: "cancel", id: 1, note: "second reason" });
		expect(result.success).toBe(true);
		expect(result.state.items[0].note).toBe("first reason");
		expect(result.state).toBe(state);
	});

	test("ignores an empty cancellation reason on an already-cancelled task", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Obsolete step" }).state;
		state = reduceTodo(state, { type: "cancel", id: 1 }).state;

		const result = reduceTodo(state, { type: "cancel", id: 1, note: "   " });
		expect(result.success).toBe(true);
		expect(result.state.items[0].note).toBeUndefined();
		expect(result.state).toBe(state);
	});

	test("rejects unknown ids without mutating state", () => {
		let state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		state = reduceTodo(state, { type: "start", id: 1 }).state;

		for (const action of [
			{ type: "start" as const, id: 99 },
			{ type: "start" as const, ids: [1, 99] },
			{ type: "complete" as const, id: 99 },
			{ type: "cancel" as const, id: 99 },
		]) {
			const res = reduceTodo(state, action);
			expect(res.success).toBe(false);
			expect(res.error).toContain("not found");
			expect(res.state).toEqual(state);
		}
	});

	test("treats a duplicate id batch as one start", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;

		// Distinct-but-repeated ids must not look like parallel work to the guard.
		const res = reduceTodo(state, { type: "start", ids: [1, 1] }, { allowParallelInProgress: false });
		expect(res.success).toBe(true);
		expect(res.message).toBe("Started task(s): #1");
		expect(res.state.items[0].status).toBe("in_progress");
	});

	test("falls back to id when ids is an empty array", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;
		const res = reduceTodo(state, { type: "start", id: 1, ids: [] });
		expect(res.success).toBe(true);
		expect(res.state.items[0].status).toBe("in_progress");
	});

	test("rejects start/complete/cancel with no id", () => {
		const state = reduceTodo(emptyState, { type: "add", text: "Task 1" }).state;

		for (const action of [
			{ type: "start" as const },
			{ type: "start" as const, ids: [] },
			{ type: "complete" as const },
			{ type: "cancel" as const },
		]) {
			const res = reduceTodo(state, action);
			expect(res.success).toBe(false);
			expect(res.error).toContain("required");
			expect(res.state).toEqual(state);
		}
	});
});

import { describe, expect, test } from "bun:test";
import { isTodoState } from "../state.ts";

describe("isTodoState", () => {
	test("accepts a well-formed state", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "Step 1", status: "completed" },
					{ id: 2, text: "Step 2", status: "in_progress" },
				],
			}),
		).toBe(true);
		expect(isTodoState({ items: [], nextId: 1 })).toBe(true);
	});

	test("rejects non-objects and missing containers", () => {
		for (const value of [undefined, null, "state", 42, [], {}, { items: [] }, { items: "nope", nextId: 1 }]) {
			expect(isTodoState(value)).toBe(false);
		}
	});

	test("rejects an invalid item", () => {
		const base = { nextId: 2, items: [{ id: 1, text: "Step", status: "pending" }] };
		const cases = [
			{ ...base, items: [null] },
			{ ...base, items: [{ id: 1, text: "Step", status: "bogus" }] },
			{ ...base, items: [{ id: "1", text: "Step", status: "pending" }] },
			{ ...base, items: [{ id: 1, text: "", status: "pending" }] },
			{ ...base, items: [{ id: 1, status: "pending" }] },
			{ ...base, items: [{ id: 1.5, text: "Step", status: "pending" }] },
			{ ...base, items: [{ id: 1, text: "Step", status: "pending", note: 42 }] },
			{ ...base, items: [{ id: 1, text: "Step", status: "pending", note: null }] },
			{ ...base, items: [{ id: 1, text: "Step", status: "pending", blockedBy: "1" }] },
			{ ...base, items: [{ id: 1, text: "Step", status: "pending", blockedBy: [1.5] }] },
			{ ...base, items: [{ id: 1, text: "Step", status: "pending", blockedBy: ["1"] }] },
			{ ...base, items: [{ id: 1, text: "Step", status: "pending", group: 7 }] },
		];
		for (const value of cases) {
			expect(isTodoState(value)).toBe(false);
		}
	});

	test("accepts a string cancellation note and an absent note", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "Step", status: "cancelled", note: "blocked upstream" },
					{ id: 2, text: "Other", status: "pending" },
				],
			}),
		).toBe(true);
	});

	test("accepts a dependency list and a group label", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "Design", status: "completed" },
					{ id: 2, text: "Write code", status: "pending", blockedBy: [1], group: "build" },
				],
			}),
		).toBe(true);
	});

	test("rejects duplicate ids and a non-integer nextId", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "A", status: "pending" },
					{ id: 1, text: "B", status: "pending" },
				],
			}),
		).toBe(false);
		expect(isTodoState({ nextId: 1.5, items: [] })).toBe(false);
	});
});

describe("isTodoState dependency references", () => {
	test("rejects a blocker that is not in the snapshot", () => {
		expect(
			isTodoState({
				nextId: 2,
				items: [{ id: 1, text: "Step", status: "pending", blockedBy: [7] }],
			}),
		).toBe(false);
	});

	test("rejects a self reference", () => {
		expect(
			isTodoState({
				nextId: 2,
				items: [{ id: 1, text: "Step", status: "pending", blockedBy: [1] }],
			}),
		).toBe(false);
	});

	test("accepts a blocker that is in the snapshot", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "Design", status: "completed" },
					{ id: 2, text: "Code", status: "pending", blockedBy: [1] },
				],
			}),
		).toBe(true);
	});

	test("rejects duplicate blocker ids", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "Design", status: "completed" },
					{ id: 2, text: "Code", status: "pending", blockedBy: [1, 1] },
				],
			}),
		).toBe(false);
	});
});

describe("isTodoState dependency graph", () => {
	test("rejects a snapshot with a dependency cycle", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "A", status: "pending", blockedBy: [2] },
					{ id: 2, text: "B", status: "pending", blockedBy: [1] },
				],
			}),
		).toBe(false);
	});

	test("rejects a nextId that is not greater than every existing id", () => {
		expect(
			isTodoState({
				nextId: 2,
				items: [
					{ id: 1, text: "A", status: "pending" },
					{ id: 2, text: "B", status: "pending" },
				],
			}),
		).toBe(false);
		expect(
			isTodoState({
				nextId: 0,
				items: [],
			}),
		).toBe(false);
	});

	test("rejects a live task that depends on a cancelled blocker", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "Design", status: "cancelled" },
					{ id: 2, text: "Code", status: "pending", blockedBy: [1] },
				],
			}),
		).toBe(false);
	});

	test("accepts a terminal task that depends on a cancelled blocker", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "Design", status: "cancelled" },
					{ id: 2, text: "Code", status: "completed", blockedBy: [1] },
				],
			}),
		).toBe(true);
	});

	test("accepts a long dependency chain without exhausting the call stack", () => {
		const items = Array.from({ length: 20000 }, (_, index) => ({
			id: index + 1,
			text: `Step ${index + 1}`,
			status: "pending" as const,
			...(index > 0 ? { blockedBy: [index] } : {}),
		}));
		expect(isTodoState({ nextId: items.length + 1, items })).toBe(true);
	});
});

describe("isTodoState identifier and ordering invariants", () => {
	test("rejects a task id below one", () => {
		expect(isTodoState({ nextId: 1, items: [{ id: -1, text: "Step", status: "pending" }] })).toBe(false);
		expect(isTodoState({ nextId: 1, items: [{ id: 0, text: "Step", status: "pending" }] })).toBe(false);
	});

	test("rejects a forward reference to a task that does not exist yet", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "A", status: "pending", blockedBy: [2] },
					{ id: 2, text: "B", status: "completed" },
				],
			}),
		).toBe(false);
	});

	test("rejects an in-progress task whose blocker is not completed", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "A", status: "pending" },
					{ id: 2, text: "B", status: "in_progress", blockedBy: [1] },
				],
			}),
		).toBe(false);
	});

	test("accepts an in-progress task whose blocker is completed", () => {
		expect(
			isTodoState({
				nextId: 3,
				items: [
					{ id: 1, text: "A", status: "completed" },
					{ id: 2, text: "B", status: "in_progress", blockedBy: [1] },
				],
			}),
		).toBe(true);
	});
});

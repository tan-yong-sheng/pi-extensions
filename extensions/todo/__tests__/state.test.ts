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
		];
		for (const value of cases) {
			expect(isTodoState(value)).toBe(false);
		}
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

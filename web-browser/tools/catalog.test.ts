import { describe, expect, test } from "bun:test";
import { stableToolNames } from "./catalog.ts";

describe("stableToolNames", () => {
	test("deduplicates", () => {
		expect(stableToolNames(["a", "b", "a"])).toEqual(["a", "b"]);
	});

	test("sorts deterministically regardless of input order", () => {
		expect(stableToolNames(["z", "a", "m"])).toEqual(["a", "m", "z"]);
		expect(stableToolNames(["a", "m", "z"])).toEqual(["a", "m", "z"]);
	});

	test("returns a new array rather than mutating the input", () => {
		const input = ["b", "a"];
		const out = stableToolNames(input);
		expect(input).toEqual(["b", "a"]);
		expect(out).not.toBe(input);
	});

	test("handles an empty list", () => {
		expect(stableToolNames([])).toEqual([]);
	});
});

import { describe, expect, test } from "bun:test";
import { boundedText, positiveLimit } from "./output-limits.ts";

describe("boundedText", () => {
	test("returns short text unchanged", () => {
		expect(boundedText("hello", 100)).toBe("hello");
	});

	test("returns empty string for a non-positive limit", () => {
		expect(boundedText("hello", 0)).toBe("");
		expect(boundedText("hello", -1)).toBe("");
	});

	test("truncates and appends an explicit marker naming the label", () => {
		const out = boundedText("x".repeat(500), 100, "subagent result");
		expect(out.length).toBeLessThanOrEqual(100);
		expect(out).toContain("[subagent result truncated: 500 characters total]");
	});

	test("marker reports the pre-truncation length", () => {
		// The count must describe the original text, not the already-sliced one,
		// otherwise every nested truncation would under-report.
		const out = boundedText("y".repeat(1000), 200);
		expect(out).toContain("1000 characters total");
	});

	test("never exceeds the limit even when the marker alone is longer", () => {
		const longLabel = "l".repeat(500);
		const out = boundedText("z".repeat(900), 50, longLabel);
		expect(out.length).toBeLessThanOrEqual(50);
	});

	test("is idempotent in the sense that re-bounding does not change the text", () => {
		const once = boundedText("q".repeat(4000), 500, "overlay log");
		const twice = boundedText(once, 500, "overlay log");
		// Content equality, not just the length cap: the old assertion passed
		// even if the second call truncated `once` again.
		expect(twice).toBe(once);
		expect(twice.length).toBeLessThanOrEqual(500);
	});

	test("handles multi-byte characters without splitting the budget", () => {
		const out = boundedText("é".repeat(400), 101);
		expect(out.length).toBeLessThanOrEqual(101);
	});

	test("never ends the retained prefix on a lone surrogate from an astral character", () => {
		// é is one UTF-16 code unit, so the case above cannot reach this. An
		// emoji is a surrogate pair, and an odd cut offset lands between the
		// halves — which used to emit a broken code unit to the model.
		for (const maxChars of [59, 61, 63]) {
			const out = boundedText("😀".repeat(40), maxChars, "x");
			const prefix = out.split("\n\n[")[0] ?? "";
			expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(prefix)).toBe(false);
			expect(out.length).toBeLessThanOrEqual(maxChars);
		}
	});
});

describe("positiveLimit", () => {
	test("parses a positive integer", () => {
		expect(positiveLimit("5000", 10)).toBe(5000);
	});

	test("floors a fractional value", () => {
		expect(positiveLimit("12.9", 10)).toBe(12);
	});

	test.each([
		["undefined", undefined],
		["empty string", ""],
		["zero", "0"],
		["negative", "-5"],
		["non-numeric", "abc"],
		["NaN", "NaN"],
	])("falls back for %s", (_label, value) => {
		expect(positiveLimit(value, 42)).toBe(42);
	});
});
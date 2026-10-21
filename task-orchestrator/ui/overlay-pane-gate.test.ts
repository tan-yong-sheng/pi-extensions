import { describe, expect, test } from "bun:test";
import { twoPaneSplit, TWO_PANE_MIN_INNER_WIDTH } from "./overlay-budget.ts";

/**
 * The two-pane gate and the split ratio, after the third pass.
 *
 * History worth keeping: the gate was a round 110 chosen arithmetically, which
 * put two-pane out of reach on the operator's 110-column window — the overlay
 * renders at 90% width, so a 110-column terminal only offers 107 content
 * columns. The gate is now DERIVED from what each pane must show, and the split
 * is adaptive rather than a fixed ratio.
 */

describe("two-pane gate is derived, not rounded", () => {
	test("the gate is the two pane minima plus the separator", () => {
		// list needs 42 (32 row prefix + a readable command), details needs 52
		// (its widest label), plus one separator column.
		expect(TWO_PANE_MIN_INNER_WIDTH).toBe(42 + 1 + 52);
	});

	test("a 110-column terminal gets two panes", () => {
		// Regression for the operator's screenshot: 90% of 110 is 99, minus the
		// border and padding leaves 96 content columns. The old gate of 110
		// refused this; the derived gate of 95 accepts it.
		expect(twoPaneSplit(96)).not.toBeNull();
	});

	test("just below the gate stays single-column so the page fallback applies", () => {
		expect(twoPaneSplit(TWO_PANE_MIN_INNER_WIDTH - 1)).toBeNull();
	});
});

describe("adaptive split", () => {
	test("the list is pinned at its minimum and Details absorbs the surplus", () => {
		const atGate = twoPaneSplit(TWO_PANE_MIN_INNER_WIDTH)!;
		const wide = twoPaneSplit(240)!;

		expect(atGate.list).toBe(42);
		// The list does not grow with the terminal: past ~60 columns it gains
		// nothing, while Details keeps benefiting.
		expect(wide.list).toBe(42);
		expect(wide.details).toBeGreaterThan(atGate.details);
	});

	test("the details share grows with width instead of staying a fixed ratio", () => {
		const shares = [95, 130, 180, 240].map((w) => {
			const s = twoPaneSplit(w)!;
			return s.details / w;
		});

		// Strictly increasing: a fixed 60/40 would keep this flat.
		for (let i = 1; i < shares.length; i++) expect(shares[i]!).toBeGreaterThan(shares[i - 1]!);
	});

	test("both cells plus the separator always fill the content width exactly", () => {
		for (const width of [95, 96, 110, 130, 200, 260]) {
			const s = twoPaneSplit(width)!;

			expect(s.list + 1 + s.details).toBe(width);
		}
	});

	test("Details is never narrower than its minimum", () => {
		const s = twoPaneSplit(TWO_PANE_MIN_INNER_WIDTH)!;

		expect(s.details).toBeGreaterThanOrEqual(52);
	});

	test("the list never drops below its own minimum", () => {
		for (const width of [95, 110, 300]) {
			expect(twoPaneSplit(width)!.list).toBeGreaterThanOrEqual(42);
		}
	});
});

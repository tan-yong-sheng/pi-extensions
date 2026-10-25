import { describe, expect, test } from "bun:test";
import {
	allocateGroupRows,
	contentRows,
	detailWindow,
	frameChrome,
	listDetailsShare,
	listWindow,
	MIN_DETAILS_ROWS,
	MIN_FRAME_ROWS,
	MIN_LIST_ROWS,
	OVERLAY_HEIGHT_FRACTION,
	overlayRowBudget,
	splitRows,
	splitRowsPrioritized,
	TWO_PANE_MIN_INNER_WIDTH,
	twoPaneSplit,
} from "./overlay-budget.ts";

// The overlay is declared `maxHeight: "80%"` with `margin: 1` (index.ts).
// pi-tui resolves a percentage against terminal height with Math.floor and
// then clamps to `termHeight - 2 * margin`, then hard-slices the render()
// tail past that height with no marker (tui.js resolveOverlayLayout +
// composite). So a component that renders more rows than this budget has
// rows that no key can ever reach. Every count below is that budget.

describe("overlay row budget", () => {
	test("mirrors pi-tui's 80% resolution, floored", () => {
		expect(overlayRowBudget(40)).toBe(32);
		expect(overlayRowBudget(30)).toBe(24);
		expect(overlayRowBudget(50)).toBe(40);
		// floor(37 * 0.8) = 29, not 29.6.
		expect(overlayRowBudget(37)).toBe(29);
	});

	test("clamps to the space margin leaves, never to zero or negative", () => {
		// A 2-row terminal leaves availHeight = max(1, 2 - 2) = 1, but the frame
		// itself needs three rows, so the floor wins: a budget below the frame
		// cannot be honoured and pi-tui would silently clip the box.
		expect(overlayRowBudget(2)).toBe(MIN_FRAME_ROWS);
		expect(overlayRowBudget(1)).toBe(MIN_FRAME_ROWS);
		// Nonsense input degrades to a usable fixed height, not NaN.
		expect(overlayRowBudget(Number.NaN)).toBeGreaterThan(0);
		expect(overlayRowBudget(-10)).toBe(MIN_FRAME_ROWS);
		expect(Number.isNaN(overlayRowBudget(Number.NaN))).toBe(false);
	});

	test("the fraction and margin match the declared overlay options", () => {
		// Pinned to index.ts's `maxHeight: "80%", margin: 1`. Changing either
		// without this number makes every window in Details a lie. Asserting
		// concrete budgets (not just `height * fraction`) keeps this honest
		// where the margin clamp applies.
		expect(OVERLAY_HEIGHT_FRACTION).toBe(0.8);
		expect(overlayRowBudget(100)).toBe(80);
		expect(overlayRowBudget(40)).toBe(32);
		// 4-row terminal: 80% is 3, and the margin clamp leaves 2 — the frame
		// floor still reports 3 because the box cannot be drawn smaller.
		expect(overlayRowBudget(4)).toBe(MIN_FRAME_ROWS);
		// 10 rows: 80% is 8 and the clamp leaves 8, so both agree.
		expect(overlayRowBudget(10)).toBe(8);
	});
});

describe("frame chrome and content rows", () => {
	test("a roomy terminal keeps the hint and both spacers", () => {
		const c = frameChrome(32);

		expect(c).toEqual({ hint: true, spacers: true, rows: MIN_FRAME_ROWS + 3 });
	});

	test("the hint survives after the spacers are dropped", () => {
		// The hint names the keys, so it is the last optional row to go.
		const tight = frameChrome(MIN_FRAME_ROWS + 3);
		expect(tight.hint).toBe(true);
		expect(tight.spacers).toBe(false);

		const tighter = frameChrome(MIN_FRAME_ROWS + 2);
		expect(tighter.hint).toBe(false);
		expect(tighter.spacers).toBe(false);
	});

	test("the frame never costs less than the irreducible rows", () => {
		for (const budget of [1, 2, 3, MIN_FRAME_ROWS]) {
			expect(frameChrome(budget).rows).toBe(MIN_FRAME_ROWS);
		}
	});

	test("content rows subtract the frame and the tail, never going negative", () => {
		const roomy = contentRows(32, 0);
		// 32 - (3 frame rows + 1 hint + 2 spacers) = 26. Spelled out rather
		// than recomputed from the same `chrome` the implementation returns,
		// so a wrong chrome count cannot pass this assertion.
		expect(roomy.rows).toBe(26);
		// A tail longer than the budget yields zero content, not a negative slice.
		expect(contentRows(10, 50).rows).toBe(0);
		expect(contentRows(3, 0).rows).toBe(0);
	});

	test("an empty tail leaves the whole remainder to content", () => {
		const a = contentRows(40, 0).rows;
		const b = contentRows(40, 2).rows;

		expect(a - b).toBe(2);
	});
});

describe("list window", () => {
	test("shows every task when the group fits, with no pager noise", () => {
		const w = listWindow(6, 20, 0);

		expect(w).toEqual({ start: 0, count: 6, above: 0, below: 0 });
	});

	test("never hides a selection: the window follows the cursor", () => {
		// 16 running tasks in a 10-row window — the defect this replaces
		// hardcoded maxRows = 10 for: 6 running tasks were unreachable.
		const w = listWindow(16, 10, 15);

		expect(w.count).toBe(10);
		expect(w.start).toBe(6);
		expect(w.start + w.count).toBe(16);
		expect(w.below).toBe(0);
		expect(w.above).toBe(6);
		// The selected index is inside the window.
		expect(15).toBeGreaterThanOrEqual(w.start);
		expect(15).toBeLessThan(w.start + w.count);
	});

	test("keeps the cursor visible at both ends", () => {
		expect(listWindow(40, 10, 0)).toMatchObject({ start: 0, above: 0, below: 30 });
		expect(listWindow(40, 10, 20)).toMatchObject({ start: 11, above: 11, below: 19 });
		expect(listWindow(40, 10, 39)).toMatchObject({ start: 30, above: 30, below: 0 });
	});

	test("zero budget or empty group yields no rows, never a negative index", () => {
		expect(listWindow(5, 0, 0)).toEqual({ start: 0, count: 0, above: 0, below: 5 });
		expect(listWindow(0, 10, 0)).toEqual({ start: 0, count: 0, above: 0, below: 0 });
		expect(listWindow(5, -3, 2).count).toBe(0);
	});
});

describe("details window", () => {
	test("scrolls a whole block and reports what is off-screen", () => {
		expect(detailWindow(28, 16, 0)).toEqual({ start: 0, count: 16, above: 0, below: 12 });
		expect(detailWindow(28, 16, 12)).toEqual({ start: 12, count: 16, above: 12, below: 0 });
	});

	test("clamps an over-scrolled position instead of rendering a blank window", () => {
		// `End` sets detailsScroll to MAX_SAFE_INTEGER; the window must still
		// land on the last page, not past it.
		expect(detailWindow(28, 16, Number.MAX_SAFE_INTEGER)).toEqual({ start: 12, count: 16, above: 12, below: 0 });
		expect(detailWindow(10, 24, 0)).toEqual({ start: 0, count: 10, above: 0, below: 0 });
	});
});

describe("splitRows", () => {
	test("gives every demand its full size when the budget covers them", () => {
		expect(splitRows([4, 3], 20)).toEqual([4, 3]);
	});

	test("splits a short budget fairly instead of starving the second group", () => {
		// Agents and shell groups share one budget: an equal-share start with
		// leftovers handed to whoever is still hungry.
		const out = splitRows([50, 2], 10);

		expect(out.reduce((a, b) => a + b, 0)).toBe(10);
		expect(out[1]).toBe(2);
		expect(out[0]).toBe(8);
	});

	test("splits evenly when both groups are hungry", () => {
		const out = splitRows([20, 20], 10);

		expect(out).toEqual([5, 5]);
	});

	test("no budget means no rows, and an empty demand list stays empty", () => {
		expect(splitRows([5, 5], 0)).toEqual([0, 0]);
		expect(splitRows([], 10)).toEqual([]);
		expect(splitRows([0, 0], 10)).toEqual([0, 0]);
	});
});

describe("list and details share one content budget", () => {
	test("a short list leaves the rest of the height to Details", () => {
		// 1 running + 65 finished folded: the list needs 6 rows, Details
		// takes everything else. This is the whole point of the budget.
		const share = listDetailsShare(22, 6);

		expect(share.list).toBe(6);
		expect(share.details).toBe(16);
	});

	test("a long list is capped so Details keeps a readable floor", () => {
		// 16 running + 50 done: the list would eat the overlay if uncapped.
		const share = listDetailsShare(24, 66);

		expect(share.list).toBeLessThanOrEqual(24 - MIN_DETAILS_ROWS);
		expect(share.details).toBeGreaterThanOrEqual(MIN_DETAILS_ROWS);
		expect(share.list + share.details).toBe(24);
	});

	test("list-only mode gives the whole budget to the list", () => {
		expect(listDetailsShare(30, 66, false)).toEqual({ list: 30, details: 0 });
	});

	test("a tiny overlay still honours its floors when they fit", () => {
		const share = listDetailsShare(12, 66);

		expect(share.list).toBeGreaterThanOrEqual(MIN_LIST_ROWS);
		expect(share.details).toBeGreaterThanOrEqual(MIN_DETAILS_ROWS);
		expect(share.list + share.details).toBe(12);
	});
});

describe("prioritized split (live work before history)", () => {
	test("funds live work before finished history", () => {
		// 16 running agents vs 25 finished shell rows in 20 rows: an even split
		// would show 10 agents and hide 6 running tasks.
		const shares = splitRowsPrioritized([16, 25], [16, 0], 20);

		expect(shares[0]).toBe(16);
		expect(shares[1]).toBe(4);
	});

	test("hands the leftover to whichever group still wants rows", () => {
		const shares = splitRowsPrioritized([5, 5], [2, 0], 8);

		expect(shares.reduce((a, b) => a + b, 0)).toBe(8);
		expect(shares[0]).toBeGreaterThanOrEqual(2);
	});

	test("a budget below the priority demand still fills every row", () => {
		const shares = splitRowsPrioritized([16, 16], [16, 16], 10);

		expect(shares.reduce((a, b) => a + b, 0)).toBe(10);
	});

	test("no priorities behaves like the plain fair split", () => {
		expect(splitRowsPrioritized([20, 20], [0, 0], 10)).toEqual([5, 5]);
	});

	test("a scarce budget does not let the first group consume all priority", () => {
		// Agents come first in the group list. Funding priorities group by group
		// gave agents everything and hid running shell tasks entirely.
		const shares = splitRowsPrioritized([16, 8], [16, 8], 12);

		expect(shares[1]).toBeGreaterThan(0);
		expect(shares.reduce((a, b) => a + b, 0)).toBe(12);
	});

	test("a large priority on one group does not starve a small one", () => {
		const shares = splitRowsPrioritized([40, 4], [40, 4], 12);

		// Round-robin funds the small group in full before the big one keeps
		// taking rows.
		expect(shares[1]).toBe(4);
	});
});

describe("group allocation (review findings)", () => {
	test("a priority demand larger than its share still shows every priority task", () => {
		// 16 running + 25 finished: the priority demand is 16, so the group
		// needs 17 share rows (16 tasks + its pager), not 16 — otherwise one
		// running task hides behind the pager row.
		const shares = allocateGroupRows([{ total: 41, priority: 16 }, { total: 25, priority: 0 }], 24);
		const agents = shares[0]!;
		const shown = Math.min(41, agents - 1);

		expect(shown).toBeGreaterThanOrEqual(16);
	});

	test("two long groups in a tight budget still show tasks", () => {
		// Both groups would get a share of 1 and be dropped, leaving an empty
		// list even though there was room for one truncated group.
		const shares = allocateGroupRows([{ total: 40, priority: 0 }, { total: 40, priority: 0 }], 10);

		expect(shares.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
	});

	test("no group that can show a task is dropped", () => {
		const shares = allocateGroupRows([{ total: 40, priority: 0 }, { total: 40, priority: 0 }], 10);
		const rendered = shares.filter((s) => (s > 0 ? s - 1 : 0) >= 1).length;

		expect(rendered).toBeGreaterThanOrEqual(1);
	});

	test("a group that fits entirely needs no pager row", () => {
		const shares = allocateGroupRows([{ total: 3, priority: 0 }], 10);

		expect(shares[0]).toBe(3);
	});

	test("the selected group receives a row even without priority", () => {
		const shares = allocateGroupRows([
			{ total: 1, priority: 0 },
			{ total: 1, priority: 0 },
		], 5, 1);

		expect(shares[1]).toBeGreaterThan(0);
	});

	test("the selected group is never released, even when others want the rows", () => {
		// 20 live agents vs 5 live shell tasks holding the cursor: without this
		// the shell group got 0 and the highlight vanished from the list.
		for (const budget of [4, 5, 6, 7, 8]) {
			const shares = allocateGroupRows([{ total: 20, priority: 20 }, { total: 5, priority: 5 }], budget, 1);

			expect({ budget, shell: shares[1]! > 0 }).toEqual({ budget, shell: true });
		}
	});

	test("the selection wins the remainder when nothing can show a title plus a task", () => {
		const shares = allocateGroupRows([{ total: 20, priority: 20 }, { total: 5, priority: 5 }], 6, 1);

		expect(shares[1]).toBeGreaterThan(0);
	});

	test("without a selection the largest group still takes the remainder", () => {
		const shares = allocateGroupRows([{ total: 3, priority: 0 }, { total: 40, priority: 0 }], 6);

		expect(shares[1]).toBeGreaterThan(0);
	});

	test("a group pushed below its total still shows its priority count", () => {
		// Two all-active groups: neither knows it will be truncated up front, so
		// reserving a pager from `priority >= total` cost each one a live task.
		const shares = allocateGroupRows([{ total: 10, priority: 10 }, { total: 10, priority: 10 }], 10);
		// Each group gets a share, and every share is enough for a task plus its
		// pager: no group renders a bare title and none renders zero tasks.
		for (const share of shares) expect(share >= 2).toBe(true);
	});

	test("a truncated group's priority is funded after its pager row", () => {
		const shares = allocateGroupRows([{ total: 41, priority: 16 }, { total: 25, priority: 0 }], 24);
		const agentsVisible = Math.min(41, shares[0]! - 1);

		expect(agentsVisible).toBeGreaterThanOrEqual(16);
	});
});

describe("two-pane split", () => {
	test("wide terminals split into a list column and a details column", () => {
		const split = twoPaneSplit(138);

		expect(split).not.toBeNull();
		// One column goes to the separator between panes.
		expect(split!.list + split!.details + 1).toBe(138);
		expect(split!.list).toBeGreaterThanOrEqual(30);
		expect(split!.details).toBeGreaterThan(split!.list);
	});

	test("narrow terminals keep one column so the page fallback takes over", () => {
		expect(twoPaneSplit(TWO_PANE_MIN_INNER_WIDTH - 1)).toBeNull();
		// 94 content columns is one below the derived gate: single column, and
		// the page fallback puts Details on its own screen.
		expect(twoPaneSplit(94)).toBeNull();
		expect(twoPaneSplit(TWO_PANE_MIN_INNER_WIDTH)).not.toBeNull();
	});

	test("the breakpoint is derived from the two pane minima", () => {
		// Was a round 110, which put two-pane out of reach on a 110-column
		// terminal (90% width leaves only 96 content columns). Now 42 + 1 + 52.
		expect(TWO_PANE_MIN_INNER_WIDTH).toBe(95);
	});
});

/**
 * Overlay row budget: every window in the task overlay is derived from the
 * rows the host will actually composite, never from a constant.
 *
 * Why this module exists: the overlay is declared with `maxHeight: "80%"`
 * and pi-tui hard-slices the render() tail past that height with no marker
 * (`overlayLines.slice(0, maxHeight)` in its compositor). Rows past the cut
 * are unreachable by any key — `detailsScroll` cannot bring them back,
 * because the slice always starts at the top. Hardcoded window sizes
 * (`maxRows = 10`, `MAX_VISIBLE_DETAILS = 24`) therefore lied twice: the
 * list overflowed the overlay, and Details overflowed it by more, so the
 * bottom of Details was unreachable on every terminal under ~50 rows.
 *
 * Callers learn: how many rows they may emit, and which slice of their
 * content to draw at the current selection/scroll position. What stays
 * inside: the pi-tui resolution arithmetic, the fairness split between
 * stacked groups, and the clamping that keeps a scroll from running past
 * its content. The module is pure and pi-tui-free so the arithmetic is
 * testable without a terminal.
 */

/** `maxHeight: "80%"` in index.ts. pi-tui resolves a percentage with
 * `Math.floor(referenceSize * fraction / 100)`, so 0.8 is the same value
 * expressed for the arithmetic here. */
export const OVERLAY_HEIGHT_FRACTION = 0.8;

/** The smallest frame this component can draw: top border, title, bottom
 * border. A budget below three rows cannot be honoured at all. */
export const MIN_FRAME_ROWS = 3;

/** `margin: 1` in index.ts, applied to every side. pi-tui clamps the
 * resolved height to `termHeight - marginTop - marginBottom`. */
export const OVERLAY_MARGIN = 1;

/** Below this many inner columns two panes stop being readable: the list
 * rows carry a 32-column prefix before their command (`❯ #767  ● Running
 *   23m 38s  `), so a narrower list column shows no command at all. */

/** Narrowest list column a two-pane layout may produce. */
const TWO_PANE_MIN_LIST = 30;

/** Columns the list needs before a command is readable at all: the row prefix
 * (`❯ #800  ✓ Completed   12s        `) is 32 wide, plus ten characters of
 * command. Narrower than this and the list says nothing about what runs. */
const LIST_MIN_WIDTH = 42;

/** Columns Details needs for its label column plus a readable value. The
 * widest label is `Completion  `, so below this the fields wrap into noise. */
const DETAILS_MIN_WIDTH = 52;

/** Two panes need both minima plus the separator between them. Derived, not
 * rounded: 42 + 1 + 52 = 95 contentWidth, i.e. terminal ~98 columns. */
const TWO_PANE_GATE = LIST_MIN_WIDTH + 1 + DETAILS_MIN_WIDTH;

/** Content width at which two panes become viable. Exported for tests and for
 * the page-fallback threshold; `twoPaneSplit` derives it from the minima. */
export const TWO_PANE_MIN_INNER_WIDTH = TWO_PANE_GATE;

/** Details never shrinks below this while the list is stacked above it:
 * the floor that keeps Status + Agent + a few log lines on screen. */
export const MIN_DETAILS_ROWS = 8;

/** The list keeps at least this many rows in stacked mode, so a scroll
 * window never collapses to a single line under a large Details block. */
export const MIN_LIST_ROWS = 3;

/** Rows the overlay compositor will keep. Mirrors pi-tui's resolution:
 * floor(rows * fraction), clamped to what the margins leave.
 *
 * Floored at `MIN_FRAME_ROWS` (top border + title + bottom border): below that
 * the box cannot exist at all, and a caller that trusts a 1-row budget would
 * emit a 3-row frame that pi-tui silently clips. Reporting the irreducible
 * floor keeps the fitting invariant true for every terminal size instead of
 * only the realistic ones. */
export function overlayRowBudget(termRows: number): number {
	// Guard the input, not just the product: `Math.max(1, NaN)` is NaN, so a
	// non-finite height would propagate through every window below.
	if (!Number.isFinite(termRows)) return 24;
	const usable = Math.floor(termRows * OVERLAY_HEIGHT_FRACTION);
	const availHeight = Math.max(1, termRows - 2 * OVERLAY_MARGIN);
	return Math.max(MIN_FRAME_ROWS, Math.min(usable, availHeight));
}

export type FrameChrome = {
	/** Draw the hint line under the title. */
	hint: boolean;
	/** Draw the blank spacer above and below the content. */
	spacers: boolean;
	/** Rows the frame itself costs, outside content and the tail banners. */
	rows: number;
};

/** How much of the frame survives on a short terminal.
 *
 * A terminal too short for the frame cannot honour the budget by shrinking
 * content — the frame rows are the floor. So the optional rows are dropped in
 * order (both spacers first, then the hint) and the caller renders only what
 * survives. Keeping this beside `overlayRowBudget` means the answer to "how
 * many content rows do I get?" lives in one module instead of being restated
 * by the view. */
export function frameChrome(budget: number): FrameChrome {
	const withHint = budget >= MIN_FRAME_ROWS + 1 + 2;
	const withSpacers = budget >= MIN_FRAME_ROWS + 2 + 2;
	return {
		hint: withHint,
		spacers: withSpacers,
		rows: MIN_FRAME_ROWS + (withHint ? 1 : 0) + (withSpacers ? 2 : 0),
	};
}

/** Content rows left after the frame and the tail banners (error line, confirm
 * prompt, busy note). Never negative: a tail that outgrows the budget yields
 * zero content rather than a frame taller than the host will composite. */
export function contentRows(budget: number, tailRows: number): { rows: number; chrome: FrameChrome } {
	const chrome = frameChrome(budget);
	return { rows: Math.max(0, budget - chrome.rows - Math.max(0, tailRows)), chrome };
}

/** Rows one list group costs outside its task rows: its title and the blank
 * line under it. The allocator subtracts these before sharing out task rows,
 * and the inspector spends the same amount when it decides whether group
 * titles fit at all — one constant so the two cannot drift apart. */
export const GROUP_CHROME_ROWS = 2;

/** Rows the "Background N active" summary block costs: its line and a blank. */
export const SUMMARY_ROWS = 2;

export type Window = { start: number; count: number; above: number; below: number };

/** Shared tail of both window policies: clamp a desired start into the last
 * page, then report what sits outside it. `wantedStart` is the caller's
 * intent — the cursor for the list, the scroll offset for Details. */
function windowAt(total: number, budget: number, wantedStart: number): Window {
	if (total <= 0 || budget <= 0) return { start: 0, count: 0, above: 0, below: Math.max(0, total) };
	const count = Math.min(total, budget);
	const start = Math.min(Math.max(0, wantedStart), Math.max(0, total - count));
	return { start, count, above: start, below: total - (start + count) };
}

/** Slice of a group the list may draw, following the cursor so the
 * selected row can never scroll out of view. Replaces the per-group
 * `maxRows = 10` constant that silently dropped running tasks once a group
 * exceeded ten rows. */
export function listWindow(total: number, budget: number, selectedIndex: number): Window {
	// Keep the cursor inside the window by scrolling it to the bottom edge
	// when the selection passes it.
	return windowAt(total, budget, selectedIndex - Math.min(budget, total) + 1);
}

/** Slice of the Details block (fields + log body) to draw, with the
 * scroll position clamped to the last page so `End` cannot render an
 * empty window. */
export function detailWindow(total: number, budget: number, scroll: number): Window {
	return windowAt(total, budget, scroll);
}

/** Divide one budget across stacked demands: each gets what it asked for
 * when the budget covers them, otherwise a fair share with leftovers handed
 * to whoever is still hungry. Keeps the agents group and the shell group from
 * starving one another when both are long.
 *
 * Water-filling: raise the per-group level one row at a time on the groups
 * that still want more, so a small group is satisfied and stops consuming
 * while the big ones keep sharing what is left. */
export function splitRows(demands: number[], budget: number): number[] {
	const out = new Array<number>(demands.length).fill(0);
	if (demands.length === 0 || budget <= 0) return out;
	let remaining = budget;
	for (;;) {
		const open = demands.map((d, i) => i).filter((i) => out[i]! < Math.max(0, demands[i]!));
		if (remaining <= 0 || open.length === 0) return out;
		for (const i of open) {
			if (remaining <= 0) return out;
			out[i]!++;
			remaining--;
		}
	}
}

/** How the content budget splits between the stacked list and Details.
 * Demand-driven: a short list (the normal case once history folds) hands
 * the rest to Details, while a long one is capped so Details keeps its
 * floor. `expanded: false` gives the list everything. */
export function listDetailsShare(contentRows: number, listDemand: number, expanded = true): { list: number; details: number } {
	if (contentRows <= 0) return { list: 0, details: 0 };
	if (!expanded) return { list: contentRows, details: 0 };
	const wantList = Math.max(0, listDemand);
	// Details is the reason the overlay is open, so the list never takes more
	// than half of a stacked overlay: at full concurrency the unclipped list
	// demand would otherwise leave Details a handful of rows and no log.
	const cap = Math.max(MIN_LIST_ROWS, Math.floor(contentRows / 2));
	const roomForList = Math.max(0, contentRows - MIN_DETAILS_ROWS);
	let list = Math.min(wantList, roomForList, cap);
	// A tiny overlay cannot honour both floors; the list wins the remainder
	// so the overlay never renders blank space above Details.
	if (list < MIN_LIST_ROWS && wantList > 0) list = Math.min(wantList, Math.max(0, contentRows - 1));
	const details = Math.max(0, contentRows - list);
	// Details keeps its floor whenever the budget allows both floors.
	if (list > 0 && details < MIN_DETAILS_ROWS && contentRows >= MIN_LIST_ROWS + MIN_DETAILS_ROWS) {
		return { list: contentRows - MIN_DETAILS_ROWS, details: MIN_DETAILS_ROWS };
	}
	return { list, details };
}

/** Side-by-side split, or null when the terminal is too narrow for both panes
 * to say anything — the caller then shows one column at a time (Details on its
 * own full-height page). One column goes to the separator.
 *
 * Adaptive, not a fixed ratio: the list is pinned at its own minimum and
 * Details absorbs every surplus column. The list stops gaining from width past
 * ~60 columns (id, status, time and a readable command all fit), while Details
 * keeps benefiting, so the surplus belongs there. At the 95-column gate this
 * is 42|52 = 45%; at 200 columns it is 42|157 = 21%. */
export function twoPaneSplit(innerWidth: number): { list: number; details: number } | null {
	if (innerWidth < TWO_PANE_GATE) return null;
	const list = Math.max(TWO_PANE_MIN_LIST, LIST_MIN_WIDTH);
	const details = innerWidth - 1 - list;
	// The gate guarantees this, but keep the invariant local: a pane below its
	// minimum is worse than stacking.
	if (details < DETAILS_MIN_WIDTH) return null;
	return { list, details };
}

/** Side-by-side pane window: no helper needed — `detailWindow` returns the
 * clamped slice and the caller renders one row per index so the panes stay
 * aligned. */
/** Split one budget across groups that each carry a priority demand.
 *
 * Equal splitting alone is wrong here: with 16 running agents and 25 finished
 * shell tasks in 20 rows, an even split shows 10 agents and hides 6 running
 * tasks behind completed history — the exact failure this change exists to
 * fix. So live work is funded first and only the leftover is split evenly.
 * `priority[i]` is what group `i` must show before anyone else gets a row;
 * `demands[i]` is what it would show if space were free.
 *
 * Priority is funded round-robin, not group by group: a scarce budget is
 * shared between groups' live work instead of letting the group that happens
 * to come first (agents) consume all of it and hide running shell tasks. */
export function splitRowsPrioritized(demands: number[], priorities: number[], budget: number): number[] {
	const out = new Array<number>(demands.length).fill(0);
	if (demands.length === 0 || budget <= 0) return out;
	let remaining = budget;
	// Pass 1: round-robin one row at a time onto the priority demands.
	const unmet = demands.map((d, i) => Math.min(Math.max(0, priorities[i] ?? 0), Math.max(0, d)));
	while (remaining > 0) {
		let granted = false;
		for (let i = 0; i < unmet.length && remaining > 0; i++) {
			if (out[i]! >= unmet[i]!) continue;
			out[i]!++;
			remaining--;
			granted = true;
		}
		if (!granted) break;
	}
	// Pass 2: split the leftover across whatever each group still wants.
	if (remaining > 0) {
		const extra = splitRows(demands.map((d, i) => Math.max(0, d - out[i]!)), remaining);
		for (let i = 0; i < out.length; i++) out[i]! += extra[i] ?? 0;
	}
	return out;
}

export type GroupDemand = {
	/** Tasks the group would list if space were free. */
	total: number;
	/** Rows the group must show before history elsewhere is funded (live +
	 * failed tasks). */
	priority: number;
};

/** Allocate list rows across groups.
 *
 * Each group costs one title row and one trailing blank outside its share, and
 * a truncated group spends one of its share rows on a pager. Two consequences
 * drive the arithmetic:
 *
 * - A share only shows `share` tasks when the group fits; once it is
 *   truncated it shows `share - 1`. So a group that must show `priority` live
 *   tasks needs `priority + 1` rows of share, not `priority`.
 * - A share of 1 on a long group renders a bare title and nothing else, so
 *   that group's claim is released and its rows go to the others.
 *
 * `selectedGroup` (optional) is never released: the cursor has to stay visible,
 * or the user cannot see what `k`/`r`/`Enter` act on. When the budget cannot
 * show the selection's group beside the others, that group wins the whole
 * remainder.
 *
 * Returns share rows per group, in group order; a dropped group gets 0 and the
 * caller must skip its title too. */
export function allocateGroupRows(groups: GroupDemand[], rows: number, selectedGroup?: number): number[] {
	if (groups.length === 0 || rows <= 0) return groups.map(() => 0);
	let active = groups.map((_, i) => i);
	for (let guard = 0; guard <= groups.length + 1; guard++) {
		// Title + trailing blank per active group come off the top.
		const room = Math.max(0, rows - active.length * GROUP_CHROME_ROWS);
		// Whether a group spends a share row on a pager depends on whether it ends
		// up truncated — which depends on the shares — which depend on the pager
		// reservations. Converge instead of guessing: start with every group that
		// knows it cannot fit, then keep re-reserving for any group the actual
		// shares left truncated. Without this, `priority >= total` reserved no
		// pager and a group squeezed below its total lost one priority task.
		const needsPager = new Set<number>(active.filter((i) => groups[i]!.priority < groups[i]!.total));
		let shares: number[] = [];
		for (let round = 0; round <= active.length; round++) {
			const priorities = active.map((i) => Math.max(0, groups[i]!.priority) + (needsPager.has(i) ? 1 : 0));
			shares = splitRowsPrioritized(
				active.map((i) => groups[i]!.total),
				priorities,
				room,
			);
			const newlyTruncated = active.filter((i, k) => !needsPager.has(i) && groups[i]!.total > (shares[k] ?? 0));
			if (newlyTruncated.length === 0) break;
			for (const i of newlyTruncated) needsPager.add(i);
		}
		// The selected group is never released: a hidden cursor makes the
		// next keypress unpredictable.
		if (selectedGroup !== undefined &&
			selectedGroup >= 0 && selectedGroup < groups.length &&
			(shares[selectedGroup] ?? 0) === 0) {
			// `selectedGroup` is an independent guarantee. Priorities normally
			// fund the cursor first, but they are derived state and can be
			// exhausted by live work. Move one already-funded row to the
			// selected group rather than allowing another group to take the
			// final row and leave the cursor invisible.
			const donor = active.find((i) =>
				i !== selectedGroup && (shares[i] ?? 0) > 0,
			);
			if (donor !== undefined) {
				shares[donor] = (shares[donor] ?? 0) - 1;
				shares[selectedGroup] = 1;
			}
		}
		const viable = active.filter((i, k) => {
			// The selection's group is never released: a hidden cursor makes the
			// next keypress unpredictable.
			if (i === selectedGroup) return true;
			const share = shares[k] ?? 0;
			// Rows of real content this share buys.
			const contentRows = groups[i]!.total > share ? share - 1 : share;
			return contentRows >= 1;
		});
		if (viable.length === 0) {
			// Nothing can show a task beside its title. Prefer the selection's
			// group, else the largest, so the list is never mysteriously empty.
			if (room < 2) {
				// No room for a title plus a task: give a selected group a bare
				// task row's worth, which the caller renders without a title.
				const out = new Array<number>(groups.length).fill(0);
				if (selectedGroup !== undefined && room > 0) out[selectedGroup] = room;
				return out;
			}
			const pick = selectedGroup !== undefined && active.includes(selectedGroup)
				? selectedGroup
				: active.reduce((best, i) => (groups[i]!.total > groups[best]!.total ? i : best), active[0]!);
			const out = new Array<number>(groups.length).fill(0);
			out[pick] = room;
			return out;
		}
		if (viable.length === active.length) {
			const out = new Array<number>(groups.length).fill(0);
			viable.forEach((i, k) => {
				out[i] = shares[k] ?? 0;
			});
			return out;
		}
		active = viable;
	}
	return groups.map(() => 0);
}

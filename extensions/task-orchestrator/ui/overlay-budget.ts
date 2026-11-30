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

/** The rows a complete frame spends: top border, title, bottom border. A
 * budget below three rows cannot carry all three, so the frame gives up its
 * bottom border first and then its title — see `frameLayout`. */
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

/** Rows the overlay compositor will keep. Mirrors pi-tui's resolution
 * exactly: `floor(rows * fraction)`, clamped to what the margins leave, and
 * never below one row.
 *
 * The floor is one row, not a whole frame. pi-tui slices the rendered tail
 * at this height, so a budget above the host's own limit is a budget the
 * host throws away: the frame would be clipped and the rows under the cut
 * would be unreachable by any key. `frameLayout` is what adapts the frame
 * to the budget it is given. */
export function overlayRowBudget(termRows: number): number {
	// Guard the input, not just the product: `Math.max(1, NaN)` is NaN, so a
	// non-finite height would propagate through every window below.
	if (!Number.isFinite(termRows)) return 24;
	const usable = Math.floor(termRows * OVERLAY_HEIGHT_FRACTION);
	const availHeight = Math.max(1, termRows - 2 * OVERLAY_MARGIN);
	return Math.max(1, Math.min(usable, availHeight));
}

export type FrameLayout = {
	/** Draw the top border. */
	top: boolean;
	/** Draw the title. */
	title: boolean;
	/** Draw the bottom border. */
	bottom: boolean;
	/** Rows the frame spends. */
	rows: number;
};

/** How the frame spends a budget.
 *
 * The frame is three rows: top border, title, bottom border. A budget that
 * cannot hold all three gives up the bottom border first and the title next:
 * a box without its bottom rule still says what it is, while a box without
 * its title says nothing.
 *
 * `tailRows` is counted first. The tail holds the user's outstanding action
 * — a pending confirmation, a busy line — and it outranks the frame: the
 * frame gives up its own rows before the tail loses one. */
export function frameLayout(budget: number, tailRows: number): FrameLayout {
	const room = Math.max(0, budget - Math.max(0, tailRows));
	const rows = Math.min(room, MIN_FRAME_ROWS);
	return { top: rows >= 1, title: rows >= 2, bottom: rows >= 3, rows };
}

/** What the overlay needs from its budget before the rows can be divided. */
export type OverlayDemand = {
	/** Rows the tail holds that outrank the frame: a pending confirmation or a
	 * busy line. The frame gives up its own rows before the tail loses one. */
	tailRows: number;
	/** The tail may spend a blank row to separate the content from it. */
	separator: boolean;
	/** How many lines the error banner has, if any. */
	errorLines: number;
	/** The content is a list and wants a blank row above and below it. A
	 * details-only page has no list: those blanks would push the page's own
	 * content out of the budget for nothing. */
	spacers: boolean;
};

/** How a budget is spent. */
export type OverlayPlan = {
	/** Which of the frame's own rows survive. */
	frame: FrameLayout;
	/** Draw the hint line under the title. */
	hint: boolean;
	/** Draw the blank spacer above and below the content: 2, or 0. */
	spacers: number;
	/** Rows the content may use. */
	content: number;
	/** Rows the tail's blank separator takes, if any. */
	separator: number;
	/** How much of the error banner fits, and whether the cut is marked. */
	error: { kept: number; marked: boolean };
};

/** Divide a budget between the frame, the tail and the content.
 *
 * The order is the contract, and it is the opposite of the one the overlay
 * used to use: the TAIL is sized first, then the frame, then the optional
 * chrome, and the content takes what is left. A pending confirmation is the
 * user's outstanding action and an error banner says what failed, so both
 * outrank the frame's decoration; the content outranks the decoration too.
 *
 * Every row is accounted for: `frame.rows + chrome + content + separator +
 * error + tailRows` is exactly the budget, so the composed frame is never
 * taller than the host will composite. */
export function overlayPlan(budget: number, demand: OverlayDemand): OverlayPlan {
	const frame = frameLayout(budget, demand.tailRows);
	const freeRows = Math.max(0, budget - frame.rows - demand.tailRows);
	// The error banner may spend at most a third of the free rows, and always
	// leaves a row for the content or the chrome. With no room at all the
	// banner is dropped rather than spend the frame.
	const errorCap = freeRows < 1 ? 0 : Math.max(0, Math.min(Math.floor(freeRows / 3), freeRows - 1));
	// A marker and a cause cannot share one row, so the cause wins: with a
	// single banner row the first line is shown and the count of the rest is
	// dropped, because a count where the cause should be tells the user
	// nothing about what failed.
	const marked = errorCap >= 2 && demand.errorLines > errorCap;
	const kept = demand.errorLines === 0
		? 0
		: marked ? errorCap - 1 : Math.min(demand.errorLines, errorCap);
	const errorRows = kept + (marked ? 1 : 0);
	// The optional chrome: the hint and the two spacers. The thresholds keep
	// them only on a budget that has room for them, and the tail and the
	// error banner take precedence over both: the spacers go first (they are
	// pure decoration), then the hint. The content keeps a row whenever the
	// budget can give it one — the tasks are what the overlay is for.
	let hint = frame.rows >= MIN_FRAME_ROWS && budget >= MIN_FRAME_ROWS + 3;
	let spacers = demand.spacers && frame.rows >= MIN_FRAME_ROWS && budget >= MIN_FRAME_ROWS + 4 ? 2 : 0;
	const chromeRows = (): number => (hint ? 1 : 0) + spacers;
	const contentRoom = (): number => freeRows - errorRows - chromeRows();
	while (spacers > 0 && contentRoom() < 1) spacers = 0;
	while (hint && contentRoom() < 1) hint = false;
	const contentBudget = Math.max(0, contentRoom());
	// The tail's blank separator only earns a row when the content can spare
	// one.
	const separator = demand.separator && contentBudget >= 2 ? 1 : 0;
	return {
		frame,
		hint,
		spacers,
		content: contentBudget - separator,
		separator,
		error: { kept, marked },
	};
}

/** Rows one list group costs outside its task rows: its title and the blank
 * line under it. The allocator subtracts these before sharing out task rows,
 * and the inspector spends the same amount when it decides whether group
 * titles fit at all — one constant so the two cannot drift apart. */
export const GROUP_CHROME_ROWS = 2;

/** Rows the "Background N active" summary block costs: its line and a blank. */
export const SUMMARY_ROWS = 2;

/** Rows the Messages section costs in the list: its row plus the blank line
 * that separates it from the group above. Empty states omit the separator. */
export const MESSAGES_SECTION_ROWS = 2;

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

export type PriorityRows = {
	/** Indexes of the tasks to draw, in the group's own order. */
	indexes: number[];
	/** How many of the group's tasks are not drawn. */
	hidden: number;
};

/** The rows of a group the list may draw.
 *
 * A group is funded for its live and failed tasks, so those are drawn first:
 * the rows the allocator reserved have to show the work they were reserved
 * for. The selected task always gets a row — a list that hides the selected
 * row is worse than one that shows a stale task — so it takes the last slot
 * when the live tasks filled the budget. Whatever is left goes to the tasks
 * around the cursor, in the order the list reads.
 *
 * The result is a set of indexes rather than a contiguous slice, because live
 * tasks are scattered through a group and a window can only show one of them.
 * The caller reports the hidden count: a silent omission is the failure this
 * exists to prevent. */
export function priorityRows(
	total: number,
	budget: number,
	selectedIndex: number,
	priorityIndexes: readonly number[],
): PriorityRows {
	if (total <= 0 || budget <= 0) return { indexes: [], hidden: Math.max(0, total) };
	const chosen = new Set<number>();
	for (const i of priorityIndexes) {
		if (chosen.size >= budget) break;
		if (i >= 0 && i < total) chosen.add(i);
	}
	if (selectedIndex >= 0 && selectedIndex < total && !chosen.has(selectedIndex)) {
		if (chosen.size >= budget) {
			// The cursor displaces the last live task rather than going
			// missing: the user has to see where they are.
			const last = [...chosen].pop();
			if (last !== undefined) chosen.delete(last);
		}
		chosen.add(selectedIndex);
	}
	// Whatever is left goes to the tasks around the cursor — or to the top of
	// the group when the cursor is in another one, so a group the cursor is
	// not in still shows its history instead of nothing.
	const near = listWindow(total, budget - chosen.size + 1, selectedIndex);
	for (let i = near.start; i < near.start + near.count && chosen.size < budget; i++) chosen.add(i);
	// A funded row is never wasted. The window around the cursor overlaps the
	// rows already taken whenever the cursor sits near the top of the group,
	// and the group would then draw fewer tasks than it paid for — hiding
	// one of them with no pager to say so. The group's own order fills the
	// rest.
	for (let i = 0; i < total && chosen.size < budget; i++) chosen.add(i);
	const indexes = [...chosen].sort((a, b) => a - b);
	return { indexes, hidden: total - indexes.length };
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
 *   that group's claim is released and its rows go to the others. If every
 *   group would be released, the largest one takes the whole remainder
 *   instead: showing one truncated group beats showing none.
 *
 * `selectedGroup` (optional) is funded FIRST: a cursor the user cannot see
 * makes the next keypress unpredictable, so its row outranks the live rows of
 * the other groups. When the budget cannot show the selection's group beside
 * the others, that group wins the whole remainder.
 *
 * Returns share rows per group, in group order; a dropped group gets 0 and the
 * caller must skip its title too. */
export function allocateGroupRows(groups: GroupDemand[], rows: number, selectedGroup?: number): number[] {
	if (groups.length === 0 || rows <= 0) return groups.map(() => 0);
	// The selection's group is funded first: a cursor the user cannot see
	// makes the next keypress unpredictable, so its row outranks the live
	// rows of the other groups. The order of `active` is the funding order;
	// the shares are still reported per group.
	let active = groups.map((_, i) => i);
	if (selectedGroup !== undefined && selectedGroup >= 0 && selectedGroup < groups.length) {
		active = [selectedGroup, ...active.filter((i) => i !== selectedGroup)];
	} else {
		// Without a selection the biggest group is funded first: it is the one
		// that would otherwise be released entirely, and the one whose history
		// the user is most likely to be paging through. Ties keep their order.
		active = active
			.map((i, order) => ({ i, order }))
			.sort((a, b) =>
				groups[b.i]!.total - groups[a.i]!.total || a.order - b.order)
			.map((entry) => entry.i);
	}
	for (let guard = 0; guard <= groups.length + 1; guard++) {
		// Title per active group, plus the blank that separates it from the
		// next one. The last group's blank is popped by the caller, so it is
		// not charged: reserving a row nobody draws is a row the list cannot
		// spend on a task.
		const room = Math.max(0, rows - (active.length * GROUP_CHROME_ROWS - 1));
		// Whether a group spends a share row on a pager depends on whether it ends
		// up truncated — which depends on the shares — which depend on the pager
		// reservations. Converge instead of guessing: start with every group that
		// knows it cannot fit, then keep re-reserving for any group the actual
		// shares left truncated. Without this, `priority >= total` reserved no
		// pager and a group squeezed below its total lost one priority task.
		const needsPager = new Set<number>(active.filter((i) => groups[i]!.priority < groups[i]!.total));
		let shares: number[] = [];
		for (let round = 0; round <= active.length; round++) {
			const priorities = active.map((i) => {
				// The group holding the cursor is funded for at least one task:
				// a share of a single row would buy that group's pager and
				// nothing else, so the cursor's own task would be the one
				// thing the group does not show.
				const floor = i === selectedGroup ? 1 : 0;
				const funded = Math.max(Math.max(0, groups[i]!.priority), floor);
				return funded + (needsPager.has(i) ? 1 : 0);
			});
			shares = splitRowsPrioritized(
				active.map((i) => groups[i]!.total),
				priorities,
				room,
			);
			const newlyTruncated = active.filter((i, k) => !needsPager.has(i) && groups[i]!.total > (shares[k] ?? 0));
			if (newlyTruncated.length === 0) break;
			for (const i of newlyTruncated) needsPager.add(i);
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
				// No room for a title plus a task: give the selected group the
				// rows it has, and the caller draws the task without a title.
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

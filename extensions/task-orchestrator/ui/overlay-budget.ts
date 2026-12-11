/**
 * Overlay row budget: every window in the task overlay is derived from the
 * rows the host will actually composite, never from a constant.
 *
 * External facts: pi-tui resolves `maxHeight: "80%"` as `floor(rows * 0.8)`,
 * clamps the result to `rows - 2 * margin` at `margin: 1`, and hard-slices
 * the render() tail at that height.
 *
 * Contract: callers learn how many rows they may emit and which slice of
 * their content to draw at the current selection/scroll position.
 */

/** `maxHeight: "80%"` in index.ts. pi-tui resolves a percentage with
 * `Math.floor(referenceSize * fraction / 100)`, so 0.8 is the same value
 * expressed for the arithmetic here. */
export const OVERLAY_HEIGHT_FRACTION = 0.8;

export const MIN_FRAME_ROWS = 3;

/** `margin: 1` in index.ts, applied to every side. pi-tui clamps the
 * resolved height to `termHeight - marginTop - marginBottom`. */
export const OVERLAY_MARGIN = 1;

/** Columns the list needs before a command is readable: the row prefix is 32 wide, plus ten characters of command. */
const LIST_MIN_WIDTH = 42;

/** Columns Details needs for its label column plus a readable value: the widest label is `Completion  `. */
const DETAILS_MIN_WIDTH = 52;

const TWO_PANE_GATE = LIST_MIN_WIDTH + 1 + DETAILS_MIN_WIDTH;

export const TWO_PANE_MIN_INNER_WIDTH = TWO_PANE_GATE;

/** Details never shrinks below this while the list is stacked above it: Status + Agent + a few log lines. */
export const MIN_DETAILS_ROWS = 8;

/** The list keeps at least this many rows in stacked mode, so a scroll window never collapses to a single line. */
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
	top: boolean;
	title: boolean;
	bottom: boolean;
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

export type OverlayDemand = {
	/** Rows the tail holds that outrank the frame: a pending confirmation or a
	 * busy line. The frame gives up its own rows before the tail loses one. */
	tailRows: number;
	/** How many lines the error banner has, if any. */
	errorLines: number;
	/** The content is a list and wants a blank row above and below it. A
	 * details-only page has no list: those blanks would push the page's own
	 * content out of the budget for nothing. */
	spacers: boolean;
	separator: boolean;
};

export type OverlayPlan = {
	frame: FrameLayout;
	hint: boolean;
	/** Draw the blank spacer above and below the content: 2, or 0. */
	spacers: number;
	content: number;
	separator: number;
	/** How much of the error banner fits, and whether the cut is marked. */
	error: { kept: number; marked: boolean };
};

/** Divide a budget between the frame, the tail and the content.
 *
 * The order is the contract: the TAIL is sized first, then the frame, then
 * the optional chrome, and the content takes what is left. A pending
 * confirmation is the user's outstanding action and an error banner says what
 * failed, so both outrank the frame's decoration; the content outranks the
 * decoration too.
 *
 * Every row is accounted for: `frame.rows + chrome + content + separator +
 * error + tailRows` is exactly the budget. */
export function overlayPlan(budget: number, demand: OverlayDemand): OverlayPlan {
	const frame = frameLayout(budget, demand.tailRows);
	const freeRows = Math.max(0, budget - frame.rows - demand.tailRows);
	const { kept, marked } = errorBudget(freeRows, demand.errorLines);
	const errorRows = kept + (marked ? 1 : 0);
	const { hint, spacers } = chromePlan(frame, budget, freeRows, errorRows, demand);
	const contentBudget = Math.max(0, freeRows - errorRows - (hint ? 1 : 0) - spacers);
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

/** The error banner may spend at most a third of the free rows, and always
 * leaves a row for the content or the chrome. */
function errorBudget(freeRows: number, errorLines: number): { kept: number; marked: boolean } {
	const errorCap = freeRows < 1 ? 0 : Math.max(0, Math.min(Math.floor(freeRows / 3), freeRows - 1));
	// A marker and a cause cannot share one row, so the cause wins.
	const marked = errorCap >= 2 && errorLines > errorCap;
	const kept = errorLines === 0
		? 0
		: marked ? errorCap - 1 : Math.min(errorLines, errorCap);
	return { kept, marked };
}

/** The optional chrome: the hint and the two spacers. Spacers are decoration,
 * so they go first, then the hint. */
function chromePlan(
	frame: FrameLayout,
	budget: number,
	freeRows: number,
	errorRows: number,
	demand: OverlayDemand,
): { hint: boolean; spacers: number } {
	let hint = frame.rows >= MIN_FRAME_ROWS && budget >= MIN_FRAME_ROWS + 3;
	let spacers = demand.spacers && frame.rows >= MIN_FRAME_ROWS && budget >= MIN_FRAME_ROWS + 4 ? 2 : 0;
	const chromeRows = (): number => (hint ? 1 : 0) + spacers;
	const contentRoom = (): number => freeRows - errorRows - chromeRows();
	while (spacers > 0 && contentRoom() < 1) spacers = 0;
	while (hint && contentRoom() < 1) hint = false;
	return { hint, spacers };
}

/** Rows one list group costs outside its task rows: its title and the blank
 * line under it. The allocator subtracts these before sharing out task rows,
 * and the inspector spends the same amount when it decides whether group
 * titles fit at all — one constant so the two cannot drift apart. */
export const GROUP_CHROME_ROWS = 2;

export type Window = { start: number; count: number; above: number; below: number };

function windowAt(total: number, budget: number, wantedStart: number): Window {
	if (total <= 0 || budget <= 0) return { start: 0, count: 0, above: 0, below: Math.max(0, total) };
	const count = Math.min(total, budget);
	const start = Math.min(Math.max(0, wantedStart), Math.max(0, total - count));
	return { start, count, above: start, below: total - (start + count) };
}

/** Slice of a group the list may draw, following the cursor so the
 * selected row can never scroll out of view. */
export function listWindow(total: number, budget: number, selectedIndex: number): Window {
	return windowAt(total, budget, selectedIndex - Math.min(budget, total) + 1);
}

export type PriorityRows = {
	indexes: number[];
	hidden: number;
};

/** The cursor displaces the last live task rather than going missing: the
 * user has to see where they are. */
function ensureCursor(total: number, budget: number, selected: number, funded: Set<number>): void {
	if (selected < 0 || selected >= total || funded.has(selected)) return;
	if (funded.size >= budget) {
		const last = [...funded].pop();
		if (last !== undefined) funded.delete(last);
	}
	funded.add(selected);
}

/** Whatever is left goes to the tasks around the cursor — or to the top of
 * the group when the cursor is in another one, so a group the cursor is not
 * in still shows its history instead of nothing. */
function fillNearCursor(total: number, budget: number, selected: number, funded: Set<number>): void {
	const near = listWindow(total, budget - funded.size + 1, selected);
	for (let i = near.start; i < near.start + near.count && funded.size < budget; i++) funded.add(i);
}

/** A funded row is never wasted: the window around the cursor overlaps the
 * rows already taken whenever the cursor sits near the top of the group, so
 * the group's own order fills the rest. */
function fillFunded(total: number, budget: number, funded: Set<number>): void {
	for (let i = 0; i < total && funded.size < budget; i++) funded.add(i);
}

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
	ensureCursor(total, budget, selectedIndex, chosen);
	fillNearCursor(total, budget, selectedIndex, chosen);
	fillFunded(total, budget, chosen);
	const indexes = [...chosen].sort((a, b) => a - b);
	return { indexes, hidden: total - indexes.length };
}

/** Slice of the Details block (fields + log body) to draw, with the
 * scroll position clamped to the last page so `End` cannot render an
 * empty window. */
export function detailWindow(total: number, budget: number, scroll: number): Window {
	return windowAt(total, budget, scroll);
}

/** Body rows the Details pane may show in `rows` rows of window.
 *
 * Capacity depends on whether the pager is needed, so that is decided first:
 * without a pager the body may use every row under the header, with one it
 * must give a row back. Computing the window against the wrong capacity
 * leaves the final body line reachable only at a scroll position the clamp
 * forbids, i.e. never.
 *
 * Two rows is header + ONE body line, and that is the floor: spending the
 * second row on a pager instead rendered a heading, a pager reading "1-0 of
 * N", and no content at all. */
export function capacityFor(rows: number, wantsPager: boolean): { needsPager: boolean; capacity: number } {
	const needsPager = wantsPager && rows - 2 >= 1;
	return { needsPager, capacity: needsPager ? Math.max(1, rows - 2) : rows - 1 };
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

/** Fund the priority demands round-robin, one row at a time. */
function fundPriorities(demands: number[], priorities: number[], budget: number): { out: number[]; remaining: number } {
	const out = new Array<number>(demands.length).fill(0);
	const unmet = demands.map((d, i) => Math.min(Math.max(0, priorities[i] ?? 0), Math.max(0, d)));
	let remaining = budget;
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
	return { out, remaining };
}

/** Split the leftover across whatever each group still wants. */
function shareLeftover(demands: number[], out: number[], remaining: number): void {
	if (remaining <= 0) return;
	const extra = splitRows(demands.map((d, i) => Math.max(0, d - out[i]!)), remaining);
	for (let i = 0; i < out.length; i++) out[i]! += extra[i] ?? 0;
}

/** Split one budget across groups that each carry a priority demand.
 *
 * Equal splitting alone is wrong here: with 16 running agents and 25 finished
 * shell tasks in 20 rows, an even split shows 10 agents and hides 6 running
 * tasks behind completed history. So live work is funded first and only the
 * leftover is split evenly.
 * `priority[i]` is what group `i` must show before anyone else gets a row;
 * `demands[i]` is what it would show if space were free.
 *
 * Priority is funded round-robin, not group by group: a scarce budget is
 * shared between groups' live work instead of letting the group that happens
 * to come first (agents) consume all of it and hide running shell tasks. */
export function splitRowsPrioritized(demands: number[], priorities: number[], budget: number): number[] {
	if (demands.length === 0 || budget <= 0) return new Array<number>(demands.length).fill(0);
	const { out, remaining } = fundPriorities(demands, priorities, budget);
	shareLeftover(demands, out, remaining);
	return out;
}

export type GroupDemand = {
	total: number;
	/** Rows the group must show before history elsewhere is funded (live +
	 * failed tasks). */
	priority: number;
};

/** The funding order: the selection's group first, because a cursor the user
 * cannot see makes the next keypress unpredictable. Without a selection the
 * biggest group is funded first — it is the one that would otherwise be
 * released entirely, and the one whose history the user is most likely to be
 * paging through. Ties keep their order. */
function orderActive(groups: GroupDemand[], selectedGroup?: number): number[] {
	const active = groups.map((_, i) => i);
	if (selectedGroup !== undefined && selectedGroup >= 0 && selectedGroup < groups.length) {
		return [selectedGroup, ...active.filter((i) => i !== selectedGroup)];
	}
	return active
		.map((i, order) => ({ i, order }))
		.sort((a, b) => groups[b.i]!.total - groups[a.i]!.total || a.order - b.order)
		.map((entry) => entry.i);
}

/** The rows each active group must show before the leftover is split. */
function fundedPriorities(active: number[], groups: GroupDemand[], needsPager: Set<number>, selectedGroup?: number): number[] {
	return active.map((i) => {
		// The group holding the cursor is funded for at least one task:
		// a share of a single row would buy that group's pager and
		// nothing else, so the cursor's own task would be the one
		// thing the group does not show.
		const floor = i === selectedGroup ? 1 : 0;
		const funded = Math.max(Math.max(0, groups[i]!.priority), floor);
		return funded + (needsPager.has(i) ? 1 : 0);
	});
}

/** Whether a group spends a share row on a pager depends on whether it ends
 * up truncated — which depends on the shares — which depend on the pager
 * reservations. Converge instead of guessing: start with every group that
 * knows it cannot fit, then keep re-reserving for any group the actual
 * shares left truncated. Without this, `priority >= total` reserved no
 * pager and a group squeezed below its total lost one priority task. */
function pagerNeeds(
	active: number[],
	groups: GroupDemand[],
	room: number,
	selectedGroup?: number,
): { needsPager: Set<number>; shares: number[] } {
	const needsPager = new Set<number>(active.filter((i) => groups[i]!.priority < groups[i]!.total));
	let shares: number[] = [];
	for (let round = 0; round <= active.length; round++) {
		const priorities = fundedPriorities(active, groups, needsPager, selectedGroup);
		shares = splitRowsPrioritized(
			active.map((i) => groups[i]!.total),
			priorities,
			room,
		);
		const newlyTruncated = active.filter((i, k) => !needsPager.has(i) && groups[i]!.total > (shares[k] ?? 0));
		if (newlyTruncated.length === 0) break;
		for (const i of newlyTruncated) needsPager.add(i);
	}
	return { needsPager, shares };
}

/** The active groups that can show a task beside their title. */
function viableActive(active: number[], groups: GroupDemand[], shares: number[], selectedGroup?: number): number[] {
	return active.filter((i, k) => {
		if (i === selectedGroup) return true;
		const share = shares[k] ?? 0;
		const contentRows = groups[i]!.total > share ? share - 1 : share;
		return contentRows >= 1;
	});
}

/** What one group gets when no group can show a task beside its title. */
function fallbackPick(groups: GroupDemand[], active: number[], room: number, selectedGroup?: number): number[] {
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
 * Returns share rows per group, in group order; a dropped group gets 0 and the
 * caller must skip its title too. */
export function allocateGroupRows(groups: GroupDemand[], rows: number, selectedGroup?: number): number[] {
	if (groups.length === 0 || rows <= 0) return groups.map(() => 0);
	let active = orderActive(groups, selectedGroup);
	for (let guard = 0; guard <= groups.length + 1; guard++) {
		// Title per active group, plus the blank that separates it from the
		// next one. The last group's blank is popped by the caller, so it is
		// not charged: reserving a row nobody draws is a row the list cannot
		// spend on a task.
		const room = Math.max(0, rows - (active.length * GROUP_CHROME_ROWS - 1));
		const { shares } = pagerNeeds(active, groups, room, selectedGroup);
		const viable = viableActive(active, groups, shares, selectedGroup);
		if (viable.length === 0) return fallbackPick(groups, active, room, selectedGroup);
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

export function listDetailsShare(contentRows: number, listDemand: number, expanded = true): { list: number; details: number } {
	if (contentRows <= 0) return { list: 0, details: 0 };
	if (!expanded) return { list: contentRows, details: 0 };
	const wantList = Math.max(0, listDemand);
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
 * own full-height page). One column goes to the separator. The list is pinned
 * at its own minimum and Details absorbs every surplus column. */
export function twoPaneSplit(innerWidth: number): { list: number; details: number } | null {
	if (innerWidth < TWO_PANE_GATE) return null;
	const list = LIST_MIN_WIDTH;
	const details = innerWidth - 1 - list;
	if (details < DETAILS_MIN_WIDTH) return null;
	return { list, details };
}

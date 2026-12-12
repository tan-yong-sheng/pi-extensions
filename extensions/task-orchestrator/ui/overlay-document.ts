/**
 * The overlay list as ONE flat document.
 *
 * Why this module exists: the list used to be a set of sections that each
 * got a slice of the viewport ("the tasks may have 10 rows, the peers 5, the
 * messages 2"). That made the list's shape depend on the terminal's height:
 * a row that existed on a tall terminal vanished on a short one, and the
 * reader had to page through sections to find out what was there.
 *
 * The document has one rule instead: every row the data has is in it, and the
 * viewport scrolls over them. There is no per-section cap and no pager, so
 * "N of M shown" cannot lie about what exists.
 *
 * One cursor moves over that document. It is an INDEX into the row list, and
 * the row under it says what kind of thing it is (a section header, a task, a
 * peer, a message). The inspector maps that row onto the selection it already
 * keeps - the task index, the peer index, the message selection - so the
 * three focus concepts collapse into one place.
 *
 * Pure on purpose: no imports, no state, no side effects. The row order, the
 * cursor arithmetic and the scroll window are the parts that break when a
 * section is added, and they are cheapest to test without a terminal.
 */

/** What a document row is. Section headers carry the section's title; the
 * other three kinds carry the id of the thing they show. */
export type DocRowKind = "section" | "task" | "peer" | "message";

export interface DocRow {
	kind: DocRowKind;
	/** Stable id, unique within the document. */
	id: string;
	/** Section header text, only on kind === "section". */
	title?: string;
	/** Rendered text of the row, already formatted to fit the width. */
	text: string;
	/** Task id (kind === "task"). */
	taskId?: number;
	/** Peer instance id (kind === "peer"). Stable across display-ref
	 * changes, so the cursor keeps pointing at the same peer. */
	peerInstanceId?: string;
	/** Message row id (kind === "message"). */
	messageId?: string;
}

export interface DocRowInput {
	kind: DocRowKind;
	id: string;
	title?: string;
	text: string;
	taskId?: number;
	peerInstanceId?: string;
	messageId?: string;
}

/** One section of the document: a header and the rows under it. A section
 * with no rows is dropped: an empty header is a label for nothing. */
export interface DocSection {
	title: string;
	rows: DocRowInput[];
	/** Section id, used for the header row's id. Defaults to the title. */
	id?: string;
}

/**
 * Flatten sections into one ordered row list: each section's header row,
 * then its rows. Sections without rows are dropped, and a section without a
 * title contributes only its rows.
 */
export function buildDocument(sections: readonly DocSection[]): DocRow[] {
	const out: DocRow[] = [];
	for (const section of sections) {
		if (section.rows.length === 0) continue;
		const id = section.id ?? section.title;
		if (section.title) {
			out.push({ kind: "section", id: `section:${id}`, title: section.title, text: section.title });
		}
		for (const row of section.rows) out.push({ ...row });
	}
	return out;
}

/**
 * Move the cursor by `delta` DATA rows, clamped to the document. Section
 * headers are skipped: a header labels the rows under it, it is not
 * something to select, so one keypress moves to the next real row.
 * An empty document has no cursor: 0 is returned so callers can index
 * safely, but `rows[0]` is undefined and every caller checks that first.
 *
 * `options.wrap` makes the move cyclic instead of clamped: pressing Down on
 * the last row lands on the first row, and Up on the first row lands on the
 * last. The overlay's single-row Up/Down use it so the top of the document
 * is always reachable from the bottom; page-sized moves (PageUp/PageDown)
 * stay clamped, because wrapping a page lands on an unrelated place.
 */
export function moveCursor(
	rows: readonly DocRow[],
	cursor: number,
	delta: number,
	options?: { wrap?: boolean },
): number {
	if (rows.length === 0) return 0;
	const at = Math.min(Math.max(0, Number.isFinite(cursor) ? cursor : 0), rows.length - 1);
	if (delta === 0) return at;
	const wrap = options?.wrap === true;
	const dir = delta > 0 ? 1 : -1;
	const steps = Math.abs(delta);

	// The data rows, in document order. Working on their indexes keeps the
	// header-skipping rule in one place and makes wrapping a plain modulo.
	const data: number[] = [];
	for (let i = 0; i < rows.length; i++) {
		if (rows[i]!.kind !== "section") data.push(i);
	}
	if (data.length === 0) return at;

	const atInData = data.indexOf(at);
	let position: number;
	let remaining = steps;
	if (atInData >= 0) {
		position = atInData;
	} else {
		// The cursor sits on a section header: the first step lands on the
		// nearest data row in the direction of travel.
		let landing = -1;
		if (dir > 0) {
			for (const index of data) {
				if (index > at) {
					landing = data.indexOf(index);
					break;
				}
			}
		} else {
			for (let k = data.length - 1; k >= 0; k--) {
				if (data[k]! < at) {
					landing = k;
					break;
				}
			}
		}
		if (landing < 0) {
			if (!wrap) return at;
			// Nothing in this direction: wrap to the far end of the list.
			landing = dir > 0 ? 0 : data.length - 1;
		}
		position = landing;
		remaining = steps - 1;
	}

	let target = position + dir * remaining;
	if (wrap) {
		const n = data.length;
		target = ((target % n) + n) % n;
	} else {
		target = Math.min(Math.max(0, target), data.length - 1);
	}
	return data[target]!;
}

/** Index of the first data row after a section header, or -1 when that
 * section has no rows (a lead row such as the summary fence). */
function firstDataAfter(rows: readonly DocRow[], headerIndex: number): number {
	for (let i = headerIndex + 1; i < rows.length; i++) {
		if (rows[i]!.kind === "section") return -1;
		return i;
	}
	return -1;
}

/** First data row of the first section that has one, scanning from the top.
 * Lead rows and gap rows are headers with no data, so they are skipped.
 * -1 when the document has no data row at all, so the caller can stay put
 * rather than land on a header. */
function firstSectionData(rows: readonly DocRow[]): number {
	for (let i = 0; i < rows.length; i++) {
		if (rows[i]!.kind !== "section") continue;
		const first = firstDataAfter(rows, i);
		if (first >= 0) return first;
	}
	return -1;
}

/** First data row of the last section that has one, scanning from the
 * bottom. Same skip-empty rule as `firstSectionData`: -1 when there is no
 * data row, never a header. */
function lastSectionData(rows: readonly DocRow[]): number {
	for (let i = rows.length - 1; i >= 0; i--) {
		if (rows[i]!.kind !== "section") continue;
		const first = firstDataAfter(rows, i);
		if (first >= 0) return first;
	}
	return -1;
}

/** Index of the section header at or before `index`, or -1. */
function headerAtOrBefore(rows: readonly DocRow[], index: number): number {
	for (let i = Math.min(index, rows.length - 1); i >= 0; i--) {
		if (rows[i]!.kind === "section") return i;
	}
	return -1;
}

/**
 * Index of the first DATA row of the next (dir = 1) or previous (dir = -1)
 * section.
 *
 * Section headers are labels, not stops: the cursor only ever lands on a real
 * row. Going forward, the search starts after the cursor so a Tab from inside
 * a section reaches the next section rather than the current one. Going back,
 * it starts before the CURRENT section's header, so a Tab from a section's
 * first row reaches the previous section instead of staying put.
 *
 * A lead row (summary, empty line) is a header with no rows under it; it is
 * skipped for navigation. When no section has a data row in that direction
 * the jump wraps around: forward lands on the first section's first data row,
 * backward on the last section's first data row, so Tab/Shift+Tab cycle the
 * whole document instead of stopping at the edges.
 */
export function jumpSection(rows: readonly DocRow[], cursor: number, dir: 1 | -1): number {
	if (rows.length === 0) return 0;
	const from = Math.min(Math.max(0, cursor), rows.length - 1);
	if (dir === 1) {
		let at = from;
		while (true) {
			let header = -1;
			for (let i = at + 1; i < rows.length; i++) {
				if (rows[i]!.kind === "section") {
					header = i;
					break;
				}
			}
			if (header < 0) {
				const wrap = firstSectionData(rows);
				return wrap >= 0 ? wrap : from;
			}
			const first = firstDataAfter(rows, header);
			if (first >= 0) return first;
			at = header;
		}
	}
	let header = headerAtOrBefore(rows, from);
	while (header >= 0) {
		let previous = -1;
		for (let i = header - 1; i >= 0; i--) {
			if (rows[i]!.kind === "section") {
				previous = i;
				break;
			}
		}
		if (previous < 0) {
			const wrap = lastSectionData(rows);
			return wrap >= 0 ? wrap : from;
		}
		const first = firstDataAfter(rows, previous);
		if (first >= 0) return first;
		header = previous;
	}
	const wrap = lastSectionData(rows);
	return wrap >= 0 ? wrap : from;
}

/** The nearest data row to `index`, searching in `dir` first and then the
 * other way. A document with no data rows keeps `index`.
 *
 * The cursor must never rest on a section header, so every path that sets it
 * by index (Home, End, a clamp after a poll) comes through here. */
export function snapToDataRow(rows: readonly DocRow[], index: number, dir: 1 | -1 = 1): number {
	if (rows.length === 0) return 0;
	const at = Math.min(Math.max(0, Number.isFinite(index) ? index : 0), rows.length - 1);
	if (rows[at]!.kind !== "section") return at;
	for (let i = at + dir; i >= 0 && i < rows.length; i += dir) {
		if (rows[i]!.kind !== "section") return i;
	}
	for (let i = at - dir; i >= 0 && i < rows.length; i -= dir) {
		if (rows[i]!.kind !== "section") return i;
	}
	return at;
}

/** Where the document cursor sits between renders: the index, the id of the
 * row it names, and the anchor id the semantic selection last pointed at. */
export interface DocumentCursorState {
	index: number;
	id: string | undefined;
	anchor: string | undefined;
}

/**
 * Re-derive the cursor after the rows changed (a poll, a rebuild).
 *
 * The anchor wins when it names a row that is still present: it is how an
 * external selection change (a poll clamp, a cleared task) pulls the cursor
 * along. Otherwise the cursor keeps the row its id still names, falling back
 * to the nearest data row of the last index. Either way the result is snapped
 * off a section header (3A).
 *
 * The cursor can land on a row without a key press (first render, a poll
 * that moved it, an empty task list), so the caller maps an actionable row
 * onto the semantic selection fields (a section row selects nothing); a
 * dropped row clamps the cursor instead of leaving the selection on a row
 * that no longer exists.
 */
export function reconcileDocumentCursor(
	rows: readonly DocRow[],
	anchor: string | undefined,
	prev: DocumentCursorState,
): DocumentCursorState {
	if (rows.length === 0) return { index: 0, id: undefined, anchor };
	const kept = prev.id === undefined ? -1 : rows.findIndex((row) => row.id === prev.id);
	const fallback = kept >= 0 ? kept : Math.min(Math.max(0, prev.index), rows.length - 1);
	let index: number;
	let nextAnchor = prev.anchor;
	if (anchor !== prev.anchor) {
		nextAnchor = anchor;
		const found = anchor === undefined ? -1 : rows.findIndex((row) => row.id === anchor);
		index = found >= 0 ? snapToDataRow(rows, found) : snapToDataRow(rows, fallback);
	} else {
		index = snapToDataRow(rows, fallback);
	}
	return { index, id: rows[index]?.id, anchor: nextAnchor };
}

/** The semantic selection a document row maps onto. The inspector owns the
 * fields; these helpers translate between a row and them so the mapping lives
 * with the document model rather than inside the component. */
export interface DocumentSelection {
	selected: number;
	peerIndex: number;
	selectedPeerInstanceId: string | undefined;
	messagesFocused: boolean;
	messagesSelectedId: string | undefined;
}

/** The row id the selection points at, or undefined when nothing actionable
 * is selected (an empty task list, no peer, no message). */
export function selectionAnchorId(
	selection: DocumentSelection,
	tasks: readonly { id: number }[],
): string | undefined {
	if (selection.messagesFocused) {
		return selection.messagesSelectedId ? `msg:${selection.messagesSelectedId}` : undefined;
	}
	if (selection.selectedPeerInstanceId !== undefined) return `peer:${selection.selectedPeerInstanceId}`;
	const task = tasks[selection.selected];
	return task ? `task:${task.id}` : undefined;
}

/** Map a document row onto the selection fields. Returns the fields to set,
 * or null for a section header (a navigation stop that changes nothing) or a
 * row whose id no longer resolves against the current tasks/peers. */
export function selectionFromRow(
	row: DocRow | undefined,
	tasks: readonly { id: number }[],
	peers: readonly { instanceId: string }[],
	current: DocumentSelection,
): DocumentSelection | null {
	if (!row) return null;
	if (row.kind === "task" && row.taskId !== undefined) {
		const idx = tasks.findIndex((task) => task.id === row.taskId);
		if (idx < 0) return null;
		return { ...current, selected: idx, peerIndex: -1, selectedPeerInstanceId: undefined, messagesFocused: false };
	}
	if (row.kind === "peer" && row.peerInstanceId !== undefined) {
		const idx = peers.findIndex((peer) => peer.instanceId === row.peerInstanceId);
		if (idx < 0) return null;
		return { ...current, peerIndex: idx, selectedPeerInstanceId: row.peerInstanceId, messagesFocused: false };
	}
	if (row.kind === "message") {
		return {
			...current,
			peerIndex: -1,
			selectedPeerInstanceId: undefined,
			messagesFocused: true,
			messagesSelectedId: row.messageId ?? current.messagesSelectedId,
		};
	}
	return null;
}

/** A section's rows inside the window the viewport is showing: 1-based,
 * plus the section's total row count. This is the "you are not seeing
 * everything" hint the list used to get from a pager; it now rides on the
 * section's own header (1A). */
export interface SectionRange {
	/** Index of the section header row in the document. */
	index: number;
	/** First visible row of the section, 1-based within the section. */
	from: number;
	/** Last visible row of the section, 1-based within the section. */
	to: number;
	/** Rows the section holds in total. */
	total: number;
}

/**
 * The ranges of every section header inside `[start, start + count)`.
 *
 * A section's rows are the rows after its header up to the next header, so
 * the empty-text lead row and the blank separator before Messages each close
 * the section above them. A header with no visible rows (its rows all below
 * the fold) is omitted: there is no range to state.
 */
export function sectionRanges(
	rows: readonly DocRow[],
	start: number,
	count: number,
): SectionRange[] {
	const ranges: SectionRange[] = [];
	const end = Math.min(rows.length, start + count);
	for (let i = start; i < end; i++) {
		const row = rows[i]!;
		// Only a real section header carries a title; the blank separators the
		// list inserts (the Messages gap, the summary fence's second row) are
		// section-kind rows with no title and get no hint.
		if (row.kind !== "section" || row.title === undefined) continue;
		let total = 0;
		for (let j = i + 1; j < rows.length && rows[j]!.kind !== "section"; j++) total++;
		const first = Math.max(start, i + 1);
		const last = Math.min(end - 1, i + total);
		if (last < first) continue;
		ranges.push({ index: i, from: first - i, to: last - i, total });
	}
	return ranges;
}

/**
 * The slice of the document that fits in `height` rows, scrolled so that
 * `cursor` is visible. Keeps the cursor visible with the smallest scroll.
 *
 * `scroll` is the current scroll offset; the returned `start` is the one to
 * keep. When the document fits in the viewport the scroll is 0 and every row
 * is returned.
 *
 * One exception to "smallest scroll": when the row above the cursor is a
 * section row - the cursor skips headers, so that is a block's first data
 * row - the window opens on that block's top instead. Otherwise a deep
 * scroll coming back to the top would strand the header - and, for the
 * first block, the summary lead rows - above the fold with no key able to
 * reach them.
 */
export function viewport(
	rows: readonly DocRow[],
	cursor: number,
	height: number,
	scroll = 0,
): { start: number; lines: string[] } {
	if (height <= 0 || rows.length === 0) return { start: 0, lines: [] };
	const count = Math.min(rows.length, height);
	const maxStart = Math.max(0, rows.length - count);
	// The cursor decides the window: a cursor outside the current scroll
	// moves it just far enough to bring the cursor back into view.
	const wanted = cursor < scroll ? cursor : cursor >= scroll + count ? cursor - count + 1 : scroll;
	let start = Math.min(Math.max(0, wanted), maxStart);
	// The cursor skips section headers, so a cursor whose row above is a
	// section row is a block's first data row - the topmost stop there is.
	// Left to the cursor alone the window would open ON that row and strand
	// the block's header (and, for the first block, the summary lead rows)
	// above the fold forever. Open the window as high as the block allows:
	// the block's top (the first row after the previous data row, 0 for the
	// first block), but never so high that the cursor row leaves the window.
	const above = cursor > 0 ? rows[cursor - 1] : undefined;
	if (above !== undefined && above.kind === "section") {
		let top = cursor - 1;
		while (top > 0 && rows[top - 1]!.kind === "section") top--;
		// `cursor - count + 1` is the highest window that still shows the
		// cursor (it sits at the window's last row); `top` is the block's
		// own top. The window opens on whichever of the two is lower, so a
		// lead run that is too long for the window scrolls up as far as it
		// can without losing the cursor.
		start = Math.min(start, Math.max(top, cursor - count + 1));
	}
	return { start, lines: rows.slice(start, start + count).map((row) => row.text) };
}

/** The row under the cursor, or undefined when the cursor is out of range. */
export function cursorRow(rows: readonly DocRow[], cursor: number): DocRow | undefined {
	if (rows.length === 0) return undefined;
	return rows[Math.min(Math.max(0, cursor), rows.length - 1)];
}

/**
 * The index of the row that shows the given task, or -1. The task id is the
 * identity: a row's position moves as the data changes, its id does not.
 */
export function rowIndexOfTask(rows: readonly DocRow[], taskId: number): number {
	return rows.findIndex((row) => row.kind === "task" && row.taskId === taskId);
}

/** The index of the row that shows the given peer, or -1. */
export function rowIndexOfPeer(rows: readonly DocRow[], peerInstanceId: string): number {
	return rows.findIndex((row) => row.kind === "peer" && row.peerInstanceId === peerInstanceId);
}

/** The index of the row that shows the given message, or -1. */
export function rowIndexOfMessage(rows: readonly DocRow[], messageId: string): number {
	return rows.findIndex((row) => row.kind === "message" && row.messageId === messageId);
}

/** The index of the first section header, or -1 when the document has none. */
export function firstSectionIndex(rows: readonly DocRow[]): number {
	return rows.findIndex((row) => row.kind === "section");
}

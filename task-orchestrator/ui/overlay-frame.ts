import type { Theme } from "@earendil-works/pi-coding-agent";
import { padOverlayRow, type OverlayTextMetrics } from "./overlay-layout.ts";

/**
 * Frame composer: the overlay's box, header band, pane interleave, tail banners
 * and bottom rule — everything about WHERE rows go, and nothing about what they
 * say.
 *
 * Why this module exists: `TaskInspector.render()` used to own this alongside
 * nine other jobs (geometry, chrome accounting, list content, details content,
 * pager text, modal banners), 460 lines in one function. The composition rules
 * were the part nobody could follow: the `border()` helper padded cells to the
 * pane split, the split depended on whether Details was open, and the row count
 * depended on a chrome calculation computed 300 lines away.
 *
 * Callers learn: give me the rows you built and the geometry, and I return the
 * exact lines to render, already framed and never taller than the budget. What
 * stays inside: cell padding, the separator column, the pane interleave, and
 * the top/bottom rule. This module is free of `TaskInspector` state, so the
 * composition rules can be tested without constructing an inspector.
 *
 * Colour: `theme` is passed in, so these tests can use a plain-text identity
 * theme and assert on layout alone.
 */

/** The host theme. Taken as pi's own type rather than a structural `{ fg, bold }`
 * copy: `Theme.fg` is keyed by a `ThemeColor` union, so a locally re-declared
 * `(color: string, ...)` signature is not assignable from it. */
export type FrameTheme = Theme;

/** A two-pane split: the content columns each pane may occupy. One separator
 * column sits between them, and the last cell carries the reserved right
 * padding back (see `composeFrame`), so the caller must NOT pre-add it. */
export type PaneSplit = { list: number; details: number };

export type FrameInput = {
	theme: FrameTheme;
	metrics: OverlayTextMetrics;
	/** Columns inside the outer border (the caller already removed both). */
	innerWidth: number;
	/** Blank inset kept before the right border. */
	rightPadding: number;
	/** Split to use, or null for one column. */
	pane: PaneSplit | null;
	title: string;
	/** Which of the frame's own rows survive: the top border, the title and the
	 * bottom border. A budget too small for the whole frame gives up the
	 * bottom border first and the title next (see `frameLayout`). */
	frame: { top: boolean; title: boolean; bottom: boolean };
	/** Hint line, or null when the terminal is too short to afford it. */
	hint: string | null;
	/** Leading blank row under the header band. */
	topSpacer: boolean;
	/** List cell rows, already windowed by the caller. */
	listRows: string[];
	/** Details cell rows, already windowed, or empty when Details is closed. */
	detailRows: string[];
	/** Content height the two-pane interleave is aligned to. Only meaningful
	 * when `pane` is set; in stacked mode the panes are concatenated and the
	 * height falls out of their lengths. */
	contentRows: number;
	/** Frame rows for banners (error, confirm prompt, busy note), pre-framed. */
	tail: string[];
	/** Trailing blank row above the bottom rule. */
	bottomSpacer: boolean;
	/** Maximum rows the host will composite. Optional for direct callers. */
	maxRows?: number;
};

/**
 * Compose the whole overlay frame.
 *
 * Two shapes fall out of `pane`:
 * - one column: every content row is padded to the full inner width;
 * - two panes: rows are interleaved by index, each cell padded to its own
 *   column, with a separator between them.
 *
 * In both shapes every returned line is exactly `innerWidth + 2` visible
 * columns, because pi-tui composites using the reserved width: a short line
 * renders as an unstyled gutter, and a long one is clipped. That invariant is
 * this function's contract, not the caller's problem.
 */
export function composeFrame(input: FrameInput): string[] {
	const { theme, metrics, innerWidth, rightPadding, pane } = input;

	/** One row, N cells. A two-pane row divides `contentWidth`
	 * (= innerWidth - rightPadding) between the cells and the separator, so the
	 * last cell also has to carry the reserved padding column: without it the
	 * row is one column short and pi-tui pads a gutter outside the border. */
	const border = (...cells: string[]): string => {
		if (pane) {
			const left = padOverlayRow(cells[0] ?? "", pane.list, 0, metrics);
			const rightWidth = pane.details + rightPadding;
			const right = padOverlayRow(
				cells[1] ?? "",
				rightWidth,
				rightPadding,
				metrics,
			);
			return theme.fg("border", "│") + left
				+ theme.fg("border", "│") + right
				+ theme.fg("border", "│");
		}
		const cell = padOverlayRow(cells[0] ?? "", innerWidth, rightPadding, metrics);
		return theme.fg("border", "│") + cell + theme.fg("border", "│");
	};
	const blankContentRow = (): string => (pane ? border("", "") : border(""));

	const top = input.frame.top ? [theme.fg("border", `╭${"─".repeat(innerWidth)}╮`)] : [];
	const title = input.frame.title ? [border(` ${theme.fg("accent", theme.bold(input.title))}`)] : [];
	const hint = input.hint === null
		? []
		: [border(` ${theme.fg("dim", input.hint)}`)];
	const topSpacer = input.topSpacer ? [border("")] : [];
	const content: string[] = [];
	if (pane) {
		// Side by side: both cells share a row index, so the columns line up
		// row for row and a short side must still pay its separator.
		for (let i = 0; i < input.contentRows; i++) {
			content.push(border(input.listRows[i] ?? "", input.detailRows[i] ?? ""));
		}
	} else {
		// Stacked: the list sits above Details, so the two lists are just
		// concatenated. Padding this to `contentRows` would print a column of
		// empty rows under a short list, which is what the pin caught.
		for (const row of [...input.listRows, ...input.detailRows]) {
			content.push(border(row));
		}
	}
	const tail = [...input.tail];
	const bottomSpacer = input.bottomSpacer ? [blankContentRow()] : [];
	const bottom = input.frame.bottom ? [theme.fg("border", `╰${"─".repeat(innerWidth)}╯`)] : [];

	const allRows = (): string[] => [
		...top,
		...title,
		...hint,
		...topSpacer,
		...content,
		...tail,
		...bottomSpacer,
		...bottom,
	];
	const maxRows = input.maxRows;
	if (maxRows === undefined) return allRows();

	const isBlankTail = (row: string): boolean =>
		row.replace(/\u001b\[[0-9;]*m/g, "").replace(/[│\s]/g, "") === "";
	// The drop order is the priority order: the decoration goes first, then the
	// content, then the frame's bottom border and title, and the tail — the
	// user's outstanding action — goes last. The same order the budget module
	// applies when it divides the rows, so a frame that had to be cut here
	// looks like one that had been planned.
	while (allRows().length > maxRows) {
		if (hint.length > 0) hint.pop();
		else if (topSpacer.length > 0) topSpacer.pop();
		else if (bottomSpacer.length > 0) bottomSpacer.pop();
		else if (content.length > 0) content.pop();
		else if (bottom.length > 0) bottom.pop();
		else if (title.length > 0) title.pop();
		else if (top.length > 0) top.pop();
		else {
			const blank = tail.findIndex(isBlankTail);
			if (blank >= 0) tail.splice(blank, 1);
			else if (tail.length > 0) tail.shift();
			else break;
		}
	}
	const lines = allRows();
	return maxRows === 1 ? lines.slice(0, 1) : lines;
}

/** Build the framed tail rows (error banner, confirm prompt, busy note).
 *
 * These sit outside both panes, so they always span the full inner width. The
 * caller decides which banner applies; this only frames the text it is given,
 * which keeps the "one prompt at a time" precedence in the inspector where the
 * keys that arm them live. */
export function frameTailRows(
	rows: string[],
	theme: FrameTheme,
	metrics: OverlayTextMetrics,
	innerWidth: number,
	rightPadding: number,
): string[] {
	return rows.map(
		(row) => theme.fg("border", "│") + padOverlayRow(row, innerWidth, rightPadding, metrics) + theme.fg("border", "│"),
	);
}

import { stripTerminalEscapes } from "./terminal-escapes.ts";
import { cutByGrapheme } from "../../lib/output-limits.ts";

export type OverlayTextMetrics = {
	visibleWidth: (value: string) => number;
	truncate: (value: string, width: number, ellipsis: string) => string;
	/** Split `value` into display lines of at most `width` columns. Injected
	 * like the other two so this module stays free of any pi-tui import. */
	wrap: (value: string, width: number) => string[];
};

/** Rows one wrapped Details field may occupy (grill Q4/Q8). Details shares a
 * single 24-row window with the log output, so an unbounded field would push
 * `Status` out of view. */
export const DETAIL_FIELD_MAX_ROWS = 12;

/** The three fit policies behind the seam. Each owns its own rules so a caller
 * cannot apply the wrong one:
 *
 * - `fitRow`   — one line. A list row cannot hold a newline.
 * - `fitField` — a labelled block, wrapped, capped, hanging-indented.
 * - `fitBody`  — an unlabelled block, wrapped, uncapped, escape-stripped.
 * - `fitStyledBody` — the same block for text the caller already made safe
 *   and painted (activity rows); wraps, never strips.
 *
 * The first three strip terminal escapes first (grill Q10): task-derived text
 * reaches a display:true sink and must not drive the terminal. `fitStyledBody`
 * is the one exception and says so at its definition — its caller owns that
 * duty, because the escapes it carries are its own colours.
 *
 * All three take `availableWidth` as the TOTAL columns the returned row(s) may
 * occupy, and each reserves its own prefix out of that budget. Callers pass the
 * content width they have, not a pre-reduced one.
 */

/** One-line policy (grill Q7): take the FIRST line, then truncate.
 *
 * The first-line step is load-bearing, not cosmetic. `truncate` measures with
 * `visibleWidth`, which passes a literal `\n` straight through — so a
 * multi-line command reaching a one-row cell returns a string containing a
 * newline, and a raw newline inside a single TUI row tears the border box and
 * the column grid. Taking the first line also keeps the row honest: it never
 * presents a three-line script as a single command.
 *
 * First line only, never joined with spaces: collapsing to one line would
 * invent a command that does not exist on disk. */
export function fitRow(value: string, availableWidth: number, metrics: OverlayTextMetrics): string {
	if (availableWidth <= 0) return "";
	const firstLine = stripTerminalEscapes(value).split("\n")[0]!.trim();
	return metrics.visibleWidth(firstLine) > availableWidth
		? metrics.truncate(firstLine, availableWidth, "…")
		: firstLine;
}

/** One-line summary of possibly multi-line text, for char-budget row formats
 * that promise one physical line (the model-visible sibling of `fitRow`, same
 * Q7(b) policy, no display width available to fit against):
 * - first line only, never joined — collapsing would invent a command;
 * - a cut lands *inside* `maxChars` (ellipsis + dropped-line suffix included)
 *   and never mid-surrogate-pair;
 * - dropped lines are counted: ` (+N lines)` — the cut is never silent.
 *
 * Does not strip escapes: model-visible paths keep raw text today (the
 * recorded escape gap), and stripping is scoped separately. */
export function firstLineSummary(value: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	const lines = value.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	// Leading blanks are not content: the summary shows the first NON-EMPTY
	// line (stamped task output often starts with blank lines), while the
	// dropped count covers ALL omitted source lines
	// so the cut is never silent. `droppedIdx` is the index of the shown line.
	let droppedIdx = 0;
	while (droppedIdx < lines.length && lines[droppedIdx]!.trim() === "") droppedIdx++;
	const dropped = Math.max(0, lines.length - 1);
	const suffix = dropped > 0 ? ` (+${dropped} lines)` : "";
	const first = lines[droppedIdx] ?? "";
	// A budget narrower than the suffix cannot show both. Emitting the suffix
	// anyway overflows the budget by the whole suffix — which is what tears a
	// list row — so keep the ellipsis, which still signals that content was
	// cut, and drop the count.
	if (suffix.length >= maxChars) return "…";
	const budget = maxChars - suffix.length;
	if (first.length <= budget) return first + suffix;
	// Cut between whole grapheme clusters: a code-unit cut can land
	// inside an astral pair, a base character and its combining mark, or
	// a ZWJ emoji sequence, and the row would show a broken character.
	const safe = cutByGrapheme(first, budget - 1);
	return safe + "…" + suffix;
}

/** Labelled field: wraps every line, hangs continuations under the value
 * column, and caps at `maxRows` with an ellipsis on the last row it keeps. */
export function fitField(
	label: string,
	value: string,
	availableWidth: number,
	metrics: OverlayTextMetrics,
	maxRows: number = DETAIL_FIELD_MAX_ROWS,
): string[] {
	if (availableWidth <= 0 || maxRows <= 0) return [];
	const prefix = ` ${label}`;
	// Row = prefix + one space + value, so the value gets what is left. Getting
	// this wrong is what made the original hand-rolled version overflow.
	const valueWidth = Math.max(1, availableWidth - metrics.visibleWidth(prefix) - 1);
	const continuation = " ".repeat(metrics.visibleWidth(prefix) + 1);
	const wrapped = metrics.wrap(stripTerminalEscapes(value ?? ""), valueWidth);
	if (wrapped.length === 0) return [];
	const rows = wrapped.length > maxRows ? wrapped.slice(0, maxRows) : wrapped;
	if (wrapped.length > maxRows) {
		// Cap is on ROWS, not characters, because the constraint is the shared
		// row window. Ellipsise the last kept row rather than the whole value,
		// reserving a column for the marker: appending first and truncating to
		// `valueWidth` drops the ellipsis entirely when the row is already full,
		// which silently removes the only signal that the field was cut.
		const last = rows[maxRows - 1]!;
		rows[maxRows - 1] = metrics.visibleWidth(last) + 1 > valueWidth
			? `${metrics.truncate(last, valueWidth - 1, "")}…`
			: `${last}…`;
	}
	return rows.map((line, i) => (i === 0 ? `${prefix} ${line}` : `${continuation}${line}`));
}

/** Unlabelled body (log output, error banner): wraps, no row cap. Callers that
 * need a byte bound apply their own before calling — the log path already
 * bounds with `boundedTail`, which keeps the NEWEST end because a log is a
 * tail. Strips escapes: task-derived text reaches a display:true sink.
 */
export function fitBody(value: string, availableWidth: number, metrics: OverlayTextMetrics): string[] {
	return fitStyledBody(stripTerminalEscapes(value ?? ""), availableWidth, metrics);
}

/** The same body policy for text whose ANSI is the caller's own.
 *
 * A row that paints itself (`→ $ cmd`, coloured by the theme) cannot go
 * through `fitBody`: stripping escapes would remove the colours that carry the
 * meaning. So the split is explicit — the CALLER makes the text safe (the
 * activity rows strip escapes off each log field before formatting), and this
 * function then only wraps. There is no unstripped path that skips that duty:
 * `fitBody` is this function plus the strip, and the one caller of this
 * function (the activity section in `overlay-details.ts`) strips every log
 * string before it is formatted.
 */
export function fitStyledBody(value: string, availableWidth: number, metrics: OverlayTextMetrics): string[] {
	if (availableWidth <= 0) return [];
	// One column goes to the leading space this policy owns.
	const valueWidth = Math.max(1, availableWidth - 1);
	return metrics.wrap(value ?? "", valueWidth).map((line) => ` ${line}`);
}

// chains++ (Step 1): chain row/grouping helpers deleted — flat rows with the
// fitTaskSummary after suffix carry dependency context. chainAfter edges still
// drive downstream offer + Details rows via inline scans in the inspector.

/** Keep the summary single-line while reserving space for dependency context.
 * chains++: the flat-row `after` suffix (replaces the deleted chain glyph
 * prefix). `dependencies` undefined/empty = plain command, zero noise. */
export function fitTaskSummary(
	command: string,
	dependencies: number[] | undefined,
	availableWidth: number,
	metrics: OverlayTextMetrics,
): string {
	if (availableWidth <= 0) return "";
	let relation = "";
	if (dependencies?.length) {
		const ids = dependencies.map((id) => `#${id}`).join(",");
		relation = ` · after ${ids}`;
		if (dependencies.length > 2 || metrics.visibleWidth(relation) > availableWidth) {
			relation = ` · after #${dependencies[0]}${dependencies.length > 1 ? ` +${dependencies.length - 1}` : ""}`;
		}
		if (metrics.visibleWidth(relation) > availableWidth) {
			relation = metrics.truncate(relation, availableWidth, "…");
		}
	}
	const commandWidth = Math.max(0, availableWidth - metrics.visibleWidth(relation));
	return `${fitRow(command, commandWidth, metrics)}${relation}`;
}

/** Clip/pad row content while keeping a fixed blank inset before the border. */
export function padOverlayRow(
	value: string,
	innerWidth: number,
	rightPadding: number,
	metrics: OverlayTextMetrics,
): string {
	const contentWidth = Math.max(0, innerWidth - rightPadding);
	const clipped = metrics.visibleWidth(value) > contentWidth
		? metrics.truncate(value, contentWidth, "")
		: value;
	return clipped + " ".repeat(Math.max(0, contentWidth - metrics.visibleWidth(clipped)) + rightPadding);
}

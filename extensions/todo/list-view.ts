import { boundedText, plainText } from "../lib/output-limits.ts";
import { buildBlockMap } from "./block-map.ts";
import type { TodoItem, TodoState } from "./types.ts";

/**
 * Model-visible rendering of the whole todo list.
 *
 * The dock is the human-facing surface; the model never sees it. A model that
 * has lost track of its plan (a compacted context, a resumed session, a
 * plan it never wrote down) needs the same list in the conversation, so
 * `list` hands back a plain-text rendering of the same state.
 */

/** Cap on one task line, so a single long task cannot dominate the answer. */
const MAX_TASK_CHARS = 200;

/** Cap on the whole listing, as context-overflow insurance. */
const MAX_LIST_CHARS = 2000;

/** Share of a task line the task text always keeps, whatever else is on it. */
const MIN_TEXT_CHARS = 40;

/** Below this many characters a dependency marker is dropped instead of cut. */
const MIN_DEP_CHARS = 12;

/** Below this many characters of label a truncated marker is dropped instead. */
const MIN_DEP_INNER_CHARS = 8;

/** Characters the note wrapper adds around a cancellation reason. */
const NOTE_WRAPPER_CHARS = " (reason: )".length;

/**
 * Render one task as a single line.
 *
 * Task text and cancel notes are caller-controlled, and a newline in either
 * would forge an extra line in a listing that claims one line per task.
 * `plainText` strips control bytes, newlines included; the truncation marker
 * `boundedText` adds carries its own line breaks, so the whitespace is folded
 * again afterwards — otherwise a task over the cap comes back as three lines
 * and the listing claims a task the model cannot see.
 */
function formatTaskLine(item: TodoItem, blocks: number[] = []): string {
	const prefix = `#${item.id} [${item.status}] `;
	// The note is bounded first, to at most half the line, so a verbose
	// cancel reason cannot crowd out the task text entirely; the text then
	// gets whatever the prefix and note suffix leave of the same budget.
	// The whole rendered line stays within MAX_TASK_CHARS.
	// `note` is a cancellation reason; a stray note on another status
	// (a replayed snapshot can carry one) is not rendered as one.
	const note =
		item.status === "cancelled" && item.note
			? singleLine(
					item.note,
					"task note",
					Math.max(
						0,
						Math.min(
							Math.floor(MAX_TASK_CHARS / 2),
							MAX_TASK_CHARS - prefix.length - MIN_TEXT_CHARS - NOTE_WRAPPER_CHARS,
						),
					),
				)
			: "";
	const noteSuffix = note ? ` (reason: ${note})` : "";
	// Dependency markers are informational and bounded by the number of
	// blocking tasks, which is small in practice; they are folded onto one
	// line so a task still occupies exactly one line of the listing.
	const blockedBy = item.blockedBy ?? [];
	const depParts = [
		blockedBy.length > 0 ? `blocked by ${blockedBy.map((id) => `#${id}`).join(", ")}` : "",
		blocks.length > 0 ? `blocks ${blocks.map((id) => `#${id}`).join(", ")}` : "",
	].filter((part) => part.length > 0);
	// The dependency markers must fit inside the same per-line budget as the
	// text, and the text keeps a minimum share of it: a task the model cannot
	// identify is worse than a task whose markers were cut.
	const depBudget = MAX_TASK_CHARS - prefix.length - noteSuffix.length - MIN_TEXT_CHARS;
	let depSuffix = "";
	if (depParts.length > 0 && depBudget >= MIN_DEP_CHARS) {
		const inner = depParts.join("; ");
		const full = ` [${inner}]`;
		if (full.length <= depBudget) {
			depSuffix = full;
		} else {
			// A cut marker would leave a half-written annotation such as
			// "[blocked b…", so the label is shortened inside intact
			// brackets. When even that does not fit, the marker is dropped
			// instead of rendered malformed.
			const innerRoom = depBudget - 4;
			if (innerRoom >= MIN_DEP_INNER_CHARS) {
				// Cut at a whole "#id" token boundary: a raw character slice can
				// leave a partial id such as "#12…" for task #123. When no
				// complete id fits, the marker is dropped instead.
				let lastEnd = -1;
				for (const match of inner.matchAll(/#\d+/g)) {
					const end = match.index + match[0].length;
					if (end <= innerRoom) lastEnd = end;
					else break;
				}
				if (lastEnd > 0) {
					depSuffix = ` [${inner.slice(0, lastEnd).replace(/[\s,;]+$/, "")}…]`;
				}
			}
		}
	}
	const text = singleLine(
		item.text,
		"task text",
		MAX_TASK_CHARS - prefix.length - noteSuffix.length - depSuffix.length,
	);
	return `${prefix}${text}${noteSuffix}${depSuffix}`;
}

/** Bound a caller-controlled field and fold it onto one line. */
function singleLine(value: string, label: string, limit: number): string {
	// Newlines, carriage returns and tabs all become a space: `plainText`
	// strips them outright, which would weld the words on either side.
	const spaced = value.replace(/[\r\n\t]+/g, " ");
	const folded = plainText(spaced).replace(/\s+/g, " ").trim();
	return boundedText(folded, limit, label).replace(/\s+/g, " ").trim();
}

/**
 * Render the whole todo list as plain text.
 *
 * The listing is bounded as a whole, not only per task: a hundred short tasks
 * would still add up, and the caller asked for a summary of the plan, not a
 * transcript of it. Whole-task lines are dropped rather than cut, so the
 * model is told how many tasks it is not seeing instead of being handed a
 * half task.
 */
export function formatTodoList(state: TodoState): string {
	if (state.items.length === 0) {
		return "No tasks.";
	}

	let done = 0;
	let active = 0;
	let left = 0;
	let cancelled = 0;
	for (const item of state.items) {
		if (item.status === "completed") done++;
		else if (item.status === "in_progress") active++;
		else if (item.status === "pending") left++;
		else if (item.status === "cancelled") cancelled++;
	}

	const counts = [`${state.items.length} task(s)`];
	if (done > 0) counts.push(`${done} completed`);
	if (active > 0) counts.push(`${active} in progress`);
	if (left > 0) counts.push(`${left} pending`);
	if (cancelled > 0) counts.push(`${cancelled} cancelled`);

	const header = `${counts.join(", ")}:\n`;

	const blocks = buildBlockMap(state.items);

	const lines = state.items.map((item) => formatTaskLine(item, blocks.get(item.id) ?? []));

	// Reserve room for the footer before it is written: the footer is only
	// added when something is dropped, and its length depends on the dropped
	// count, so the widest possible footer is reserved up front.
	const budget = MAX_LIST_CHARS - header.length;
	const footerReserve = `\n... and ${lines.length} more task(s) not shown`.length;

	const kept: string[] = [];
	let used = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const separator = kept.length > 0 ? 1 : 0;
		const reserve = i + 1 < lines.length ? footerReserve : 0;
		if (kept.length > 0 && used + separator + line.length + reserve > budget) {
			break;
		}
		kept.push(line);
		used += separator + line.length;
	}

	let body = kept.join("\n");
	const dropped = lines.length - kept.length;
	if (dropped > 0) {
		body += `\n... and ${dropped} more task(s) not shown`;
	}
	return `${header}${body}`;
}

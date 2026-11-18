import type { Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { buildBlockMap } from "./block-map.ts";
import type { TodoItem, TodoState } from "./types.ts";

interface DockItemOptions {
	blockedBy?: number[];
	blocks?: number[];
}

export interface DockFormatOptions {
	collapsed?: boolean;
	/** Key hint appended to the header, e.g. the shortcut that toggles collapse. */
	toggleHint?: string;
	/** IDs of tasks that block the rendered task. */
	blockedBy?: number[];
	/** IDs of tasks that the rendered task blocks. */
	blocks?: number[];
}

export function formatDockHeader(state: TodoState, theme: Theme, collapsed: boolean, toggleHint?: string): string {
	const total = state.items.length;
	const done = state.items.filter((t) => t.status === "completed").length;
	const active = state.items.filter((t) => t.status === "in_progress").length;
	const left = state.items.filter((t) => t.status === "pending").length;

	const title = theme.fg("accent", theme.bold("☑ Plan"));
	const counts = `${done}/${total} done` +
		(active > 0 ? ` · ${theme.fg("warning", `${active} active`)}` : "") +
		(left > 0 ? ` · ${theme.fg("dim", `${left} left`)}` : "");

	const chevron = theme.fg("dim", collapsed ? "[+ expand]" : "[- collapse]");
	const hint = toggleHint ? `  ${theme.fg("dim", toggleHint)}` : "";
	return `${title}  ${counts}  ${chevron}${hint}`;
}

function formatDockItem(item: TodoItem, theme: Theme, width: number, options: DockItemOptions = {}): string {
	// Task text and cancel reasons are caller-controlled; strip terminal control
	// bytes before they reach the TUI renderer.
	const rawLabel = replaceControlCharacters(item.text);
	let glyph = "";
	let text = "";

	// The dependency markers are appended after the label, so the label keeps
	// the room it had and the marker is what gets cut when the line is narrow.
	// The marker width is known up front, because the label is shortened to
	// make room for it: a cancelled task keeps its reason, so the marker may
	// only take space from the label.
	const blockedBy = options.blockedBy ?? [];
	const blocks = options.blocks ?? [];
	const markers = [
		blockedBy.length > 0 ? `blocked by ${blockedBy.map((id) => `#${id}`).join(", ")}` : "",
		blocks.length > 0 ? `blocks ${blocks.map((id) => `#${id}`).join(", ")}` : "",
	].filter((part) => part.length > 0);
	const marker = markers.length > 0 ? ` (${markers.join("; ")})` : "";
	const markerWidth = visibleWidth(marker);
	const markerFits = markerWidth > 0 && markerWidth + 1 <= width;
	const markerWidthUsed = markerFits ? markerWidth : 0;

	switch (item.status) {
		case "completed":
			glyph = theme.fg("success", "✓ ");
			text = theme.fg("dim", theme.strikethrough(rawLabel));
			break;
		case "in_progress":
			glyph = theme.fg("warning", "◐ ");
			text = theme.fg("text", theme.bold(rawLabel));
			break;
		case "pending":
			glyph = theme.fg("dim", "○ ");
			text = theme.fg("muted", rawLabel);
			break;
		case "cancelled": {
			glyph = theme.fg("error", "✕ ");
			const note = item.note ? replaceControlCharacters(item.note) : "";
			if (!note) {
				text = theme.fg("dim", theme.strikethrough(rawLabel));
				break;
			}
			// The reason is the point of a cancelled task, so reserve room for it
			// and shorten the label instead of letting the line truncation drop it.
			const idWidth = visibleWidth(`#${item.id} `);
			const prefixWidth = visibleWidth("  ") + visibleWidth("✕ ") + idWidth;
			const available = width - prefixWidth - markerWidthUsed;
			const noteText = ` [${truncateToWidth(note, Math.max(0, available - 1))}]`;
			const noteWidth = visibleWidth(noteText);
			const labelWidth = available - noteWidth;
			const label = labelWidth > 0 ? truncateToWidth(rawLabel, labelWidth) : "";
			text = theme.fg("dim", theme.strikethrough(label) + noteText);
			break;
		}
	}

	const idStr = theme.fg("accent", `#${item.id} `);
	const line = `  ${glyph}${idStr}${text}`;

	if (!markerFits) {
		return truncateToWidth(line, width);
	}
	const markerText = theme.fg("dim", marker);
	return truncateToWidth(line, Math.max(0, width - markerWidth)) + markerText;
}

/**
 * Returns lines to pass to ctx.ui.setWidget().
 * If state is empty, returns undefined (widget is hidden).
 */
export function renderDockLines(
	state: TodoState,
	theme: Theme,
	width: number,
	options: DockFormatOptions = {},
): string[] | undefined {
	if (state.items.length === 0) {
		return undefined;
	}

	const lines: string[] = [];
	const collapsed = options.collapsed ?? false;

	const blocks = buildBlockMap(state.items);

	// Header line
	lines.push(truncateToWidth(formatDockHeader(state, theme, collapsed, options.toggleHint), width));

	// If collapsed, don't show the individual tasks
	if (collapsed) {
		return lines;
	}

	for (const item of state.items) {
		const itemOptions = { blockedBy: item.blockedBy ?? [], blocks: blocks.get(item.id) ?? [] };
		lines.push(formatDockItem(item, theme, width, itemOptions));
	}

	return lines;
}

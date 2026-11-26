import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { UnifiedOutboxRow } from "../peer/unified-inbox.ts";

export type { UnifiedOutboxRow };

/** One row per outbox entry, capped: the section answers "is anything stuck",
 * and a long history belongs in `peer action=outbox`. */
export const OUTBOX_SECTION_ROWS = 3;

/** Lines of the session-level outbox section: one header plus a row per entry.
 * Durable peer sends are session state, not task state, so they sit beside the
 * task list instead of inside a task's Details pane. */
export function outboxSectionRows(rows: readonly UnifiedOutboxRow[], listWidth: number, theme: Theme): string[] {
	if (rows.length === 0) return [];
	const shown = rows.slice(0, OUTBOX_SECTION_ROWS);
	const lines = [` ${theme.fg("accent", theme.bold(`Peer outbox (${rows.length})`))}`];
	for (const row of shown) {
		const state = row.status === "dropped" ? theme.fg("error", row.status) : theme.fg("dim", row.status);
		const attempts = theme.fg("dim", `${row.attempts} attempt${row.attempts === 1 ? "" : "s"}`);
		const error = row.lastError ? ` ${theme.fg("dim", truncateToWidth(row.lastError, Math.max(8, listWidth - 32)))}` : "";
		lines.push(` ${theme.fg("accent", row.target)}  ${state}  ${attempts}${error}`);
	}
	return lines;
}

import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { PeerRow } from "../peer/peer-rows.ts";

export type { PeerRow } from "../peer/peer-rows.ts";

/**
 * Source the inspector polls once per tick for the peer rows. Kept as a
 * function so the overlay stays free of the peer registry and Pueue.
 */
export type PeerRowsFn = () => Promise<readonly PeerRow[]>;

/**
 * Cached peer rows, refreshed on the inspector's poll tick. `refresh()`
 * never throws: a failed source keeps the last known rows, matching the
 * `peerTotal` rule in the inspector.
 */
export class PeerRows {
	private rows: readonly PeerRow[] = [];
	private readonly source: PeerRowsFn | undefined;

	constructor(source?: PeerRowsFn) {
		this.source = source;
	}

	/** Whether a source is wired; without one refresh() has nothing to do. */
	get enabled(): boolean {
		return this.source !== undefined;
	}

	async refresh(): Promise<void> {
		try {
			this.rows = this.source ? await this.source() : [];
		} catch {
			/* keep last known rows */
		}
	}

	/** Append the section to `out` within `maxRows`; returns whether any row
	 * was added so the caller can add its own separator. */
	appendPeers(out: string[], maxRows: number, width: number, theme: Theme): boolean {
		const lines = peerSectionLines(this.rows, maxRows, width, theme);
		if (lines.length === 0) return false;
		out.push(...lines);
		return true;
	}
}

/**
 * Live peer sessions, as a titled section of the task list.
 *
 * The overlay answers "who else is working" without making the reader open
 * `peer action="peers"`: one row per live peer with its name, idle/busy
 * phase, working directory and counts-only activity. Rows come from the
 * caller's cached snapshot; this module never polls and never holds state.
 *
 * The section is secondary to the task list: the caller gives it only the
 * rows the groups did not spend, and `peerSectionLines` returns nothing when
 * even a title plus one row cannot fit, so a narrow terminal releases peers
 * before it releases tasks.
 */
/** Most peer rows the section renders. A fleet of peers must not crowd out
 * the task list, so the rest collapse into the pager line. */
export const PEERS_MAX_ROWS = 5;

function peerLine(row: PeerRow, width: number, theme: Theme): string {
	const status = theme.fg(row.status === "busy" ? "warning" : "muted", row.status);
	const activity = row.activity ? theme.fg("dim", ` ${row.activity}`) : "";
	return truncateToWidth(
		`   ${row.name} [${row.ref}] ${status} ${theme.fg("dim", row.cwd)}${activity}`,
		Math.max(0, width),
	);
}

/**
 * The section's content rows: title, one row per visible peer, and a pager
 * when peers are hidden. `maxRows` is the row budget for the whole section
 * (title included, trailing separator excluded). Returns `[]` when there are
 * no peers or when fewer than two rows fit — the caller then renders nothing,
 * which is the designed release order on a narrow terminal.
 */
export function peerSectionLines(
	rows: readonly PeerRow[],
	maxRows: number,
	width: number,
	theme: Theme,
): string[] {
	if (rows.length === 0 || maxRows < 2) return [];
	// A fleet larger than the cap still shows its true count in the title and
	// pager; only the first PEERS_MAX_ROWS peers are candidates for rows.
	const pool = rows.slice(0, PEERS_MAX_ROWS);
	const budget = maxRows - 1; // the title spends one row
	const truncated = rows.length > budget || pool.length < rows.length;
	const visible = Math.min(pool.length, truncated ? budget - 1 : budget);
	if (visible < 1) return [];
	const out = [` ${theme.fg("accent", theme.bold(`Peers (${rows.length})`))}`];
	for (const row of pool.slice(0, visible)) out.push(peerLine(row, width, theme));
	if (truncated) {
		const hidden = rows.length - visible;
		out.push(`   ${theme.fg("dim", `${visible} of ${rows.length} shown · ${hidden} hidden`)}`);
	}
	return out;
}

import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { listRowLine, type PueueState } from "../model/task-state.ts";
import { peerTasks, type PeerRow, type PeerState } from "../peer/peer-rows.ts";
import { messageRows, peerLabel, type PeerMessages } from "./message-section.ts";

export type { PeerRow } from "../peer/peer-rows.ts";

/**
 * Source the inspector polls once per tick for the peer rows. Kept as a
 * function so the overlay stays free of the peer registry and Pueue.
 */
export type PeerRowsFn = () => Promise<PeerState>;

/**
 * Cached peer rows, refreshed on the inspector's poll tick. `refresh()`
 * never throws: a failed source keeps the last known rows, matching the
 * `peerTotal` rule in the inspector.
 */
export class PeerRows {
	private rows: readonly PeerRow[] = [];
	private snapshot: PueueState | undefined;
	private rendered = 0;
	private paneRef: string | null = null;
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
			const state = this.source ? await this.source() : { rows: [] };
			this.rows = state.rows;
			this.snapshot = state.snapshot;
		} catch {
			/* keep last known rows */
		}
	}

	/** Peers the section can show (capped); the selection space uses the
	 * same order and cap as peerSectionLines. */
	get selectable(): readonly PeerRow[] {
		return this.rows.slice(0, PEERS_MAX_ROWS);
	}

	/** Peer rows the last appendPeers actually rendered; the cursor must not
	 * land on a peer the budget hid. */
	get renderedCount(): number {
		return this.rendered;
	}

	get paneOpen(): boolean {
		return this.paneRef !== null;
	}

	/** Enter on a peer row: open its pane, or close it when already open. */
	togglePane(ref: string): void {
		this.paneRef = this.paneRef === ref ? null : ref;
	}

	closePane(): void {
		this.paneRef = null;
	}

	/** Drop the render count when the caller discarded the section rows
	 * after appendPeers (the tiny-budget floor), so the cursor cannot land
	 * on peers that were never shown. */
	resetRender(): void {
		this.rendered = 0;
	}

	private panePeer(): PeerRow | undefined {
		return this.paneRef === null ? undefined : this.rows.find((p) => p.ref === this.paneRef);
	}

	/** Detail pane content for the open peer: identity, its managed tasks
	 * from the cached snapshot, messages with it, and its idle/busy
	 * notifications. All data is local to this machine (ADR-0013 governs
	 * what crosses the peer protocol, not what the human's overlay shows). */
	detailLines(messages: PeerMessages, width: number, theme: Theme): string[] {
		const peer = this.panePeer();
		if (!peer) return [];
		const tasks = peerTasks(peer, this.snapshot);
		const label = peerLabel(peer.name, peer.ref);
		const withPeer = messageRows(messages).filter((m) =>
			m.direction === "in"
				? m.id.startsWith(`in:${peer.instanceId}:`)
				: m.peer === label || m.peer === peer.name,
		);
		const notifies = (messages.inbox?.notifies ?? [])
			.filter((n) => n.instanceId === peer.instanceId)
			.slice(-5);
		const stamp = (at: number): string => new Date(at).toISOString().slice(11, 16);
		const out: string[] = [];
		out.push(` Peer ${peer.name} [${peer.ref}] ${theme.fg(peer.status === "busy" ? "warning" : "muted", peer.status)}`);
		out.push(` ${theme.fg("dim", `cwd: ${peer.cwd}`)}`);
		if (peer.activity) out.push(` ${theme.fg("dim", `activity: ${peer.activity}`)}`);
		out.push("");
		out.push(` Active tasks (${tasks.length})`);
		if (tasks.length === 0) out.push("  none");
		for (const task of tasks.slice(0, 8)) out.push(` ${truncateToWidth(listRowLine(task), width - 1)}`);
		if (tasks.length > 8) out.push(`  … ${tasks.length - 8} more`);
		out.push("");
		out.push(` Messages (${withPeer.length})`);
		if (withPeer.length === 0) out.push("  none");
		for (const m of withPeer.slice(0, 5)) {
			out.push(`  ${m.direction === "in" ? "←" : "→"} ${m.peer} ${m.state} ${stamp(m.at)} "${m.summary}"`);
		}
		if (withPeer.length > 5) out.push(`  … ${withPeer.length - 5} more`);
		if (notifies.length > 0) {
			out.push("");
			out.push(" Notifications");
			for (const n of notifies) {
				out.push(`  ${n.kind} ${new Date(n.at).toISOString().slice(0, 16).replace("T", " ")}${n.status ? ` "${n.status}"` : ""}`);
			}
		}
		return out;
	}

	/** Append the section to `out` within `maxRows`; returns whether any row
	 * was added so the caller can add its own separator. */
	/** Append the section, optionally preceded by the blank row every section
	 * title needs. `maxRows` covers the pad too, so callers budget one number. */
	appendPeers(out: string[], maxRows: number, width: number, theme: Theme, padTop = false): boolean {
		const lines = peerSectionLines(this.rows, maxRows - (padTop ? 1 : 0), width, theme);
		this.rendered = peerSectionVisible(this.rows, maxRows - (padTop ? 1 : 0));
		if (lines.length === 0) {
			this.paneRef = null;
			return false;
		}
		if (padTop) out.push("");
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
	const visible = peerSectionVisible(rows, maxRows);
	if (visible < 1) return [];
	// A fleet larger than the cap still shows its true count in the title and
	// pager; only the first PEERS_MAX_ROWS peers are candidates for rows.
	const pool = rows.slice(0, PEERS_MAX_ROWS);
	const budget = maxRows - 1; // the title spends one row
	const truncated = rows.length > budget || pool.length < rows.length;
	const out = [` ${theme.fg("accent", theme.bold(`Peers (${rows.length})`))}`];
	for (const row of pool.slice(0, visible)) out.push(peerLine(row, width, theme));
	if (truncated) {
		const hidden = rows.length - visible;
		out.push(`   ${theme.fg("dim", `${visible} of ${rows.length} shown · ${hidden} hidden`)}`);
	}
	return out;
}

/** How many peer rows peerSectionLines renders for this budget; the
 * inspector's selection space must not exceed it. */
export function peerSectionVisible(rows: readonly PeerRow[], maxRows: number): number {
	if (rows.length === 0 || maxRows < 2) return 0;
	const pool = Math.min(rows.length, PEERS_MAX_ROWS);
	const budget = maxRows - 1; // the title spends one row
	const truncated = rows.length > budget || pool < rows.length;
	return Math.min(pool, truncated ? budget - 1 : budget);
}

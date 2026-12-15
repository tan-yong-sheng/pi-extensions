import type { Theme } from "@earendil-works/pi-coding-agent";

import type { DocRowInput } from "./overlay-document.ts";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { listRowLine, normalizeTask, type PueueState } from "../model/task-state.ts";
import { peerTasks, type PeerRow, type PeerState } from "../peer/peer-rows.ts";
import { messageRows, pendingMessageRows, peerLabel, type PeerMessages } from "./message-section.ts";
import { intentDetailLines } from "../peer/intent-render.ts";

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
	/** The peer whose pane is open, by its stable instance id. The display
	 * ref is mutable: a colliding peer joining grows it, and the peer
	 * leaving shrinks it, so a pane keyed by the ref would close on a
	 * rename that did not touch the session. */
	private paneInstanceId: string | null = null;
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
			// A pane whose peer is gone would render an empty right slot, so
			// it closes with the peer.
			if (this.paneInstanceId !== null && !this.rows.some((row) => row.instanceId === this.paneInstanceId)) {
				this.paneInstanceId = null;
			}
		} catch {
			/* keep last known rows */
		}
	}

	/** Peers the section can show (capped); the selection space uses the
	 * same order and cap as peerSectionLines. */
	get selectable(): readonly PeerRow[] {
		return this.rows.slice(0, PEERS_MAX_ROWS);
	}

	/** Every live peer, uncapped. The overlay document has no per-section
	 * row cap, so the document's peer rows are all of them; `selectable`
	 * stays for the callers that still want the capped pool. */
	get all(): readonly PeerRow[] {
		return this.rows;
	}

	/** Peer rows the last appendPeers actually rendered; the cursor must not
	 * land on a peer the budget hid. */
	get renderedCount(): number {
		return this.rendered;
	}

	get paneOpen(): boolean {
		return this.paneInstanceId !== null;
	}

	/** Enter on a peer row: open its pane, or close it when already open. */
	togglePane(instanceId: string): void {
		this.paneInstanceId = this.paneInstanceId === instanceId ? null : instanceId;
	}

	closePane(): void {
		this.paneInstanceId = null;
	}

	/** Move an open pane onto another peer. A closed pane stays closed:
	 * hovering the cursor over a peer must not open detail the user did
	 * not ask for.
	 *
	 * A pane whose peer the cursor left is KEPT, not closed: the right pane
	 * survives navigation to other sections until the user presses Esc or
	 * opens another pane (Option A). `instanceId === undefined` means the
	 * cursor left the Peers section, which is not a reason to drop the pane.
	 */
	followPane(instanceId: string | undefined): void {
		if (this.paneInstanceId === null) return;
		if (instanceId === undefined) return;
		this.paneInstanceId = instanceId;
	}

	private panePeer(): PeerRow | undefined {
		return this.paneInstanceId === null ? undefined : this.rows.find((p) => p.instanceId === this.paneInstanceId);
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
		const withPeer = messageRows(messages).filter((m) => {
			if (m.direction === "in") return m.id.startsWith(`in:${peer.instanceId}:`);
			// A row the transport resolved names its peer outright, and that
			// record is authoritative: the session id survives a restart, the
			// instance id does not. A row whose recorded ids match NEITHER
			// peer was addressed to somebody else - a replacement peer with
			// the same name must not claim a send it never received. Only
			// rows written before the outbox recorded either fall through to
			// the target spelling.
			if (m.resolvedPeerId || m.resolvedInstanceId) {
				return (
					(m.resolvedPeerId !== undefined && m.resolvedPeerId === peer.id) ||
					(m.resolvedInstanceId !== undefined && m.resolvedInstanceId === peer.instanceId)
				);
			}
			return targetsPeer(m.peer, peer, label, this.rows);
		});
		// Messages still waiting on admission are traffic with this peer too:
		// a queued inbound never reaches the history ring, so without this
		// the pane would look silent while the queue holds work.
		for (const row of pendingMessageRows(messages)) {
			// A queued inbound never reaches the history ring, so it is matched
			// by the sender's instance id: the wire ref is only 8 characters
			// and two peers can share that prefix.
			if (row.direction === "in" && row.senderInstanceId === peer.instanceId) withPeer.push(row);
		}
		withPeer.sort((a, b) => b.at - a.at);
		const notifies = (messages.inbox?.notifies ?? [])
			.filter((n) => n.instanceId === peer.instanceId)
			.slice(-5);
		// Local time, like the message rows: a peer pane that shows UTC next
		// to local stamps reads as two different clocks.
		const stamp = (at: number): string => {
			const date = new Date(at);
			if (Number.isNaN(date.getTime())) return "?";
			return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
		};
		const out: string[] = [];
		out.push(` Peer ${peer.name} [${peer.ref}] ${theme.fg(peer.status === "busy" ? "warning" : "muted", peer.status)}`);
		out.push(` ${theme.fg("dim", `cwd: ${peer.cwd}`)}`);
		if (peer.activity) out.push(` ${theme.fg("dim", peer.activity)}`);
		// The overlay's own truncator fits the label: it measures terminal
		// columns and never cuts inside a grapheme.
		out.push(...intentDetailLines(peer.intent, theme, width, { truncate: truncateToWidth }));
		out.push("");
		out.push(` Active tasks (${tasks.length})`);
		if (tasks.length === 0) out.push("  none");
		// peerTasks() returns raw PueueTask rows; listRowLine reads the
		// normalized shape (state/result/age/exitCode), so normalize first or
		// the state column renders as [undefined].
		for (const task of tasks.slice(0, 8)) out.push(` ${truncateToWidth(listRowLine(normalizeTask(task, peer.id)), width - 1)}`);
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
				const date = new Date(n.at);
				const when = Number.isNaN(date.getTime())
					? "?"
					: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${stamp(n.at)}`;
				out.push(`  ${n.kind} ${when}${n.status ? ` "${n.status}"` : ""}`);
			}
		}
		return out;
	}

	/** Append the section to `out` within `maxRows`; returns whether any row
	 * was added so the caller can add its own separator. */
	/** Append the section, optionally preceded by the blank row every section
	 * title needs. `maxRows` covers the pad too, so callers budget one number. */
	appendPeers(
		out: string[],
		maxRows: number,
		width: number,
		theme: Theme,
		padTop = false,
		focusedIndex = -1,
	): boolean {
		const lines = peerSectionLines(this.rows, maxRows - (padTop ? 1 : 0), width, theme, focusedIndex);
		this.rendered = peerSectionVisible(this.rows, maxRows - (padTop ? 1 : 0));
		if (lines.length === 0) {
			this.paneInstanceId = null;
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

/** Whether an outbound message target names this peer.
 *
 * The outbox stores the target as the user typed it (name, session uuid,
 * instance id, instance-id prefix, or `name [ref]`), so the pane must accept
 * every form the resolver accepts - otherwise a send addressed by ref or id
 * never appears in that peer's messages. */
function targetsPeer(target: string, peer: PeerRow, label: string, peers: readonly PeerRow[]): boolean {
	const wanted = target.trim().replace(/^@/, "");
	if (!wanted) return false;
	// Exact identities first: the label carries the ref and the session and
	// instance ids are unique, so none of them can be claimed by a second
	// peer. The bare name is NOT here - it is checked below with a
	// uniqueness requirement.
	if (wanted === label || wanted === peer.ref) return true;
	if (peer.instanceId && wanted === peer.instanceId) return true;
	if (peer.id && wanted === peer.id) return true;
	if (wanted === peer.name) return peers.filter((other) => other.name === peer.name).length === 1;
	// A `name [ref]` target written before the ref grew still names this
	// peer: the ref is a prefix of the instance id, so an older, shorter
	// spelling stays a prefix of it. Without this an outbound row would
	// vanish from the pane the moment a colliding peer joined.
	//
	// The stamped ref must still identify ONE peer. A ref grows precisely
	// because another peer's instance id begins with it, so two peers can
	// share a display name and both match a short spelling; attributing the
	// row to both panes would show one send in two conversations.
	const stamped = /^(.*\S)\s+\[([0-9a-f]{6,32})\]$/.exec(wanted);
	if (stamped && stamped[1] === peer.name && peer.instanceId.startsWith(stamped[2]!)) {
		const matches = peers.filter(
			(other) => other.name === peer.name && other.instanceId.startsWith(stamped[2]!),
		);
		if (matches.length === 1) return true;
	}
	// A full instance id or the session id already returned above; a prefix
	// can name several, and only a prefix that still identifies one peer may
	// claim the row. The resolver only reads 6-32 hex as an instance-id
	// prefix, so a shorter or non-hex spelling is not one here either.
	if (peer.instanceId && /^[0-9a-f]{6,32}$/.test(wanted) && peer.instanceId.startsWith(wanted) && uniqueInstancePrefix(wanted, peers)) {
		return true;
	}
	return false;
}

/** Whether `prefix` is a prefix of exactly one peer's instance id. */
function uniqueInstancePrefix(prefix: string, peers: readonly PeerRow[]): boolean {
	let count = 0;
	for (const peer of peers) {
		if (!peer.instanceId.startsWith(prefix)) continue;
		if (++count > 1) return false;
	}
	return count === 1;
}

function peerLine(row: PeerRow, width: number, theme: Theme, focused: boolean): string {
	const status = theme.fg(row.status === "busy" ? "warning" : "muted", row.status);
	const activity = row.activity ? theme.fg("dim", ` ${row.activity}`) : "";
	// The intent is the peer's own one-line description of its work: a
	// label and nothing else. Paths stay in the detail pane, where there is
	// room for them. It sits before the cwd because the side-by-side layout
	// pins this pane at 42 columns and the cwd is the longest, least
	// informative field: appended last, the label was cut away entirely.
	const intent = row.intent ? theme.fg("dim", ` · ${row.intent.label}`) : "";
	// The marker matches the task rows' pointer column, so the cursor is
	// visible wherever it lands.
	const marker = focused ? theme.fg("accent", "❯") : " ";
	return truncateToWidth(
		` ${marker} ${row.name} [${row.ref}] ${status}${intent} ${theme.fg("dim", row.cwd)}${activity}`,
		Math.max(0, width),
	);
}

/**
 * One document row per peer, every peer, no budget and no pager.
 *
 * The overlay document scrolls over all of them, so the cap that the
 * viewport-based section had no longer applies. The line is the same one
 * `peerSectionLines` draws, so a peer reads the same in both; the id is
 * what lets the document cursor name the row across polls.
 */
export function peerDocRows(
	rows: readonly PeerRow[],
	width: number,
	theme: Theme,
	focusedInstanceId?: string,
): DocRowInput[] {
	return rows.map((row) => ({
		kind: "peer" as const,
		// The row id carries the stable instance id, so the cursor keeps
		// pointing at the same peer when the display ref changes.
		id: `peer:${row.instanceId}`,
		peerInstanceId: row.instanceId,
		text: peerLine(row, width, theme, row.instanceId === focusedInstanceId),
	}));
}

/**
 * The section's content rows: title, one row per visible peer, and a pager
 * when peers are hidden. `maxRows` is the row budget for the whole section
 * (title included, trailing separator excluded). Returns `[]` when there are
 * no peers or when fewer than two rows fit — the caller then renders nothing,
 * which is the designed release order on a narrow terminal.
 */
export function peerSectionTitle(count: number, theme: Theme): string {
	return ` ${theme.fg("accent", theme.bold(`Peers (${count})`))}`;
}

export function peerSectionLines(
	rows: readonly PeerRow[],
	maxRows: number,
	width: number,
	theme: Theme,
	focusedIndex = -1,
): string[] {
	const visible = peerSectionVisible(rows, maxRows);
	if (visible < 1) return [];
	// A fleet larger than the cap still shows its true count in the title and
	// pager; only the first PEERS_MAX_ROWS peers are candidates for rows.
	const pool = rows.slice(0, PEERS_MAX_ROWS);
	const budget = maxRows - 1; // the title spends one row
	const truncated = rows.length > budget || pool.length < rows.length;
	const out = [peerSectionTitle(rows.length, theme)];
	pool.slice(0, visible).forEach((row, index) => {
		out.push(peerLine(row, width, theme, index === focusedIndex));
	});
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

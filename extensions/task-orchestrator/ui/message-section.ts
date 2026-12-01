import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cleanName, messageKeyFor } from "../peer/protocol.ts";
import type { PeerInbox } from "../peer/service.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";

/**
 * Messages, as a compact list entry plus a pane of rows.
 *
 * The overlay's job is to answer "is anything stuck" without making the reader
 * read what was said. So the list gets ONE row that says how much traffic
 * there is and when the newest arrived, and the pane gets the rows themselves.
 * Bodies live in the pane, not the list: a message can be a paragraph, and a
 * paragraph cannot be a list row.
 *
 * This module never holds state. The caller decides which message is selected;
 * here we only turn the current snapshot into rows.
 */
export interface PeerMessages {
	inbox?: PeerInbox;
	outbox?: readonly PeerOutboundRow[];
}

/** One message, from either direction, in a shape the pane can render. */
export type MessageRow = {
	/** "in" arrived from a peer; "out" left for one. */
	direction: "in" | "out";
	/** Stable id, unique across both directions. */
	id: string;
	/** Wall-clock time of the message, in ms. */
	at: number;
	/** Who it was with: the sender for "in", the target for "out". */
	peer: string;
	/** One line of what it said. */
	summary: string;
	/** The full text, when the transport kept it. */
	text: string;
	/** Delivery state, e.g. accepted, pending, dropped. */
	state: string;
};

/** How many durable outbox rows the pane renders. The outbox grows for
 * days, so the pane must not materialize and sort all of it on every
 * render - the list entry carries the true counts instead. */
export const MESSAGE_OUTBOX_ROW_CAP = 50;

function flat(text: string, max = 80): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > max ? `${one.slice(0, max - 3)}...` : one;
}

/** Message text arrives from another session, so it is untrusted terminal
 * input: strip escape sequences, then neutralize the remaining C0/C1 control
 * characters and format characters. Newlines survive - they are the
 * paragraph shape of a body, not a control channel. */
function bodyText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ")
		.replace(/\p{Cf}/gu, "");
}

/** A message stamp: the date AND the time, in local time.
 *
 * A bare "18:43" is ambiguous - yesterday's 18:43 looks identical, and the
 * list spans days. So every stamp carries its date, and rows are ordered by
 * the same value, so the order reads as a timeline.
 */
export function messageStamp(at: number): string {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "?";
	const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
	const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}`;
	return `${day} ${time}`;
}

export function peerLabel(name: string, ref: string): string {
	return ref ? `${cleanName(name)} [${ref}]` : cleanName(name);
}

/** Merge inbound history and outbound rows into one newest-first list.
 *
 * Inbound rows come from `inbox.history`, which keeps the body and the state
 * of every message this session received. Outbound rows come from the durable
 * outbox. The two are different stores on purpose (see unified-inbox.ts), so
 * the merge happens here, in the view, once.
 */
export function messageRows(messages: PeerMessages): MessageRow[] {
	const rows: MessageRow[] = [];
	const inbox = messages.inbox;

	for (const record of inbox?.history ?? []) {
		rows.push({
			direction: "in",
			// messageIds are only unique per sender, so the row id carries the
			// sender's instance id too - otherwise two peers reusing an id
			// would select each other's message.
			id: `in:${messageKeyFor(record.instanceId, record.messageId)}`,
			at: record.receivedAt,
			peer: peerLabel(record.from.name, record.from.ref),
			summary: flat(bodyText(record.summary || record.text), 80),
			text: bodyText(record.text),
			state: record.state,
		});
	}

	// The durable outbox row, not the unified view row: the view row drops the
	// body, and the pane exists to show the body.
	//
	// The outbox accumulates for days, so only the newest rows are rendered
	// (plus every pending row: a pending send is what the reader looks for).
	// `messageCounts` still reports the true totals.
	const outbox = messages.outbox ?? [];
	const pending = outbox.filter((row) => row.state === "pending");
	const settled = newestBy(outbox.filter((row) => row.state !== "pending"), MESSAGE_OUTBOX_ROW_CAP, (row) => row.createdAt);
	for (const row of [...pending, ...settled]) {
		rows.push({
			direction: "out",
			id: `out:${row.id}`,
			at: row.createdAt,
			peer: row.target,
			summary: flat(bodyText(row.summary || row.message), 80),
			text: bodyText(row.message),
			state: row.state,
		});
	}

	// Newest first, across both directions. Sort is stable, so messages that
	// share a millisecond keep the order they arrived in instead of wobbling
	// between renders.
	return rows.sort((a, b) => b.at - a.at);
}

/** The newest `cap` items by `at`, without sorting the whole list. */
function newestBy<T>(items: readonly T[], cap: number, at: (item: T) => number): T[] {
	if (items.length <= cap) return [...items];
	const kept: T[] = [];
	for (const item of items) {
		if (kept.length < cap) {
			kept.push(item);
			continue;
		}
		let oldest = 0;
		for (let index = 1; index < kept.length; index++) if (at(kept[index]!) < at(kept[oldest]!)) oldest = index;
		if (at(item) > at(kept[oldest]!)) kept[oldest] = item;
	}
	return kept;
}

/** True traffic counts: what the list entry shows, independent of how many
 * rows the pane renders. */
export function messageCounts(messages: PeerMessages): { total: number; inbound: number; outbound: number } {
	const inbound = messages.inbox?.history?.length ?? 0;
	const outbound = messages.outbox?.length ?? 0;
	return { total: inbound + outbound, inbound, outbound };
}

/** Rows of unsettled traffic the list shows: the inbound pending queue
 * plus outbound sends still in flight. Settled traffic is counted in the
 * section title, not listed — the pane (Enter) stays the read-everything
 * view, so the list never has to spend rows on history. */
export const MESSAGES_PENDING_MAX_ROWS = 5;

/** Inbound messages waiting on admission (latch/busy). The queue's true
 * length, not the capped slice the inbox hands out for display: a queue of
 * 30 must read as 30 pending, even though only the first rows are shown. */
export function pendingInboundCount(messages: PeerMessages): number {
	return messages.inbox?.pending.count ?? 0;
}

/** Outbound sends that have not settled yet. */
export function pendingOutboundCount(messages: PeerMessages): number {
	return (messages.outbox ?? []).filter((row) => row.state === "pending" || row.state === "sent").length;
}

/** All unsettled traffic: the inbound admission queue plus outbound sends
 * in flight. */
export function unsettledCount(messages: PeerMessages): number {
	return pendingInboundCount(messages) + pendingOutboundCount(messages);
}

/** Inbound rows waiting on admission (latch/busy) plus outbound sends that
 * have not settled, newest first. These are the rows the section can show;
 * the counts above are what it reports. */
export function pendingMessageRows(messages: PeerMessages): MessageRow[] {
	const rows: MessageRow[] = [];
	for (const row of messages.inbox?.pending.rows ?? []) {
		rows.push({
			direction: "in",
			id: `pending:${row.from.ref}:${row.messageId}`,
			at: row.createdAt,
			peer: peerLabel(row.from.name, row.from.ref),
			summary: flat(bodyText(row.summary || row.text), 80),
			text: bodyText(row.text),
			state: row.held ? "held" : "queued",
		});
	}
	for (const row of messages.outbox ?? []) {
		if (row.state !== "pending" && row.state !== "sent") continue;
		rows.push({
			direction: "out",
			id: `out:${row.id}`,
			at: row.createdAt,
			peer: row.target,
			summary: flat(bodyText(row.summary || row.message), 80),
			text: bodyText(row.message),
			state: row.state,
		});
	}
	return rows.sort((a, b) => b.at - a.at);
}

/** Traffic that has finished: every history/outbox row minus the outbound
 * sends still in flight. The inbound queue is deliberately NOT subtracted —
 * those rows were never in `messageCounts.total` (it counts history plus
 * outbox only), so subtracting them would report settled traffic that never
 * existed. Clamped because a pending row can outlive its history record (the
 * history ring evicts), which would otherwise go negative. */
export function settledMessageCount(messages: PeerMessages): number {
	return Math.max(0, messageCounts(messages).total - pendingOutboundCount(messages));
}

/** True when the section has anything to show: unsettled rows, or settled
 * traffic worth counting. The section hides only when both are empty, so the
 * pane stays reachable whenever any traffic ever arrived. */
export function hasMessageTraffic(messages: PeerMessages): boolean {
	return messageRows(messages).length > 0 || unsettledCount(messages) > 0;
}

/** The Messages section: a title carrying pending/settled counts, up to
 * MESSAGES_PENDING_MAX_ROWS unsettled rows, then trailer rows for hidden
 * pending and settled traffic. Returns [] when there is no traffic or
 * `maxRows` cannot hold the title plus one body row. */
export function messageSectionLines(
	messages: PeerMessages,
	maxRows: number,
	width: number,
	theme: Theme,
	focused = false,
): string[] {
	const pending = pendingMessageRows(messages);
	const pendingCount = unsettledCount(messages);
	const settled = settledMessageCount(messages);
	if (maxRows < 2 || (pendingCount === 0 && settled === 0)) return [];

	const counts = [
		pendingCount > 0 ? `${pendingCount} pending` : "",
		settled > 0 ? `${settled} settled` : "",
	].filter(Boolean).join(" · ");
	const marker = focused ? theme.fg("accent", "❯ ") : "  ";
	const title = truncateToWidth(
		` ${marker}${theme.fg("accent", theme.bold("Messages"))} ${theme.fg("muted", `(${counts})`)}`,
		Math.max(0, width),
	);

	const bodyLine = (row: MessageRow): string => {
		const arrow = theme.fg("muted", row.direction === "in" ? "←" : "→");
		const state = theme.fg("muted", row.state);
		const when = theme.fg("muted", messageStamp(row.at));
		const text = theme.fg("toolOutput", row.summary);
		return truncateToWidth(`   ${arrow} ${theme.fg("accent", row.peer)} ${state} "${text}" ${when}`, Math.max(0, width));
	};

	const shown = pending.slice(0, MESSAGES_PENDING_MAX_ROWS);
	const candidates = shown.map(bodyLine);
	const hidden = Math.max(0, pendingCount - shown.length);
	if (hidden > 0) {
		candidates.push(`   ${theme.fg("muted", `… ${hidden} more pending`)}`);
	}
	if (settled > 0) {
		candidates.push(`   ${theme.fg("muted", `… ${settled} settled`)}`);
	}
	return [title, ...candidates.slice(0, maxRows - 1)];
}

/** Pane rows: one line per message, newest first, with the selected one
 * marked. `selectedId` is the row the reader has chosen; pass null to show no
 * selection. */
export function messagePaneRows(
	messages: PeerMessages,
	selectedId: string | null,
	width: number,
	theme: Theme,
): string[] {
	const rows = messageRows(messages);
	if (rows.length === 0) return [theme.fg("muted", "  No messages yet.")];

	return rows.map((row) => {
		const marker = row.id === selectedId ? "❯" : " ";
		const arrow = row.direction === "in" ? "←" : "→";
		const state = theme.fg("muted", row.state);
		const text = theme.fg("toolOutput", flat(row.summary, Math.max(10, width - 52)));
		const when = theme.fg("muted", messageStamp(row.at));
		const line = `${marker} ${when} ${arrow} ${theme.fg("accent", row.peer)} ${text} ${state}`;
		// truncateToWidth, not slice: the styled segments carry ANSI bytes and
		// a plain slice would cut visible text short (and could split an
		// escape sequence in half).
		return truncateToWidth(line, Math.max(0, width));
	});
}

/** The body of the selected message, wrapped to the pane width. */
export function messageBodyRows(row: MessageRow | null, width: number, theme: Theme): string[] {
	if (!row) return [];
	const body = row.text.trim() || row.summary;
	if (!body) return [theme.fg("muted", "  (empty message)")];
	const inner = Math.max(8, width - 2);
	const out: string[] = ["", theme.fg("muted", "  ── message ──")];
	for (const line of body.split("\n")) {
		// Wrap, never truncate: a body is prose, and a truncated paragraph
		// loses its ending with no way to recover it.
		for (const piece of wrapTextWithAnsi(line, inner)) {
			out.push(`  ${theme.fg("toolOutput", piece)}`);
		}
	}
	return out;
}

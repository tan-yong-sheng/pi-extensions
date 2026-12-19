import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cleanName, messageKeyFor } from "../peer/protocol.ts";
import type { PeerInbox } from "../peer/service.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import type { DocRowInput } from "./overlay-document.ts";

/**
 * Messages, as document rows plus a pane of bodies.
 *
 * The list shows one row per message under a `Messages` header, exactly like
 * the task and peer sections: the row carries the time, direction, peer and a
 * one-line summary, and Enter opens the pane for the body. The pane keeps the
 * merged in/out list and the selected message's full text.
 *
 * This module never holds state. The caller decides which message is selected;
 * here we only turn the current snapshot into rows.
 */
export interface PeerMessages {
	inbox?: PeerInbox;
	outbox?: readonly PeerOutboundRow[];
}

/** The state of an inbound row that waits on admission. The latch wins
 * over a busy turn: a latched row waits for the resume, a busy row only
 * for the turn to end. */
function holdState(row: { held: boolean; busy: boolean }): string {
	if (row.held) return "held";
	if (row.busy) return "busy";
	return "queued";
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
	/** Inbound rows: the sender's instance id. The wire ref is only 8
	 * characters and two peers can share that prefix, so a pane correlates
	 * the row by the full id. */
	senderInstanceId?: string;
	/** Outbound rows: the session id the send resolved to, stable across a
	 * peer restart. */
	resolvedPeerId?: string;
	/** Outbound rows: the instance id the send resolved to. The target text
	 * is a spelling the sender typed, and a short ref or name that was
	 * unique at send time can name two peers later; this is the identity
	 * the send actually reached. */
	resolvedInstanceId?: string;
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
 *
 * A frame asks for the rows several times (section visibility, title,
 * document rows, pane rows, counts) and the snapshot is immutable for its
 * lifetime, so the result is memoized on the PeerMessages object: one snapshot
 * pays one build and sort.
 */
const messageRowsCache = new WeakMap<PeerMessages, MessageRow[]>();

export function messageRows(messages: PeerMessages): MessageRow[] {
	const cached = messageRowsCache.get(messages);
	if (cached) return cached;
	const rows = buildMessageRows(messages);
	messageRowsCache.set(messages, rows);
	return rows;
}

function buildMessageRows(messages: PeerMessages): MessageRow[] {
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

	// Messages still waiting on admission (latch/busy) are messages too: show
	// them as rows rather than hiding them behind the pending count.
	for (const row of inbox?.pending.rows ?? []) {
		rows.push({
			direction: "in",
			id: `pending:${row.from.instanceId}:${row.messageId}`,
			at: row.createdAt,
			peer: peerLabel(row.from.name, row.from.ref),
			summary: flat(bodyText(row.summary || row.text), 80),
			text: bodyText(row.text),
			state: holdState(row),
			senderInstanceId: row.from.instanceId,
		});
	}

	// The durable outbox row, not the unified view row: the view row drops the
	// body, and the pane exists to show the body.
	//
	// The outbox accumulates for days, so only the newest rows are rendered
	// (plus every pending row: a pending send is what the reader looks for).
	// Only the newest settled rows render; pending sends always do. The true
	// traffic totals live in `messageCounts`, which reads the store sizes
	// rather than these capped rows.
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
			resolvedInstanceId: row.resolvedInstanceId,
			resolvedPeerId: row.resolvedPeerId,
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

/** Traffic totals for the pane header: every message that arrived or left,
 * not just the rows the document renders (the settled outbox is capped for
 * display). Read from the store sizes, so it costs nothing per frame even
 * for a long outbox. */
export function messageCounts(messages: PeerMessages): { total: number; inbound: number; outbound: number } {
	const inbound = (messages.inbox?.history?.length ?? 0) + (messages.inbox?.pending?.count ?? 0);
	const outbound = messages.outbox?.length ?? 0;
	return { total: inbound + outbound, inbound, outbound };
}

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
			id: `pending:${row.from.instanceId}:${row.messageId}`,
			at: row.createdAt,
			peer: peerLabel(row.from.name, row.from.ref),
			summary: flat(bodyText(row.summary || row.text), 80),
			text: bodyText(row.text),
			state: holdState(row),
			senderInstanceId: row.from.instanceId,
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
			resolvedInstanceId: row.resolvedInstanceId,
			resolvedPeerId: row.resolvedPeerId,
		});
	}
	return rows.sort((a, b) => b.at - a.at);
}

/** True when the section has anything to show: unsettled rows, or settled
 * traffic worth counting. The section hides only when both are empty, so the
 * pane stays reachable whenever any traffic ever arrived. */
export function hasMessageTraffic(messages: PeerMessages): boolean {
	return messageRows(messages).length > 0 || unsettledCount(messages) > 0;
}

/** The Messages section header: how many message rows the document carries,
 * plus how many of them are still in flight. Counts ride on the header like
 * every other section; the range hint the frame appends reports the rows. */
export function messageSectionTitle(messages: PeerMessages, width: number, theme: Theme): string {
	const rows = messageRows(messages).length;
	const pending = unsettledCount(messages);
	const suffix = pending > 0 ? theme.fg("warning", ` · ${pending} pending`) : "";
	return truncateToWidth(` ${theme.fg("accent", theme.bold(`Messages (${rows})`))}${suffix}`, Math.max(0, width));
}

/** One document row per message, newest first, with the cursor's pointer on
 * the row it names. The line shape matches the pane's rows, so a message reads
 * the same in the list and in the pane. */
export function messageDocRows(
	rows: readonly MessageRow[],
	width: number,
	theme: Theme,
	cursorId?: string,
): DocRowInput[] {
	return rows.map((row) => {
		const marker = cursorId === `msg:${row.id}` ? theme.fg("accent", "❯") : " ";
		const arrow = row.direction === "in" ? "←" : "→";
		const state = theme.fg("muted", row.state);
		const text = theme.fg("toolOutput", flat(row.summary, Math.max(10, width - 52)));
		const when = theme.fg("muted", messageStamp(row.at));
		const line = truncateToWidth(` ${marker} ${when} ${arrow} ${theme.fg("accent", row.peer)} ${text} ${state}`, Math.max(0, width));
		return { kind: "message" as const, id: `msg:${row.id}`, messageId: row.id, text: line };
	});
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

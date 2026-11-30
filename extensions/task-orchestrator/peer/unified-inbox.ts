// unified-inbox.ts -- one read surface over the two delivery transports.
//
// Inbound arrives two ways, with different storage and different guarantees:
//   peer      session-to-session rows with durable receipts (peer/service.ts)
//   subagent  per-run steer/follow-up files on disk (subagents/control-inbox.ts)
//
// Storage stays separate on purpose. A peer row can be retried with backoff and
// carries a receipt; a steer request cannot. Only the VIEW is unified, so a
// reader can ask "what is waiting for me" without knowing who carried it, and
// every row still says which transport it came from.
//
// Outbound has exactly one durable transport today: the peer outbox. There is
// deliberately no subagent outbox: the parent's steer request IS the child's
// inbox, nothing is queued on the send side, so a section for it would have
// nothing to answer.

import { listControlInbox } from "../subagents/control-inbox.ts";
import type { PeerOutboundRow } from "./peer-outbox.ts";
import type { PeerInbox } from "./service.ts";

export type Transport = "peer" | "subagent";
export type TransportFilter = Transport | "all";

/** One waiting inbound message, tagged with the transport that carried it. */
export type UnifiedInboxRow = {
	transport: Transport;
	id: string;
	from: string;
	text: string;
	at: number;
	/** Subagent rows only: the task whose run owns the inbox. */
	taskId?: number;
	label?: string;
	/** Subagent rows only: steer or follow-up. */
	kind?: string;
};

/** One outbound row. Peer only today -- see the module note. */
export type UnifiedOutboxRow = {
	transport: "peer";
	id: string;
	target: string;
	status: string;
	attempts: number;
	lastError?: string;
	messageId?: string;
	createdAt: number;
	nextAttemptAt?: number;
};

const PREVIEW_CHARS = 60;

function oneLine(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS - 3)}...` : flat;
}

function stamp(at: number): string {
	const date = new Date(at);
	return Number.isNaN(date.getTime()) ? "?" : date.toISOString().slice(11, 19);
}

/** Inbound rows waiting on the receiver: peer pending queue plus the snapshot's
 * admission-recent history is deliberately excluded -- `inbox` answers "what is
 * still waiting", not "what happened". */
export function peerInboxRows(snapshot: PeerInbox): UnifiedInboxRow[] {
	return snapshot.pending.rows.map((row) => ({
		transport: "peer" as const,
		id: row.messageId,
		from: row.from.name,
		text: row.summary,
		at: row.createdAt,
	}));
}

/** Inbound rows waiting on subagent runs: the steer/follow-up lanes of every
 * inbox whose task is still addressable this session. */
export function subagentInboxRows(
	inboxes: ReadonlyArray<{ taskId: number; label?: string; dir: string | undefined }>,
): UnifiedInboxRow[] {
	const rows: UnifiedInboxRow[] = [];
	for (const inbox of inboxes) {
		if (!inbox.dir) continue;
		for (const request of listControlInbox(inbox.dir).requests) {
			rows.push({
				transport: "subagent",
				id: request.id,
				from: `task ${inbox.taskId}${inbox.label ? ` (${inbox.label})` : ""}`,
				text: request.message,
				at: request.timestamp,
				taskId: inbox.taskId,
				...(inbox.label !== undefined ? { label: inbox.label } : {}),
				kind: request.kind,
			});
		}
	}
	return rows;
}

/** Outbound rows in the facade's shape. Storage fields are passed through
 * unchanged so this stays a rename, not a second source of truth. */
export function outboxRows(rows: readonly PeerOutboundRow[]): UnifiedOutboxRow[] {
	return rows.map((row) => ({
		transport: "peer" as const,
		id: row.id,
		target: row.target,
		status: row.state,
		attempts: row.attempts,
		createdAt: row.createdAt,
		...(row.lastError !== undefined ? { lastError: row.lastError } : {}),
		...(row.messageId !== undefined ? { messageId: row.messageId } : {}),
		...(row.nextAttemptAt !== undefined ? { nextAttemptAt: row.nextAttemptAt } : {}),
	}));
}

export function selectTransport<T extends { transport: Transport }>(
	rows: readonly T[],
	filter: TransportFilter = "all",
): T[] {
	return filter === "all" ? [...rows] : rows.filter((row) => row.transport === filter);
}

/** Newest first, one row per line, transport named on every row. */
export function formatInboxRows(rows: readonly UnifiedInboxRow[]): string {
	if (rows.length === 0) return "Inbox is empty.";
	return [...rows]
		.sort((a, b) => b.at - a.at)
		.map((row) =>
			row.transport === "peer"
				? `peer      ${stamp(row.at)}  from ${row.from}  ${oneLine(row.text)}`
				: `subagent  ${stamp(row.at)}  from ${row.from}  ${row.kind ?? "steer"}  ${oneLine(row.text)}`,
		)
		.join("\n");
}

/** Target, state, attempts and the last error -- the four fields a stuck row
 * needs to be diagnosable from the read surface. */
export function formatOutboxRows(rows: readonly UnifiedOutboxRow[]): string {
	if (rows.length === 0) return "Outbox is empty.";
	return rows
		.map(
			(row) =>
				`${row.transport}  ${row.target}  ${row.status}  attempts=${row.attempts}${row.lastError ? `  ${oneLine(row.lastError)}` : ""}`,
		)
		.join("\n");
}

/** One readable line for an outbound row: id, target, state, attempts, next
 * attempt and last error. Moved here from index.ts so the read surface and the
 * tool answer share one formatter. */
export function peerRowSummary(row: PeerOutboundRow): string {
	const attempt = row.attempts > 0 ? `, attempts ${row.attempts}` : "";
	const error = row.lastError ? `, last error: ${row.lastError}` : "";
	const next = row.nextAttemptAt ? `, next attempt at ${new Date(row.nextAttemptAt).toISOString()}` : "";
	return `${row.id} -> ${row.target}: ${row.state}${attempt}${next}${error}`;
}

/** One readable block for `peer action="inbox"`: who am I, what is waiting,
 * and what arrived recently. */
export function peerInboxText(inbox: PeerInbox): string {
	const { self, pending, admission, recent } = inbox;
	const lines: string[] = [
		`This session: ${self.name} [${self.ref}] ${self.phase} inbound=${self.inbound}${self.latched ? " latched" : ""}${self.shuttingDown ? " shutting-down" : ""}`,
		`Pending inbound: ${pending.count}${pending.count > pending.rows.length ? ` (showing ${pending.rows.length})` : ""}`,
	];
	for (const row of pending.rows) {
		const held = row.held ? " (held: latched, delivers on next turn or peer action=resume)" : "";
		lines.push(`  ${row.messageId} from ${row.from.name} [${row.from.ref}] ${new Date(row.createdAt).toISOString()}${held} ${row.summary}`);
		if (row.held) lines.push(`    ${row.text}`);
	}
	lines.push(
		`Admission: ${admission.senders} tracked senders, ${admission.seen} seen messages, outbound budget ${admission.outboundBudget}`,
		`Recent inbound:`,
	);
	for (const row of recent) {
		lines.push(`  ${row.status} ${row.instanceId}:${row.messageId} ${new Date(row.at).toISOString()}`);
	}
	if (recent.length === 0) lines.push("  (none)");
	return lines.join("\n");
}

export interface PeerReadAnswer {
	text: string;
	data: Record<string, unknown>;
}

/** Answer for `peer action="outbox"`. `status` resolves one row by id so the
 * store stays with the caller. */
export function unifiedOutboxAnswer(args: {
	rows: readonly PeerOutboundRow[];
	status: (id: string) => PeerOutboundRow | undefined;
	filter: TransportFilter;
	wanted: string;
	replayedNote: string;
}): PeerReadAnswer | { error: string } {
	if (args.filter === "subagent") {
		return {
			text: `${args.replayedNote}No durable subagent outbox: a steer request is the child's inbox, nothing is queued on the send side.`,
			data: { rows: [] },
		};
	}
	if (args.wanted) {
		const row = args.status(args.wanted);
		if (!row) return { error: `no peer outbox row "${args.wanted}"` };
		return { text: `${args.replayedNote}${peerRowSummary(row)}`, data: { row } };
	}
	if (args.rows.length === 0) {
		return {
			text: `${args.replayedNote}${args.filter === "all" ? "Outbox is empty." : "Peer outbox is empty."}`,
			data: { rows: args.rows },
		};
	}
	const body =
		args.filter === "all"
			? formatOutboxRows(selectTransport(outboxRows(args.rows), "all"))
			: args.rows.map(peerRowSummary).join("\n");
	return { text: `${args.replayedNote}${body}`, data: { rows: args.rows } };
}

/** Answer for `peer action="inbox"`. Peer-only unless the caller supplies the
 * per-run subagent inboxes, which only the session's task list can find. */
export function unifiedInboxAnswer(args: {
	snapshot: PeerInbox;
	filter: TransportFilter;
	inboxes?: ReadonlyArray<{ taskId: number; label?: string; dir: string | undefined }>;
	replayedNote: string;
}): PeerReadAnswer {
	if (args.filter === "peer" || !args.inboxes) {
		return { text: `${args.replayedNote}${peerInboxText(args.snapshot)}`, data: { inbox: args.snapshot } };
	}
	const rows = selectTransport([...peerInboxRows(args.snapshot), ...subagentInboxRows(args.inboxes)], args.filter);
	return { text: `${args.replayedNote}${formatInboxRows(rows)}`, data: { inbox: args.snapshot, rows } };
}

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

import { boundedText, stripTerminalSequences } from "../../lib/output-limits.ts";
import { listControlInbox } from "../subagents/control-inbox.ts";
import type { PeerOutboundRow } from "./peer-outbox.ts";
import type { PublicPeer } from "./protocol.ts";
import { peerRelevance, Relevance } from "./relevance.ts";
import type { PeerInbox } from "./service.ts";

export type Transport = "peer" | "subagent";
export type TransportFilter = Transport | "all";

/** Peer text is untrusted: strip terminal escape sequences and control
 * characters before it lands in a tool result. Tabs and newlines stay, so a
 * multi-line message keeps its shape. */
function safePeerText(text: string): string {
	return stripTerminalSequences(text).replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

/** How many characters one waiting row's body may print.
 *
 * The inbox is printed as one block, so a single long body would eat the
 * whole output cap and hide every row after it. The header still counts the
 * rows, so the reader would see a count they cannot read. Each body is
 * bounded on its own so a long message cannot push the later rows out. */
const MAX_PENDING_BODY_CHARS = 2000;
/** A body is rendered as indented lines, so it also needs a line cap:
 * 2,000 newline characters would produce 2,000 output lines and push the
 * rows after it out of the footer. */
const MAX_PENDING_BODY_LINES = 20;
/** A summary is one line of the row, so it is bounded tighter than a body:
 * past this it would push the rows after it out of the footer. */
const MAX_PENDING_SUMMARY_CHARS = 200;

/** One waiting row's body, bounded so the rows after it stay readable. */
function pendingBodyText(text: string): string {
	const safe = safePeerText(text);
	// The line cap applies to the message's own lines, before the
	// character bound, so the character-truncation notice is never counted
	// as a message line and never swallowed by the line cap.
	const sourceLines = safe.split("\n");
	let body = safe;
	let lineNotice = "";
	if (sourceLines.length > MAX_PENDING_BODY_LINES) {
		body = sourceLines.slice(0, MAX_PENDING_BODY_LINES).join("\n");
		lineNotice = `\n[${sourceLines.length - MAX_PENDING_BODY_LINES} more lines]`;
	}
	return boundedText(body, MAX_PENDING_BODY_CHARS, "pending body") + lineNotice;
}

function pendingSummaryText(summary: string): string {
	const bounded = boundedText(safePeerText(summary), MAX_PENDING_SUMMARY_CHARS, "pending summary");
	// The summary is one line of the row, so the truncation marker must be
	// inline: boundedText inserts two newlines before its marker, which
	// would split the row across three physical lines.
	return bounded.replace(/\n\n\[/g, " [");
}

/** How a sender's work relates to mine: a definite answer either way.
 *
 * A row with NO marker has no answer - the sender published no intent,
 * or an intent with nothing to compare. The marker is therefore only
 * worth showing when it says something. */
export type RelevanceMark = "direct" | "relevant" | "unrelated";

const MARKS: Partial<Record<Relevance, RelevanceMark>> = {
	[Relevance.Direct]: "direct",
	[Relevance.Relevant]: "relevant",
	[Relevance.Unrelated]: "unrelated",
};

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
	/** Peer rows only: how the sender's published work relates to mine.
	 *
	 * This is a MARKER, never a sort key. The inbox is a queue: a
	 * message that arrived first is shown first, whatever the marker
	 * says. The marker tells the reader where to look, not what to read
	 * first. */
	relevance?: RelevanceMark;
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
 * still waiting", not "what happened".
 *
 * The relevance marker comes from the SENDER's published intent, looked up
 * among the live peers. A sender with no live registration, or one that
 * published no intent, gets no marker: the reader is told nothing it can
 * act on, and an absent marker is honest where a guess is not. */
export function peerInboxRows(
	snapshot: PeerInbox,
	peers?: readonly PublicPeer[],
	cwd?: string,
	selfPaths?: readonly string[],
): UnifiedInboxRow[] {
	const intents = new Map<string, { paths?: string[] }>();
	for (const peer of peers ?? []) intents.set(peer.instanceId, peer.intent ?? {});
	return snapshot.pending.rows.map((row) => {
		const intent = intents.get(row.from.instanceId);
		const mark = intent ? MARKS[peerRelevance(intent, cwd, process.platform, selfPaths)] : undefined;
		return {
			transport: "peer" as const,
			id: row.messageId,
			from: row.from.name,
			text: safePeerText(row.summary),
			at: row.createdAt,
			...(mark ? { relevance: mark } : {}),
		};
	});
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

/** Newest first, one row per line, transport named on every row.
 *
 * The ORDER is the queue's own: newest first, always. The relevance
 * marker rides on the row as a tag, so a reader can see which messages
 * touch their work without the queue reordering itself. A queue that
 * reordered by relevance would hide an older message behind a newer
 * one, and "what is waiting for me" is a time question. */
export function formatInboxRows(rows: readonly UnifiedInboxRow[]): string {
	if (rows.length === 0) return "Inbox is empty.";
	return [...rows]
		.sort((a, b) => b.at - a.at)
		.map((row) => {
			const mark = row.relevance ? ` [${row.relevance}]` : "";
			return row.transport === "peer"
				? `peer      ${stamp(row.at)}  from ${row.from}${mark}  ${oneLine(row.text)}`
				: `subagent  ${stamp(row.at)}  from ${row.from}  ${row.kind ?? "steer"}  ${oneLine(row.text)}`;
		})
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

/** The note that says why a waiting row waits. The latch wins over a busy
 * turn: a latched row waits for the resume, a busy row for the turn to end. */
function pendingHoldNote(row: { held: boolean; busy: boolean }): string {
	if (row.held) return " (held: latched, delivers on next turn or peer action=resume)";
	if (row.busy) return " (queued: receiver busy, delivers when its turn ends)";
	return "";
}

/** One readable block for `peer action="inbox"`: who am I, what is waiting,
 * and what arrived recently.
 *
 * The relevance marker rides on each waiting row, when the sender's
 * published intent answers the question. It never reorders anything:
 * the rows stay in the queue's own order. */
export function peerInboxText(
	inbox: PeerInbox,
	peers?: readonly PublicPeer[],
	cwd?: string,
	selfPaths?: readonly string[],
): string {
	const { self, pending, admission, recent } = inbox;
	const intents = new Map<string, { paths?: string[] }>();
	for (const peer of peers ?? []) intents.set(peer.instanceId, peer.intent ?? {});
	const lines: string[] = [
		`This session: ${self.name} [${self.ref}] ${self.phase} inbound=${self.inbound}${self.latched ? " latched" : ""}${self.shuttingDown ? " shutting-down" : ""}`,
		`Pending inbound: ${pending.count}${pending.count > pending.rows.length ? ` (showing ${pending.rows.length})` : ""}`,
	];
	for (const row of pending.rows) {
		const hold = pendingHoldNote(row);
		const intent = intents.get(row.from.instanceId);
		const mark = intent ? MARKS[peerRelevance(intent, cwd, process.platform, selfPaths)] : undefined;
		const tag = mark ? ` [${mark}]` : "";
		lines.push(`  ${row.messageId} from ${row.from.name} [${row.from.ref}]${tag} ${new Date(row.createdAt).toISOString()}${hold} ${pendingSummaryText(row.summary)}`);
		if (row.held || row.busy) lines.push(`    ${pendingBodyText(row.text)}`);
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
 * per-run subagent inboxes, which only the session's task list can find.
 *
 * `peers`, `cwd` and `selfPaths` are what make the relevance marker
 * possible: the marker needs each sender's published intent, and my own
 * working directory and files to compare it against. All are optional -
 * without them the inbox reads exactly as it did before. */
export function unifiedInboxAnswer(args: {
	snapshot: PeerInbox;
	filter: TransportFilter;
	inboxes?: ReadonlyArray<{ taskId: number; label?: string; dir: string | undefined }>;
	replayedNote: string;
	peers?: readonly PublicPeer[];
	cwd?: string;
	selfPaths?: readonly string[];
}): PeerReadAnswer {
	if (args.filter === "peer" || !args.inboxes) {
		return {
			text: `${args.replayedNote}${peerInboxText(args.snapshot, args.peers, args.cwd, args.selfPaths)}`,
			data: { inbox: args.snapshot },
		};
	}
	const rows = selectTransport(
		[...peerInboxRows(args.snapshot, args.peers, args.cwd, args.selfPaths), ...subagentInboxRows(args.inboxes)],
		args.filter,
	);
	return { text: `${args.replayedNote}${formatInboxRows(rows)}`, data: { inbox: args.snapshot, rows } };
}

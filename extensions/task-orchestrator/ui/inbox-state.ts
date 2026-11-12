import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CONTROL_KINDS, controlInboxClosed, listControlInbox, type ControlKind } from "../subagents/control-inbox.ts";

/**
 * Control-inbox state for the `/tasks` Details pane.
 *
 * Why this module exists: the overlay answers "what is happening to this
 * task", and a steered subagent is doing something the task row does not
 * say — it is being interrupted. The inbox directory already holds the
 * truth, so the pane reads it rather than keeping a second copy of the
 * state.
 *
 * What the pane shows and why:
 * - PENDING messages, with their text. A count alone cannot answer the
 *   question the reader actually has ("is the correction I sent the one
 *   that is queued?"), and the text is already on disk, so the strong
 *   version costs nothing extra.
 * - The DELIVERED count, so a reader can tell "never arrived" from
 *   "arrived and was applied".
 *
 * The COUNTS and the MESSAGES are separate outputs on purpose: the counts
 * are a one-line state ("2 pending · 5 delivered"), while the messages are
 * a list the pane lays out one per row. A single formatter that produced
 * both would force the pane to re-parse its own text to get the rows back.
 *
 * The pending scan and the rejected count come from `control-inbox.ts` —
 * the module that OWNS the inbox protocol — so the pane and the tool
 * actions cannot disagree about what is pending. Only the `consumed/`
 * count is read here, because the protocol module has no use for it.
 *
 * Deliberately NOT here: the SDK. This module touches the filesystem only,
 * so it stays out of the ADR-0004 seam budget. The overlay reaches it
 * through the existing `TaskBackend` seam.
 */

export type InboxMessageKind = ControlKind;

export type InboxMessage = {
	kind: InboxMessageKind;
	id: string;
	/** Escape-stripped body. The raw file content is untrusted log text. */
	message: string;
	timestamp: number;
};

export type InboxState = {
	/** True when the inbox directory holds a CLOSED marker. */
	closed: boolean;
	/** Requests waiting in a lane, oldest first. */
	pending: InboxMessage[];
	/** Requests the runner claimed and applied. */
	delivered: number;
	/** Requests the runner refused (bad payload, or the inbox was closed). */
	rejected: number;
};

const CLOSED_MARKER = "CLOSED";

function countFiles(dir: string): number {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter(
			(entry) => entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith("."),
		).length;
	} catch {
		return 0;
	}
}

/**
 * Read the control-inbox state for one run.
 *
 * Best-effort by construction: the protocol module's scan is already
 * guarded, and the `consumed/` count is guarded here, so a missing or
 * half-written inbox yields an empty state rather than throwing. The
 * overlay must never break because a directory was removed under it.
 *
 * `inboxDir` is undefined when the task has no inbox (a shell task, or a
 * subagent dispatched before the control channel existed).
 */
export function readInboxState(inboxDir: string | undefined): InboxState | undefined {
	if (!inboxDir) return undefined;
	if (!existsSync(inboxDir)) return undefined;

	const listed = listControlInbox(inboxDir);
	const pending: InboxMessage[] = listed.requests.map((request) => ({
		kind: request.kind,
		id: request.id,
		message: request.message,
		timestamp: request.timestamp,
	}));

	let delivered = 0;
	for (const kind of CONTROL_KINDS) {
		delivered += countFiles(join(inboxDir, "consumed", kind));
	}

	return {
		closed: controlInboxClosed(inboxDir),
		pending,
		delivered,
		rejected: listed.rejected.length,
	};
}

/**
 * The counts line of the Inbox section.
 *
 * Shape: `N pending · N delivered · N rejected · closed` — only the parts
 * that are true. The counts answer "how much of my message actually
 * landed?", which the pending messages themselves cannot: a reader who
 * sees two messages listed has no way to tell whether either was applied.
 *
 * Returns undefined when there is nothing to say — no inbox, or an inbox
 * with no pending, delivered, or rejected requests. The pane then renders
 * no section at all, because a section that says "nothing happened" is
 * noise.
 */
export function inboxCounts(state: InboxState | undefined): string | undefined {
	if (!state) return undefined;
	if (state.pending.length === 0 && state.delivered === 0 && state.rejected === 0) return undefined;

	const parts: string[] = [];
	if (state.pending.length > 0) parts.push(`${state.pending.length} pending`);
	if (state.delivered > 0) parts.push(`${state.delivered} delivered`);
	if (state.rejected > 0) parts.push(`${state.rejected} rejected`);
	if (state.closed) parts.push("closed");
	return parts.join(" · ");
}

/** A pending message as the section lays it out: its lane, and its text.
 *
 * The lane is what tells a reader when the message lands — a steer lands
 * now and interrupts, a follow-up lands when the run ends — so it is part
 * of the row, not decoration.
 *
 * The text is collapsed to one line: a message body with newlines in it
 * would otherwise take several rows per message and crowd the log out of
 * the pane. The full text stays where it already lives — the inbox file
 * and the agent's log. */
export type InboxMessageRow = {
	lane: string;
	text: string;
};

/** The pending messages, oldest first, ready for one row each. */
export function inboxPendingRows(state: InboxState | undefined): InboxMessageRow[] {
	if (!state) return [];
	return state.pending.map((message) => ({
		lane: message.kind,
		text: message.message.replace(/\s+/g, " ").trim(),
	}));
}

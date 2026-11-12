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
 * The one-line summary for the Details pane.
 *
 * Shape: `N pending · N delivered`, then each pending message's TEXT. The
 * text is what makes the row actionable — "1 pending" cannot tell a reader
 * whether the queued correction is the one they sent — but it is shown as a
 * RECOGNIZABLE PREVIEW, not in full.
 *
 * Why a preview: the Details pane shares its vertical budget with the log,
 * and the full text of two pending messages wrapped to six rows, pushing
 * the output the reader actually came for off-screen. A prefix is enough
 * to recognise a message ("is this the one I sent?"); the full text lives
 * where it already lives — the inbox file and the agent's log.
 *
 * Returns undefined when there is nothing to say — no inbox, or an inbox
 * with no pending, delivered, or rejected requests. The pane then renders
 * no row at all, because a row that says "nothing happened" is noise.
 */
export function inboxSummary(state: InboxState | undefined): string | undefined {
	if (!state) return undefined;
	if (state.pending.length === 0 && state.delivered === 0 && state.rejected === 0) return undefined;

	const parts: string[] = [];
	if (state.pending.length > 0) parts.push(`${state.pending.length} pending`);
	if (state.delivered > 0) parts.push(`${state.delivered} delivered`);
	if (state.rejected > 0) parts.push(`${state.rejected} rejected`);
	if (state.closed) parts.push("closed");

	// The pending messages' text, one per message, labelled by lane. The
	// label is what tells a reader which lane a message is in — "steer" and
	// "follow-up" mean different things about when it lands.
	for (const message of state.pending) {
		const text = message.message.replace(/\s+/g, " ").trim();
		parts.push(`${message.kind}: "${preview(text)}"`);
	}
	return parts.join(" · ");
}

/** How much of a pending message's text the row shows. Long enough to
 * recognise a message, short enough that two of them fit the pane. */
const PREVIEW_CHARS = 72;

function preview(text: string): string {
	return text.length <= PREVIEW_CHARS ? text : `${text.slice(0, PREVIEW_CHARS - 1).trimEnd()}…`;
}

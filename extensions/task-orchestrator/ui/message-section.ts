import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import type { PeerInbox } from "../peer/service.ts";
import { outboxRows, peerInboxRows } from "../peer/unified-inbox.ts";

/** Session-level message state: peer inbound still waiting on this session plus
 * the durable outbound rows. Both are session state; subagent steer lanes are
 * task state and stay in that task's Details pane. */
export interface PeerMessages {
	inbox?: PeerInbox;
	outbox?: readonly PeerOutboundRow[];
}

/** Rows per bucket: the section answers "is anything stuck", not "what was
 * said". History belongs in `peer action=inbox|outbox`. */
export const MESSAGE_BUCKET_ROWS = 2;

function clock(at: number): string {
	const date = new Date(at);
	return Number.isNaN(date.getTime()) ? "?" : date.toISOString().slice(11, 19);
}

/** Lines of the Messages section: one header, then a count and up to
 * MESSAGE_BUCKET_ROWS rows per direction. Empty buckets render nothing. */
export function messageSectionRows(messages: PeerMessages, listWidth: number, theme: Theme): string[] {
	const waiting = messages.inbox ? peerInboxRows(messages.inbox) : [];
	const outbound = messages.outbox ? outboxRows(messages.outbox) : [];
	if (waiting.length === 0 && outbound.length === 0) return [];
	const lines = [` ${theme.fg("accent", theme.bold("Messages"))}`];
	if (waiting.length > 0) {
		lines.push(` ${theme.fg("dim", `waiting (${waiting.length})`)}`);
		for (const row of waiting.slice(0, MESSAGE_BUCKET_ROWS)) {
			const who = truncateToWidth(row.from, 14);
			const text = truncateToWidth(row.text || "(no summary)", Math.max(8, listWidth - 32));
			lines.push(`  ${theme.fg("dim", clock(row.at))}  ${theme.fg("accent", who)}  ${text}`);
		}
	}
	if (outbound.length > 0) {
		lines.push(` ${theme.fg("dim", `outbox (${outbound.length})`)}`);
		for (const row of outbound.slice(0, MESSAGE_BUCKET_ROWS)) {
			const state = row.status === "dropped" ? theme.fg("error", row.status) : theme.fg("dim", row.status);
			const attempts = theme.fg("dim", `${row.attempts} attempt${row.attempts === 1 ? "" : "s"}`);
			const error = row.lastError ? ` ${theme.fg("dim", truncateToWidth(row.lastError, Math.max(8, listWidth - 32)))}` : "";
			lines.push(`  ${theme.fg("accent", row.target)}  ${state}  ${attempts}${error}`);
		}
	}
	return lines;
}
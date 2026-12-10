// peer-replay.ts
//
// Seam: pure. The "Replayed N pending peer message(s)" note and the
// best-effort flush that produces it.
//
// Why its own module: `peer/peer-params.ts` holds the parameter checks
// only, and `peer/peer-outbox.ts` owns the outbox itself. The replay
// note is neither, so it lives here with a small, testable surface.

import { cleanLine } from "./protocol.ts";

/** One row a flush replayed, reduced to what the note needs. */
export type FlushedPeerRow = { row: { id: string; state: string } };

/** How many replayed rows the note names before it summarizes the rest. */
const MAX_LISTED_ROWS = 5;

/**
 * The "Replayed N pending peer message(s)" prefix for a flush result, or
 * "" when nothing was replayed.
 *
 * The note is bounded: it is a summary of a sweep, not the sweep itself.
 * A dozen replayed rows would otherwise fill the caller's output budget
 * and push the answer the caller is owed - a refusal, or the action's
 * result - past the truncation point, so the refusal has to survive
 * without it.
 */
export function replayedPeerNote(replayed: readonly FlushedPeerRow[]): string {
	if (replayed.length === 0) return "";
	const listed = replayed.slice(0, MAX_LISTED_ROWS);
	const rest = replayed.length - listed.length;
	const rows = listed.map((entry) => `${entry.row.id} ${entry.row.state}`).join(", ");
	const more = rest > 0 ? `, and ${rest} more` : "";
	return `Replayed ${replayed.length} pending peer message(s): ${rows}${more}. `;
}

/**
 * Combine a refusal with the replay note. The refusal comes FIRST: the
 * answer is bounded by a character budget, and a long replay note ahead of
 * it would push the diagnosis past the cut. The replay is secondary
 * information; the refusal is why the call failed.
 */
export function refusalWithReplay(refusal: string, replayedNote: string): string {
	return replayedNote ? `${refusal} ${replayedNote}` : refusal;
}

/**
 * Replay due outbox rows before answering, best-effort: a flush failure
 * must not replace the answer the caller is owed (a refusal, or the
 * action's own result). It must not vanish either, so a failure is
 * reported in one bounded line ahead of that answer. Returns the note.
 */
export async function flushPeerOutboxBestEffort(
	flush: (requestedId?: string) => Promise<readonly FlushedPeerRow[]>,
	requestedId: string,
): Promise<string> {
	try {
		return replayedPeerNote(await flush(requestedId.trim() || undefined));
	} catch (error) {
		const detail = cleanLine(error instanceof Error ? error.message : String(error), 120);
		return `Peer outbox replay failed (${detail || "unknown error"}). `;
	}
}

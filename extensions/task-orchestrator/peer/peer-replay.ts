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

/**
 * The "Replayed N pending peer message(s)" prefix for a flush result, or
 * "" when nothing was replayed.
 */
export function replayedPeerNote(replayed: readonly FlushedPeerRow[]): string {
	if (replayed.length === 0) return "";
	return `Replayed ${replayed.length} pending peer message(s): ${replayed
		.map((entry) => `${entry.row.id} ${entry.row.state}`)
		.join(", ")}. `;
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

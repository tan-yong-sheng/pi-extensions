// peer-params.ts
//
// Seam: pure. The peer tool's parameter checks, kept out of index.ts so
// they are testable without a live peer service.
//
// Only the parameter checks live here (spec story 26). The action
// dispatch, the outbox and the service calls stay in the tool body, which
// keeps the SDK wiring in index.ts and the decisions here.

import { TARGET_FORMS } from "./refusal-text.ts";

/** The peer tool's action names. */
export type PeerAction = (typeof PEER_ACTIONS)[number];

/**
 * The peer tool's parameters, as the checks need to see them.
 */
export type PeerParams = {
	action: string;
	target?: string;
	message?: string;
	id?: string;
};

/** The actions the peer tool accepts. */
export const PEER_ACTIONS = ["send", "peers", "outbox", "inbox", "retry", "cancel", "resume"] as const;

/**
 * The refusal for a peer call whose parameters are incomplete or whose
 * action is unknown, or undefined when they are fine.
 *
 * A missing target repeats the accepted forms, so one refusal teaches the
 * grammar (story 22). A missing message or id names the parameter. An
 * unknown action names the action and the accepted actions (story 24).
 */
export function peerParamRefusal(params: PeerParams): string | undefined {
	if (!(PEER_ACTIONS as readonly string[]).includes(params.action)) {
		return `unknown action "${params.action}". Accepted actions: ${PEER_ACTIONS.join(", ")}`;
	}
	if (params.action === "send") {
		if (!params.target?.trim()) return `send requires target. ${TARGET_FORMS}`;
		if (!params.message) return "send requires message";
	}
	if ((params.action === "retry" || params.action === "cancel") && !params.id?.trim()) {
		return `${params.action} requires id`;
	}
	return undefined;
}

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
 * action's own result). Returns the replay note, or "" on failure.
 */
export async function flushPeerOutboxBestEffort(
	flush: (requestedId?: string) => Promise<readonly FlushedPeerRow[]>,
	requestedId: string,
): Promise<string> {
	try {
		return replayedPeerNote(await flush(requestedId.trim() || undefined));
	} catch {
		return "";
	}
}

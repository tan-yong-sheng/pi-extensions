// peer-params.ts
//
// Seam: pure. The peer tool's parameter checks, kept out of index.ts so
// they are testable without a live peer service.
//
// Only the parameter checks live here (spec story 26). The action
// dispatch, the outbox and the service calls stay in the tool body, which
// keeps the SDK wiring in index.ts and the decisions here. The replay
// note for a flushed outbox lives in peer/peer-replay.ts.

import { TARGET_FORMS } from "./refusal-text.ts";
import { cleanLine } from "./protocol.ts";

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
		// The action is caller-supplied text echoed into a refusal that
		// other tooling renders, so it is bounded and stripped of control
		// characters first: a newline in an action must not forge a second
		// line of output.
		return `unknown action "${cleanLine(params.action, 120)}". Accepted actions: ${PEER_ACTIONS.join(", ")}`;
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

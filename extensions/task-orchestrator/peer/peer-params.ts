// peer-params.ts
//
// Seam: pure. The peer tool's parameter checks, kept out of index.ts so
// they are testable without a live peer service.
//
// Only the missing-parameter checks live here (spec story 26). The action
// dispatch, the outbox and the service calls stay in the tool body, which
// keeps the SDK wiring in index.ts and the decisions here.

import { TARGET_FORMS } from "./refusal-text.ts";

/** The peer tool's parameters, as the checks need to see them. */
export type PeerParams = {
	action: string;
	target?: string;
	message?: string;
	id?: string;
};

/**
 * The refusal for a peer call whose parameters are incomplete, or
 * undefined when they are fine.
 *
 * A missing target repeats the accepted forms, so one refusal teaches the
 * grammar (story 22). A missing message or id names the parameter.
 */
export function peerParamRefusal(params: PeerParams): string | undefined {
	if (params.action === "send") {
		if (!params.target?.trim()) return `send requires target. ${TARGET_FORMS}`;
		if (!params.message) return "send requires message";
	}
	if ((params.action === "retry" || params.action === "cancel") && !params.id?.trim()) {
		return `${params.action} requires id`;
	}
	return undefined;
}

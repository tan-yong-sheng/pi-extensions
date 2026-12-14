// peer-lifecycle.ts
//
// The peer handlers that need the session lifecycle (ADR-0016).
//
// Seam: SDK-free. The module owns what a lifecycle event means for the
// peer registration; `index.ts` owns the Pi subscription and passes the
// session context in. The SDK seam is `index.ts` alone
// (CODING_STANDARDS.md), and a type-only import counts as a touch.
//
// The lifecycle detail therefore does not spread across the extension's
// entry point: `index.ts` registers the handler this module builds.

import { renamePeer } from "./peer-rename.ts";
import type { PeerService } from "./service.ts";

/** The part of the Pi session context this module reads.
 *
 * Structural, not the SDK type: the module stays outside the SDK seam
 * while still taking the live session name from the host. */
export type PeerSessionContext = {
	sessionManager?: {
		getSessionName(): string | undefined;
	};
};

/** The handlers the peer lifecycle needs. */
export type PeerLifecycleHandlers = {
	/** The user renamed this session (or cleared its name). */
	sessionInfoChanged: (event: unknown, ctx: PeerSessionContext) => void;
};

/**
 * Build the lifecycle handlers.
 *
 * `getService` returns the peer service, or undefined before it starts:
 * there is nothing to republish yet, and the next registration write
 * carries the name the user chose.
 */
export function createPeerLifecycleHandlers(options: {
	getService: () => PeerService | null | undefined;
}): PeerLifecycleHandlers {
	return {
		sessionInfoChanged: (_event, ctx) => {
			// The current session name is the authority, not the event
			// payload: the SDK reports the name it holds, and an absent
			// name is a cleared one, while an unrelated session-info
			// change carries no name at all.
			const name = ctx.sessionManager?.getSessionName();
			renamePeer(options.getService(), name);
		},
	};
}

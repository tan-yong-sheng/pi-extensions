// peer-lifecycle.ts
//
// The peer handlers that need the session lifecycle (ADR-0016).
//
// Seam: SDK-free (CODING_STANDARDS.md). The module owns what a lifecycle
// event means for the peer registration; `index.ts` owns the Pi
// subscription and passes the session context in.

import { renamePeer } from "./peer-rename.ts";
import type { PeerService } from "./service.ts";

/** The part of the Pi session context this module reads.
 *
 * Structural, not the SDK type: the module stays outside the SDK seam
 * while still taking the live session name from the host. */
export type PeerSessionContext = {
	sessionManager?: {
		getSessionName(): string | undefined;
		getSessionId?: () => string;
	};
};

/** The handlers the peer lifecycle needs. */
export type PeerLifecycleHandlers = {
	/** The user renamed this session (or cleared its name). Returns
	 * whether the registration was republished: an unrelated session-info
	 * change leaves it alone, and the caller has nothing to redraw. */
	sessionInfoChanged: (event: unknown, ctx: PeerSessionContext) => boolean;
	/** The name the session already publishes. */
	seed(name: string | undefined): void;
};

/**
 * Build the lifecycle handlers.
 *
 * `getService` returns the peer service, or undefined before it starts:
 * there is nothing to republish yet.
 */
export function createPeerLifecycleHandlers(options: {
	getService: () => PeerService | null | undefined;
}): PeerLifecycleHandlers {
	// The name the registration last carried: an unchanged name is not
	// republished, because the rename rewrites the registration file. The
	// cache belongs to one session, so a replaced service starts a new one.
	let publishedName: string | undefined;
	let published = false;
	let cacheService: PeerService | null | undefined;
	return {
		seed(name: string | undefined) {
			// The registration already carries this name.
			published = true;
			publishedName = name;
			cacheService = options.getService();
		},
		sessionInfoChanged: (_event, ctx) => {
			const service = options.getService();
			if (service !== cacheService) {
				// The service was replaced: the cached name is stale.
				published = false;
				publishedName = undefined;
				cacheService = service;
			}
			// Before the service starts there is nothing to republish.
			if (!service) return false;
			// Without the session manager there is no authority to read,
			// so there is nothing to republish. An absent manager is not
			// a cleared name: a cleared name is one the manager reports.
			if (!ctx.sessionManager) return false;
			// The event belongs to the session it was raised for. During
			// `/new` the new service is assigned before the old one stops,
			// so an event for the old session must not rename the new one.
			// The registry's own session id is the authority, not the
			// registration: the registration is null until the service
			// starts, and the replacement service is assigned before it
			// starts.
			const owner = ctx.sessionManager.getSessionId?.();
			const selfId = service.registry?.self?.id;
			if (owner && selfId && owner !== selfId) return false;
			// The session manager is the authority, not the event
			// payload: an absent name is a cleared one. `null` and
			// `undefined` both mean "no name", so they are coalesced
			// before the comparison: the seeded value is undefined, and
			// a null would never match it, so every unrelated
			// session-info change would be handled as a clear.
			const name = ctx.sessionManager.getSessionName() ?? undefined;
			if (published && name === publishedName) return false;
			renamePeer(service, name);
			published = true;
			publishedName = name;
			return true;
		},
	};
}

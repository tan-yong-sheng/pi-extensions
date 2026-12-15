// peer-lifecycle.ts
//
// The peer handlers that need the session lifecycle (ADR-0016, ADR-0017).
//
// Seam: SDK-free (CODING_STANDARDS.md). The module owns what a lifecycle
// event means for the peer registration: the intent (what this session
// is working on) and the name (the one the user chose after the session
// started). `index.ts` owns the Pi subscription and passes the session
// context in.

import { createIntentWiring } from "./intent-wiring.ts";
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
	/** A tool ran. The paths it touched are this session's work.
	 *
	 * The path is taken from `tool_result`, not from `tool_call`: a call
	 * that never ran - blocked by a guard, refused by validation - names
	 * no file the session touched, and naming it would tell a peer the
	 * session was working on a file it never opened. A call that failed
	 * did no work either: a refused write left the file alone, so it
	 * names no work. */
	toolResult: (toolName: string, input: unknown, isError: boolean) => void;
	/** A message ended. The assistant's message carries the label. */
	messageEnd: (message: unknown) => void;
	/** A turn started. The last turn's label is over. */
	agentStart: () => void;
	/** A turn settled. The intent for that turn is published. An aborted
	 * turn keeps no intent: its cut-off label is retracted, and the
	 * peer gets back what it showed before the turn. When the session
	 * published nothing before the aborted turn, there is nothing to
	 * put back, so the peer's intent is cleared instead. The files the
	 * cut-off turn's tools touched stay: those tools ran, so the work
	 * they did is this session's work, and the window moves to them. */
	agentSettled: (aborted: boolean) => void;
	/** The session was replaced. The old session's work is over: the
	 * paths the previous session touched are not this session's work.
	 *
	 * `ctx` carries the directory the SDK runs the session in, which is
	 * not necessarily the process's directory. */
	sessionStart: (ctx?: { cwd?: string }) => void;
};

/**
 * Build the lifecycle handlers.
 *
 * `getService` returns the peer service, or undefined before it starts:
 * there is nothing to republish yet. The intent still tracks the turn, so
 * it is ready when the service comes up. `cwd` is the session's working
 * directory, the base every relative path is resolved against.
 *
 * The session's working directory is not necessarily the process's: the
 * SDK can run a session against a directory other than the one the
 * extension was loaded in. `sessionStart` takes the directory the SDK
 * reports and resolves paths against that, so the path the intent names
 * is the path the tool wrote.
 */
export function createPeerLifecycleHandlers(options: {
	getService: () => PeerService | null | undefined;
	cwd: () => string;
}): PeerLifecycleHandlers {
	// The name the registration last carried: an unchanged name is not
	// republished, because the rename rewrites the registration file. The
	// cache belongs to one session, so a replaced service starts a new one.
	let publishedName: string | undefined;
	let published = false;
	let cacheService: PeerService | null | undefined;
	// The directory the session runs in, as the SDK reports it. Until the
	// SDK says otherwise, the process's directory is the best guess.
	let sessionCwd: string | undefined;

	const intent = createIntentWiring({
		getService: () => options.getService() ?? undefined,
		cwd: () => sessionCwd ?? options.cwd(),
	});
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
			// Without a service there is nothing to republish.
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
		toolResult: (toolName, input, isError) => intent.onToolResult(toolName, input, isError),
		messageEnd: (message) => intent.onMessageEnd(message),
		agentStart: () => intent.onAgentStart(),
		agentSettled: (aborted) => intent.onAgentSettled(aborted),
		sessionStart: (ctx) => {
			// The SDK's directory is the one the session's tools resolve
			// their relative paths against, so it is the one the intent's
			// paths must be resolved against too.
			//
			// A session that reports no directory gets the process
			// directory, not the previous session's directory: a
			// replacement is a new session, and resolving its relative
			// paths against the old session's directory would name files
			// the new session never touched.
			sessionCwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : undefined;
			intent.onSessionStart();
		},
	};
}

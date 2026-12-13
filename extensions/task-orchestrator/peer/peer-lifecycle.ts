// peer-lifecycle.ts
//
// The peer handlers that need the session lifecycle (ADR-0016, ADR-0017).
//
// Seam: SDK-free. The module owns what a lifecycle event means for the
// peer registration: the intent (what this session is working on) and
// the name (the one the user chose after the session started).
// `index.ts` owns the Pi subscription and passes the session context
// in. The SDK seam is `index.ts` alone (CODING_STANDARDS.md), and a
// type-only import counts as a touch.
//
// The lifecycle detail therefore does not spread across the extension's
// entry point: `index.ts` registers the handlers this module builds.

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
	};
};

/** The handlers the peer lifecycle needs. */
export type PeerLifecycleHandlers = {
	/** The user renamed this session (or cleared its name). */
	sessionInfoChanged: (event: unknown, ctx: PeerSessionContext) => void;
	/** A tool ran. The paths it touched are this session's work. */
	toolCall: (toolName: string, input: unknown) => void;
	/** A message ended. The assistant's message carries the label. */
	messageEnd: (message: unknown) => void;
	/** A turn started. The last turn's label is over. */
	agentStart: () => void;
	/** A turn settled. The intent for that turn is published. */
	agentSettled: () => void;
	/** The session was replaced. The old session's work is over. */
	sessionStart: () => void;
};

/**
 * Build the lifecycle handlers.
 *
 * `getService` returns the peer service, or undefined before it starts:
 * the intent still tracks the turn, so it is ready when the service comes
 * up. `cwd` is the session's working directory, the base every relative
 * path is resolved against.
 */
export function createPeerLifecycleHandlers(options: {
	getService: () => PeerService | null | undefined;
	cwd: () => string;
}): PeerLifecycleHandlers {
	const intent = createIntentWiring({
		getService: () => options.getService() ?? undefined,
		cwd: options.cwd,
	});

	return {
		sessionInfoChanged: (_event, ctx) => {
			// The current session name is the authority, not the event
			// payload: the SDK reports the name it holds, and an absent
			// name is a cleared one, while an unrelated session-info
			// change carries no name at all.
			const name = ctx.sessionManager?.getSessionName();
			renamePeer(options.getService(), name);
		},
		toolCall: (toolName, input) => intent.onToolCall(toolName, input),
		messageEnd: (message) => intent.onMessageEnd(message),
		agentStart: () => intent.onAgentStart(),
		agentSettled: () => intent.onAgentSettled(),
		sessionStart: () => intent.onSessionStart(),
	};
}

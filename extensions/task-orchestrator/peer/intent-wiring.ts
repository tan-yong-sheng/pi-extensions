// intent-wiring.ts
//
// The session lifecycle wiring for the peer intent (ADR-0016).
//
// Seam: the module owns the state a turn accumulates - the files the
// tools touched and the assistant's last message - and decides when an
// intent is published. The peer service is reached through the one
// function the caller passes in, so nothing here talks to the wire.

import { turnIntent } from "./intent.ts";
import { toolPath } from "./collision-hook.ts";
import type { PeerService } from "./service.ts";

/** How many paths one turn may collect before the rest are dropped. */
const MAX_TURN_PATHS = 20;

/** The tools whose target path is worth naming. A `bash` command is not:
 * the path a command touches is not knowable from the call, and the
 * command itself never crosses (ADR-0013). */
const PATH_TOOLS = new Set(["read", "write", "edit"]);

export type IntentWiring = {
	/** `tool_call`: remember the file the tool touched. */
	onToolCall(toolName: string, input: unknown): void;
	/** `message_end`: remember the assistant's message for the label. */
	onMessageEnd(message: unknown): void;
	/** `agent_start`: a new turn starts; the last one is over. */
	onAgentStart(): void;
	/** `agent_settled`: publish the intent for the turn that just ended. */
	onAgentSettled(): void;
};

/**
 * Build the wiring. `getService` returns the peer service, or undefined
 * before it starts: the wiring still tracks the turn, so the intent is
 * ready when the service comes up.
 */
export function createIntentWiring(options: {
	getService: () => PeerService | undefined;
	cwd: () => string;
}): IntentWiring {
	let turnPaths: string[] = [];
	let lastMessage: unknown = null;

	const publish = (label: string, paths: readonly string[]): void => {
		options.getService()?.setIntent({ label, paths: [...paths], at: Date.now() });
	};

	return {
		onToolCall(toolName, input) {
			if (!PATH_TOOLS.has(toolName)) return;
			const path = toolPath(input);
			if (!path || turnPaths.length >= MAX_TURN_PATHS) return;
			turnPaths.push(path);
			// Publish now: a peer should see which files this session is
			// working on while the turn is still running, not only once
			// it settles.
			publish("working", turnPaths);
		},
		onMessageEnd(message) {
			lastMessage = message;
		},
		onAgentStart() {
			lastMessage = null;
		},
		onAgentSettled() {
			const intent = turnIntent(lastMessage, turnPaths, Date.now(), options.cwd());
			turnPaths = [];
			lastMessage = null;
			// A turn that said nothing leaves the last intent standing: the
			// session is still doing that work.
			if (!intent) return;
			options.getService()?.setIntent(intent);
		},
	};
}

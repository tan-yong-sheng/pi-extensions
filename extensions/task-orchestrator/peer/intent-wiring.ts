// intent-wiring.ts
//
// The session lifecycle wiring for the peer intent (ADR-0017).
//
// Seam: the module owns the state a turn accumulates - the files the
// tools touched and the assistant's last message - and decides when an
// intent is published. The peer service is reached through the one
// function the caller passes in, so nothing here talks to the wire.

import { turnIntent } from "./intent.ts";
import { assistantStatus } from "./assistant-status.ts";
import { toolPath } from "./collision-hook.ts";
import { resolve } from "node:path";
import type { PeerService } from "./service.ts";

/** The tools whose target path is worth naming. A `bash` command is not:
 * the path a command touches is not knowable from the call, and the
 * command itself never crosses (ADR-0013). */
const PATH_TOOLS = new Set(["read", "write", "edit"]);

/** How many distinct paths the session keeps. The intent carries at most
 * five of them (ADR-0017), but the session keeps a longer window, so a
 * turn that says nothing does not drop the files the session was working
 * on. */
const MAX_SESSION_PATHS = 20;

export type IntentWiring = {
	/** `tool_call`: remember the file the tool touched. */
	onToolCall(toolName: string, input: unknown): void;
	/** `message_end`: remember the assistant's message for the label. */
	onMessageEnd(message: unknown): void;
	/** `agent_start`: a new turn starts; the last one is over. */
	onAgentStart(): void;
	/** `agent_settled`: publish the intent for the turn that just ended. */
	onAgentSettled(): void;
	/** `session_start`: a new session replaces the old one; nothing the
	 * previous session touched carries over. */
	onSessionStart(): void;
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
	// The label the peer shows while the turn runs. It is kept separately
	// from the message: a live update must not lose the label the previous
	// publication carried, or the peer would see the work disappear until
	// the turn settles.
	let liveLabel: string | undefined;
	// The intent of a turn that settled before the peer service was up.
	// It waits here, and the first publication after the service comes up
	// carries it, so the work is not lost.
	let pending: { label: string; paths: string[]; at: number } | undefined;

	const publish = (label: string, paths: readonly string[]): void => {
		liveLabel = label;
		// The newest paths come first. The intent carries at most five
		// (ADR-0017), and the paths are published oldest-first, so a
		// long-running session would have the file it is working on now
		// cut in favour of the ones it touched twenty turns ago.
		const intent = { label, paths: [...paths].reverse(), at: Date.now() };
		const service = options.getService();
		if (!service) {
			// The service is not up yet: the intent waits, and the first
			// publication after it comes up carries it.
			pending = intent;
			return;
		}
		pending = undefined;
		service.setIntent(intent);
	};

	/** Publish the intent that waited for the service, if any. */
	const flushPending = (): void => {
		const intent = pending;
		if (!intent) return;
		const service = options.getService();
		if (!service) return;
		pending = undefined;
		service.setIntent(intent);
	};

	return {
		onToolCall(toolName, input) {
			if (!PATH_TOOLS.has(toolName)) return;
			const raw = toolPath(input);
			if (!raw) return;
			// The path is canonical before the budget is applied: the same
			// file spelled two ways (relative, absolute, with a dot
			// segment) is one file, and twenty spellings of it must not
			// crowd out the files the session moves to afterwards.
			const path = resolve(options.cwd(), raw);
			// The budget counts distinct files. A file read five times is
			// one file. The check comes before the eviction: a repeat of a
			// file the session already knows must not make room by
			// dropping another one.
			if (turnPaths.includes(path)) {
				// The file is already known, but the turn may have a
				// label now, and the peer should see it.
				if (liveLabel) publish(liveLabel, turnPaths);
				else flushPending();
				return;
			}
			if (turnPaths.length >= MAX_SESSION_PATHS) {
				// The window is rolling: the oldest path makes room for
				// the newest, so later work does not disappear after
				// consecutive turns that said nothing.
				turnPaths = turnPaths.slice(turnPaths.length - MAX_SESSION_PATHS + 1);
			}
			turnPaths.push(path);
			// Publish now: a peer should see which files this session is
			// working on while the turn is still running, not only once
			// it settles.
			//
			// Only with a label the peer already knows. A placeholder
			// would overwrite the peer's durable intent with a word that
			// says nothing, and an aborted turn would leave that
			// placeholder behind. Without a label the paths wait for the
			// turn to settle, and the previous intent stands.
			if (!liveLabel) {
				flushPending();
				return;
			}
			publish(liveLabel, turnPaths);
		},
		onMessageEnd(message) {
			// Only an assistant message carries a label. A tool result
			// arrives on the same event, and taking it would replace the
			// assistant's own description of the work with nothing.
			const label = assistantStatus(message);
			if (!label) return;
			lastMessage = message;
			// The label is known before the turn settles, so a live update
			// can carry it instead of a placeholder.
			liveLabel = label;
			flushPending();
		},
		onAgentStart() {
			lastMessage = null;
			// The label belongs to the turn that is over: the next turn
			// has not said anything yet, so a live update in it has no
			// label to publish.
			liveLabel = undefined;
			flushPending();
		},
		onSessionStart() {
			// A session replacement starts a new session, and the paths the
			// previous one touched are not this session's work.
			turnPaths = [];
			lastMessage = null;
			liveLabel = undefined;
			// The pending intent belongs to the session that is over. It
			// must not reach the new session's registration.
			pending = undefined;
		},
		onAgentSettled() {
			const intent = turnIntent(lastMessage, turnPaths, Date.now(), options.cwd());
			// A turn that said nothing leaves the last intent standing: the
			// session is still doing that work. The paths it touched stay
			// too: they are the recent work, and the next intent lists
			// them (ADR-0017's rolling window).
			if (!intent) {
				// The turn said nothing, but the files it touched are
				// still this session's work. They stay in the turn's
				// paths, so the next intent that does carry a label lists
				// them (ADR-0017's rolling window).
				flushPending();
				return;
			}
			// The service is not up yet: the turn's intent is kept, so the
			// first publication after it comes up still carries the work
			// this session was doing.
			if (!options.getService()) {
				pending = { label: intent.label, paths: [...turnPaths].reverse(), at: intent.at };
				return;
			}
			publish(intent.label, turnPaths);
			turnPaths = [];
			lastMessage = null;
			liveLabel = intent.label;
		},
	};
}

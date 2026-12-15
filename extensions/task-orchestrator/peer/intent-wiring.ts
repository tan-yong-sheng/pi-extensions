// intent-wiring.ts
//
// The session lifecycle wiring for the peer intent (ADR-0017).
//
// Seam: the module owns the state a turn accumulates - the files the
// tools touched and the assistant's last message - and decides when an
// intent is published. The peer service is reached through the one
// function the caller passes in, so nothing here talks to the wire.

import { turnIntent, pathKey, cleanPath } from "./intent.ts";
import { assistantStatus } from "./assistant-status.ts";
import { toolPath } from "./collision-hook.ts";
import { isDeniedPath } from "./denied-path.ts";
import { resolveToolPath } from "./tool-path.ts";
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
	/** `tool_result`: remember the file a tool actually touched. A call
	 * that never ran - blocked by a guard, refused by validation, cut
	 * short by the output-token limit - names no file the session
	 * worked on, so it names no file here either. */
	onToolResult(toolName: string, input: unknown, isError: boolean): void;
	/** `message_end`: remember the assistant's message for the label. */
	onMessageEnd(message: unknown): void;
	/** `agent_start`: a new turn starts; the last one is over. */
	onAgentStart(): void;
	/** `agent_settled`: publish the intent for the turn that just ended.
	 * An aborted turn published none: its message was cut off mid-work. */
	onAgentSettled(aborted: boolean): void;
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
	//
	// The turn it came from is remembered: an aborted turn must not leave
	// its own intent waiting, while an earlier turn's intent is real work.
	let pending: { label: string; paths: string[]; at: number; turn: number } | undefined;
	// The turn counter: each turn that starts gets a number.
	let turn = 0;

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
			pending = { ...intent, turn };
			return;
		}
		pending = undefined;
		service.setIntent(intent);
	};

	/** Publish the paths a turn touched without a new label. The store
	 * keeps the label the peer already shows and moves only the paths
	 * forward (ADR-0017), so an empty label is not an empty intent: the
	 * window moves and the peer still reads the work it already knew
	 * about. */
	const publishPaths = (paths: readonly string[]): void => {
		// The label the intent that waits here already carries is kept: an
		// empty label would replace it with an intent that publishes
		// nothing once the service is up, and the work it named would be
		// lost.
		const intent = { label: pending?.label ?? "", paths: [...paths].reverse(), at: Date.now() };
		const service = options.getService();
		if (!service) {
			pending = { ...intent, turn };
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
		onToolResult(toolName, input, isError) {
			if (!PATH_TOOLS.has(toolName)) return;
			// A call that failed did not do the work: a refused write
			// never changed the file, so the session is not working on
			// it. The path of a failed call names no work.
			if (isError) return;
			const raw = toolPath(input);
			if (!raw) return;
			// The path is canonical before the budget is applied: the same
			// file spelled two ways (relative, absolute, with a dot
			// segment) is one file, and twenty spellings of it must not
			// crowd out the files the session moves to afterwards.
			//
			// It is resolved the way the SDK's file tools resolve it, so
			// the path named here is the path the tool wrote (ADR-0017).
			// A spelling the SDK rewrites - `@a.ts`, `~/a.ts` - names one
			// file, not two.
			const path = resolveToolPath(raw, options.cwd());
			// A spelling that names no path at all: the SDK's own tool
			// would throw on it, so it names no work.
			if (!path) return;
			// A path that cannot be published never enters the window.
			// A path the reader would drop would otherwise take a slot
			// and push a real file out of the window.
			if (cleanPath(path) === undefined) return;
			// A denied path never enters the window either. The filter
			// runs again at the write boundary, but a denied path here
			// would take a slot and push a real file out of the window
			// before it is ever dropped.
			if (isDeniedPath(path)) return;
			// The budget counts distinct files. A file read five times is
			// one file. The identity is the platform-aware one, so two
			// case variants of one file on macOS or Windows take one
			// slot between them, not two.
			//
			// The check comes before the eviction: a repeat of a file the
			// session already knows must not make room by dropping
			// another one.
			const repeatIndex = turnPaths.findIndex((known) => pathKey(known) === pathKey(path));
			if (repeatIndex !== -1) {
				// The file is already known, but the turn may have a
				// label now, and the peer should see it. It is also the
				// newest work: a repeat moves to the end of the window, so
				// the files the peer sees are the ones the session has
				// in hand, not the ones it left behind.
				turnPaths.splice(repeatIndex, 1);
				turnPaths.push(path);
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
			turn += 1;
			lastMessage = null;
			// The label belongs to the turn that is over: the next turn
			// has not said anything yet, so a live update in it has no
			// label to publish.
			liveLabel = undefined;
			flushPending();
			// The store remembers what the peer sees now, so a turn that
			// is cut off can put the label back.
			options.getService()?.beginIntentTurn();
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
		onAgentSettled(aborted) {
			if (aborted) {
				// An aborted turn is not a turn that settled. Its message
				// was cut off mid-work, so it names no intent: the peer
				// must not read it as this session's description of its
				// work (ADR-0017).
				//
				// The live publication already sent the cut-off label, so
				// the peer must be put right: the store puts the label
				// back that the peer saw before this turn.
				//
				// The files the turn touched stay in the window: those
				// tools ran, so the work they did is this session's work.
				options.getService()?.abortIntent();
				// A waiting intent goes only when it is this turn's own:
				// an earlier turn's intent is real work and stays.
				if (pending?.turn === turn) {
					pending = undefined;
				}
				lastMessage = null;
				liveLabel = undefined;
				return;
			}
			const intent = turnIntent(lastMessage, turnPaths, Date.now(), options.cwd());
			// A turn that said nothing leaves the last intent standing: the
			// session is still doing that work. Its files are still this
			// session's work too, so they join the window now rather than
			// waiting for a later turn to say something (ADR-0017).
			if (!intent) {
				// The turn said nothing, but the files it touched are
				// still this session's work, so they join the window now
				// rather than waiting for a later turn to say something
				// (ADR-0017). The window keeps them: the session is
				// still working on those files.
				if (turnPaths.length > 0) {
					publishPaths(turnPaths);
				} else {
					flushPending();
				}
				return;
			}
			// The service is not up yet: the turn's intent is kept, so the
			// first publication after it comes up still carries the work
			// this session was doing.
			if (!options.getService()) {
				pending = { label: intent.label, paths: [...turnPaths].reverse(), at: intent.at, turn };
				return;
			}
			publish(intent.label, turnPaths);
			turnPaths = [];
			lastMessage = null;
			liveLabel = intent.label;
		},
	};
}

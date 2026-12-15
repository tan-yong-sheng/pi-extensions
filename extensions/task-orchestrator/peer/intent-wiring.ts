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

/** An intent that is waiting for the peer service to come up. */
type PendingIntent = {
	label: string;
	paths: string[];
	at: number;
	/** The turn the intent belongs to. */
	turn: number;
};

/** A retraction that waited for the peer service to come up. */
type PendingAbort = {
	/** The turn that was cut off. */
	turn: number;
	/** The files the cut-off turn's own tools touched. */
	paths: string[];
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
	// The files this turn's own tools touched. The session window above
	// spans turns; this one does not. The store cannot guess the aborted
	// turn's files from the published intent, because a turn that said
	// nothing published no paths (ADR-0017).
	let turnOwnPaths: string[] = [];
	let lastMessage: unknown = null;
	// The label the peer shows while the turn runs. It is kept separately
	// from the message: a live update must not lose the label the previous
	// publication carried, or the peer would see the work disappear until
	// the turn settles.
	let liveLabel: string | undefined;
	// The intents of the turns that settled before the peer service was
	// up. They wait here, and the first publication after the service
	// comes up carries them, so the work is not lost.
	//
	// There is one entry per turn, not one slot for the session: a live
	// update in a later turn must not overwrite an earlier turn's work,
	// and an aborted turn must not take an earlier turn's entry with it.
	const pending = new Map<number, PendingIntent>();
	// The aborts that waited for the service. A turn that was cut off
	// while the peer service was down still has to be retracted: the
	// cut-off label reached the peer through the live publication, and
	// without the retraction it stays there as this session's
	// description of its work.
	//
	// The abort waits for its own turn like an intent does, and it goes
	// before the intents of the turns around it: a retraction puts the
	// peer back where it was, and the work that came before it must not
	// be published on top of the label that is being taken back.
	const pendingAborts = new Map<number, PendingAbort>();
	// The turn counter: each turn that starts gets a number.
	let turn = 0;

	/** Apply the queued work that came before `before`, in turn order.
	 *
	 * The queued intents and the queued retractions are one queue: they
	 * are interleaved by the turn they belong to, so a retraction from
	 * an earlier turn reaches the peer before the work of a later turn.
	 * Applying only the intents would leave the retraction behind, and
	 * the peer would read the later turn's work on top of the state the
	 * retraction restored.
	 *
	 * A turn that both published and was cut off leaves its intent and
	 * its retraction on the same turn: the intent goes first, because
	 * the retraction undoes it. The sort is stable and the intents come
	 * first in the list, so that order holds. */
	const flushBefore = (before: number): void => {
		const service = options.getService();
		if (!service) return;
		const steps = [
			...[...pending.values()]
				.filter((waiting) => waiting.turn < before)
				.map((entry) => ({ kind: "intent" as const, turn: entry.turn, entry })),
			...[...pendingAborts.values()]
				.filter((abort) => abort.turn < before)
				.map((abort) => ({ kind: "abort" as const, turn: abort.turn, abort })),
		].sort((a, b) => a.turn - b.turn);
		for (const step of steps) {
			if (step.kind === "intent") {
				pending.delete(step.entry.turn);
				service.setIntent(
					{ label: step.entry.label, paths: step.entry.paths, at: step.entry.at },
					step.entry.turn,
				);
				continue;
			}
			pendingAborts.delete(step.abort.turn);
			service.abortIntent(step.abort.turn, step.abort.paths);
		}
	};

	/** Hand one turn's intent to the peer service, older work first.
	 *
	 * Without a service the intent waits for its own turn. With one, the
	 * older turns whose work never reached the peer go first: that work
	 * came before this turn's, and the peer must not lose it. */
	const deliver = (entry: PendingIntent): void => {
		const service = options.getService();
		if (!service) {
			pending.set(entry.turn, entry);
			return;
		}
		// Everything queued from an earlier turn goes first, retractions
		// included. A retraction that waited for the service must not
		// arrive after this turn's intent: it would move the older
		// files to the front of the window after the peer already read
		// this turn's work.
		flushBefore(entry.turn);
		pending.delete(entry.turn);
		service.setIntent({ label: entry.label, paths: entry.paths, at: entry.at }, entry.turn);
	};

	const publish = (label: string, paths: readonly string[]): void => {
		liveLabel = label;
		// The newest paths come first. The intent carries at most five
		// (ADR-0017), and the paths are published oldest-first, so a
		// long-running session would have the file it is working on now
		// cut in favour of the ones it touched twenty turns ago.
		deliver({ label, paths: [...paths].reverse(), at: Date.now(), turn });
	};

	/** Publish the paths a turn touched without a new label. The store
	 * keeps the label the peer already shows and moves only the paths
	 * forward (ADR-0017), so an empty label is not an empty intent: the
	 * window moves and the peer still reads the work it already knew
	 * about. */
	const publishPaths = (paths: readonly string[]): void => {
		// The label the turn already has is kept: an empty label would
		// replace it with an intent that publishes nothing once the
		// service is up, and the work it named would be lost.
		deliver({ label: liveLabel ?? "", paths: [...paths].reverse(), at: Date.now(), turn });
	};

	/** Publish the intents that waited for the service, oldest turn
	 * first.
	 *
	 * The intents and the retractions are interleaved by the turn they
	 * belong to. A retraction puts the peer back where it was before its
	 * turn, so the work of the turns before it must reach the peer
	 * first: an intent published after the retraction would leave the
	 * peer reading work that came before the turn the retraction undid. */
	const flushPending = (): void => {
		if (!options.getService()) return;
		// Everything that is queued goes, in turn order. The queue holds
		// the intents and the retractions together, because they are one
		// history: a retraction from an earlier turn reaches the peer
		// before the work of a later turn.
		flushBefore(Number.POSITIVE_INFINITY);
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
				// The turn's own files move with it, so the aborted
				// turn's files are the ones it touched, once each.
				const own = turnOwnPaths.findIndex((known) => pathKey(known) === pathKey(path));
				if (own !== -1) turnOwnPaths.splice(own, 1);
				turnOwnPaths.push(path);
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
			// The turn's own files are remembered apart from the session
			// window: an aborted turn has to hand the store the files its
			// own tools touched, and the store cannot guess them from the
			// published intent (ADR-0017).
			turnOwnPaths.push(path);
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
			// The older work that waited for the service goes first: it
			// came before this turn's, and a peer must not lose it.
			flushPending();
			// The label goes out now, not at the next file tool. A turn
			// that describes new work and then runs only a command would
			// otherwise leave the peer reading the previous turn's label
			// until this one settles.
			//
			// Without a service the intent waits, the way it waits at
			// settlement: the work is not lost, it is published when the
			// service comes up.
			if (!options.getService()) return;
			publish(label, turnPaths);
		},
		onAgentStart() {
			turn += 1;
			lastMessage = null;
			// The label belongs to the turn that is over: the next turn
			// has not said anything yet, so a live update in it has no
			// label to publish.
			liveLabel = undefined;
			// The turn's own files start empty: the files it touched are
			// the ones its own tools named.
			turnOwnPaths = [];
			flushPending();
		},
		onSessionStart() {
			// A session replacement starts a new session, and the paths the
			// previous one touched are not this session's work.
			turnPaths = [];
			turnOwnPaths = [];
			lastMessage = null;
			liveLabel = undefined;
			// The pending intents belong to the session that is over. They
			// must not reach the new session's registration.
			pending.clear();
			// The pending retractions belong to the session that is over
			// too. A retraction that arrives in the new session would put
			// the old session's files into the new session's window: the
			// files the previous session touched are not this session's
			// work.
			pendingAborts.clear();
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
				// The files the turn's own tools touched are handed over
				// explicitly: the store cannot guess them from the
				// published intent, because a turn that said nothing
				// published no paths.
				// A waiting intent goes only when it is this turn's own:
				// an earlier turn's intent is real work and stays.
				pending.delete(turn);
				// An earlier turn's work that never reached the peer goes
				// first. It came before this turn, so the peer must read
				// it before the retraction: the retraction puts the peer
				// back where it was before this turn, and an intent
				// published on top of that would leave the peer reading
				// the older work instead of the state the retraction
				// restored.
				flushPending();
				// The retraction itself. The peer is put right: the store
				// puts back the label it saw before this turn.
				options.getService()?.abortIntent(turn, turnOwnPaths);
				// The retraction waits for the service when it is not
				// up: the cut-off label reached the peer through the
				// live publication, and without the retraction it stays
				// there as this session's description of its work.
				if (!options.getService()) {
					pendingAborts.set(turn, { turn, paths: [...turnOwnPaths] });
				}
				// The session's window keeps the files the cut-off turn's
				// tools touched: those tools ran, so the work they did is
				// this session's work (ADR-0017). Only the turn's own list
				// is emptied: it has been handed to the store.
				turnOwnPaths = [];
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
				turnOwnPaths = [];
				return;
			}
			// The service is not up yet: the turn's intent is kept, so the
			// first publication after it comes up still carries the work
			// this session was doing.
			publish(intent.label, turnPaths);
			turnPaths = [];
			turnOwnPaths = [];
			lastMessage = null;
			liveLabel = intent.label;
		},
	};
}

// intent-store.ts
//
// The intent a session publishes and the paths it keeps (ADR-0017).
//
// Seam: pure. The store owns two rules that must not live in the peer
// service: the denied-path filter, which runs at the last point before
// the registration is written, and the rolling window over the last
// turns. The service hands it an intent and publishes what comes back.
//
// The store also owns what a turn that was cut off undoes. Its snapshot
// is keyed by the turn, and it is taken at the turn's first publication
// rather than at the turn's start: a turn can begin while the peer
// service is down, and the state to restore is the state the peer saw
// before this turn's work reached it.

import {
	cleanIntent,
	intentPaths,
	pathKey,
	sameIntent,
	INTENT_MAX_PATHS,
	type PeerIntent,
} from "./intent.ts";

/** What the store does when a turn is cut off.
 *
 * The outcome says what the registration must carry now. It is a
 * discriminated result because `undefined` cannot carry two meanings:
 * "there was nothing to restore" and "the restored intent is what the
 * peer already shows" are different answers, and treating them as one
 * erased a peer's intent that was never in question. */
export type AbortOutcome =
	/** Nothing was published before the turn: the peer must not be left
	 * with the cut-off turn's label, so the intent goes. */
	| { action: "clear" }
	/** The intent the peer saw before the turn goes back. */
	| { action: "restore"; intent: PeerIntent }
	/** The label stands, but the window moved: the aborted turn's own
	 * files joined it, and the peer has to be told about the move. */
	| { action: "move"; intent: PeerIntent }
	/** The registration stands: the turn published nothing the store
	 * knows of and nothing moved, or the intent the peer already shows
	 * is the one the turn would be restored to. */
	| { action: "keep" };

/** What the store hands back to the peer service. */
export type IntentStore = {
	/** The intent to publish, or undefined when there is nothing to say
	 * or nothing new: an unchanged intent must not rewrite a file every
	 * peer polls.
	 *
	 * `turn` names the turn the intent belongs to. The store takes the
	 * pre-turn snapshot at the turn's first publication, so a turn that
	 * is cut off can be undone against what the peer saw before it. */
	publish(next: PeerIntent | undefined, cwd: string, turn: number): PeerIntent | undefined;
	/** The intent currently published. */
	current(): PeerIntent | undefined;
	/** Undo the turn that was cut off.
	 *
	 * The label the peer saw before the turn goes back, and the files the
	 * turn's tools really touched stay: those tools ran, so the work they
	 * did is this session's work (ADR-0017).
	 *
	 * `paths` are the files the turn's own tools touched. The store does
	 * not guess them from the published intent: a turn that said nothing
	 * published no paths, and its files are still this session's work.
	 *
	 * `cwd` resolves a relative path the same way a publication does. */
	abortTurn(turn: number, paths: readonly string[], cwd: string): AbortOutcome;
};

/** Merge the paths just touched in front of the ones already kept, by
 * platform path identity, and keep the newest window. */
function mergePaths(fresh: readonly string[], recent: readonly string[]): string[] {
	const seen = new Set<string>();
	const merged: string[] = [];
	for (const path of [...fresh, ...recent]) {
		if (merged.length >= INTENT_MAX_PATHS) break;
		const key = pathKey(path);
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(path);
	}
	return merged;
}

/** Build the store. */
export function createIntentStore(): IntentStore {
	let intent: PeerIntent | undefined;
	// The paths the last turns touched, most recent first. The intent
	// carries a rolling window of them, so a turn that touches no file
	// does not erase the session's work.
	let recentPaths: string[] = [];
	// The intent as it stood before the turn's first publication. A turn
	// that is cut off is undone against this snapshot: the peer keeps the
	// label it saw before the turn, and keeps the files the turn's tools
	// really touched.
	//
	// The snapshot belongs to one turn, and it is taken at that turn's
	// first publication rather than at the turn's start: a turn can
	// begin while the peer service is down, and there is nothing to
	// snapshot then. The state to restore is the state the peer saw
	// before this turn's work reached it.
	let snapshot: { turn: number; intent: PeerIntent | undefined } | undefined;

	/** The intent that stands now, with the window the store holds.
	 *
	 * An aborted turn's own files move the window even when the turn
	 * published nothing, so the registration has to be told about the
	 * move: the peer would otherwise keep reading the old window until
	 * the next publish. */
	const movedWindow = (): PeerIntent | undefined => {
		if (!intent) return undefined;
		if (recentPaths.length === 0) return undefined;
		const moved: PeerIntent = { ...intent, paths: recentPaths };
		if (sameIntent(intent, moved)) return undefined;
		intent = moved;
		return moved;
	};

	return {
		publish(next, cwd, turn) {
			if (!next) return undefined;
			// The snapshot is taken at the turn's first publication.
			if (snapshot?.turn !== turn) {
				snapshot = { turn, intent };
			}
			// The paths are a rolling window over the last turns: a turn
			// that touches no file does not erase the files the session
			// was working on, and a turn that touches files but says
			// nothing still adds them.
			const paths = intentPaths(next.paths ?? [], cwd);
			const merged = mergePaths(paths, recentPaths);
			recentPaths = merged;
			const cleaned = cleanIntent(next);
			// A turn that said nothing leaves the last label standing: the
			// peer is still doing that work. Only the paths move forward.
			if (!cleaned && !intent) {
				// Nothing has been said yet: the paths alone are not an
				// intent, and the window keeps them for the turn that does
				// say something.
				return undefined;
			}
			const published: PeerIntent = cleaned
				? { label: cleaned.label, ...(merged.length > 0 ? { paths: merged } : {}), at: cleaned.at }
				: { ...intent!, ...(merged.length > 0 ? { paths: merged } : {}) };
			// The timestamp is not part of the comparison, so a turn that
			// says the same words about the same files is not a change.
			if (sameIntent(intent, published)) return undefined;
			intent = published;
			return published;
		},
		abortTurn(turn, paths, cwd) {
			// The files the turn's tools really touched stay in the window:
			// those tools ran, so the work they did is this session's work
			// (ADR-0017). They go back on top of the window the turn left.
			// They go through the same filter a publication does, so a path
			// that may not leave this machine never reaches the window.
			//
			// The newest files come first, the way a publication orders
			// them. A turn that touched more files than the window holds
			// must not drop the files it is working on now in favour of
			// the ones it touched first.
			recentPaths = mergePaths(intentPaths([...paths].reverse(), cwd), recentPaths);
			// The snapshot belongs to the turn that published. A turn that
			// published nothing the store knows of has nothing to undo: the
			// registration stands, and an older turn's snapshot is left
			// alone.
			if (snapshot?.turn !== turn) {
				const moved = movedWindow();
				return moved ? { action: "move", intent: moved } : { action: "keep" };
			}
			const before = snapshot;
			snapshot = undefined;
			const kept = recentPaths;
			if (!before.intent) {
				// Nothing was published before the turn: the peer must not
				// be left with the cut-off turn's label.
				if (!intent) return { action: "keep" };
				intent = undefined;
				return { action: "clear" };
			}
			// The label the peer saw before the turn goes back. The cut-off
			// message described work that was never finished, so it must
			// not stand as this session's description of its work.
			const restored: PeerIntent = {
				label: before.intent.label,
				...(kept.length > 0 ? { paths: kept } : {}),
				at: before.intent.at,
			};
			// The peer already shows this intent: nothing to write.
			if (sameIntent(intent, restored)) return { action: "keep" };
			intent = restored;
			return { action: "restore", intent: restored };
		},
		current() {
			return intent;
		},
	};
}

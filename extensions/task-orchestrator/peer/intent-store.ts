// intent-store.ts
//
// The intent a session publishes and the paths it keeps (ADR-0017).
//
// Seam: pure. The store owns two rules that must not live in the peer
// service: the denied-path filter, which runs at the last point before
// the registration is written, and the rolling window over the last
// turns. The service hands it an intent and publishes what comes back.

import {
	cleanIntent,
	intentPaths,
	pathKey,
	sameIntent,
	INTENT_MAX_PATHS,
	type PeerIntent,
} from "./intent.ts";

/** What the store hands back to the peer service. */
export type IntentStore = {
	/** The intent to publish, or undefined when there is nothing to say
	 * or nothing new: an unchanged intent must not rewrite a file every
	 * peer polls. */
	publish(next: PeerIntent | undefined, cwd: string): PeerIntent | undefined;
	/** The intent currently published. */
	current(): PeerIntent | undefined;
	/** Remember the intent as it stands before a turn begins.
	 *
	 * A turn that is cut off must not leave its own label on the peer's
	 * registration, and the label the peer saw before the turn is the one
	 * that describes the session's real work. The snapshot is taken
	 * here, at the start of the turn, because by the time the turn is
	 * known to have been cut off its label has already replaced the
	 * label before it. */
	beginTurn(): void;
	/** Undo the turn that was cut off.
	 *
	 * The label the peer saw before the turn goes back, and the files the
	 * turn's tools really touched stay: those tools ran, so the work they
	 * did is this session's work (ADR-0017). Returns the intent to
	 * publish, or undefined when there is nothing to publish. */
	abortTurn(): PeerIntent | undefined;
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
	// The intent as it stood before the current turn began, and the paths
	// the window held then. A turn that is cut off is undone against
	// this snapshot: the peer keeps the label it saw before the turn, and
	// keeps the files the turn's tools really touched.
	let beforeTurn: { intent: PeerIntent | undefined; paths: string[] } | undefined;

	return {
		beginTurn() {
			beforeTurn = { intent, paths: recentPaths };
		},
		abortTurn() {
			const snapshot = beforeTurn;
			beforeTurn = undefined;
			if (!snapshot) return undefined;
			// The label the peer saw before the turn goes back. The cut-off
			// message described work that was never finished, so it must
			// not stand as this session's description of its work.
			//
			// The files the turn's tools really touched stay: those tools
			// ran, so the work they did is this session's work. They go
			// back on top of the window the turn started from.
			const aborted = intent?.paths ?? [];
			const kept = mergePaths(aborted, snapshot.paths);
			recentPaths = kept;
			if (!snapshot.intent) {
				// Nothing was published before this turn: the peer must
				// not be left with the cut-off turn's label.
				intent = undefined;
				return undefined;
			}
			const restored: PeerIntent = {
				label: snapshot.intent.label,
				...(kept.length > 0 ? { paths: kept } : {}),
				at: snapshot.intent.at,
			};
			if (sameIntent(intent, restored)) return undefined;
			intent = restored;
			return restored;
		},
		publish(next, cwd) {
			if (!next) return undefined;
			// The paths are a rolling window over the last turns: a turn
			// that touches no file does not erase the files the session was
			// working on, and a turn that touches files but says nothing
			// still adds them.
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
		current() {
			return intent;
		},
	};
}

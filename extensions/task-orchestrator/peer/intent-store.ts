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

	return {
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

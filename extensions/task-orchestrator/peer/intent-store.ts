// intent-store.ts
//
// The intent a session publishes and the paths it keeps (ADR-0016).
//
// Seam: pure. The store owns two rules that must not live in the peer
// service: the denied-path filter, which runs at the last point before
// the registration is written, and the rolling window over the last
// turns. The service hands it an intent and publishes what comes back.

import { cleanIntent, intentPaths, sameIntent, INTENT_MAX_PATHS, type PeerIntent } from "./intent.ts";

/** What the store hands back to the peer service. */
export type IntentStore = {
	/** The intent to publish, or undefined when there is nothing to say
	 * or nothing new: an unchanged intent must not rewrite a file every
	 * peer polls. */
	publish(next: PeerIntent | undefined, cwd: string): PeerIntent | undefined;
	/** The intent currently published. */
	current(): PeerIntent | undefined;
};

/** Build the store. */
export function createIntentStore(): IntentStore {
	let intent: PeerIntent | undefined;
	// The paths the last turns touched, most recent first. The intent
	// carries a rolling window of them, so a turn that touches no file
	// does not erase the session's work.
	let recentPaths: string[] = [];

	return {
		publish(next, cwd) {
			const cleaned = next ? cleanIntent(next) : undefined;
			// A turn that said nothing leaves the last intent standing:
			// the peer is still doing that work.
			if (!cleaned) return undefined;
			// The denied-path filter runs here, at the last point before the
			// registration is written: a path that may not leave this
			// machine never reaches the file (ADR-0013).
			const paths = intentPaths(cleaned.paths ?? [], cwd);
			// The paths are a rolling window over the last turns: a turn
			// that touches no file does not erase the files the session was
			// working on.
			const merged = [...paths, ...recentPaths]
				.filter((path, index, all) => all.indexOf(path) === index)
				.slice(0, INTENT_MAX_PATHS);
			recentPaths = merged;
			const published: PeerIntent = {
				label: cleaned.label,
				...(merged.length > 0 ? { paths: merged } : {}),
				at: cleaned.at,
			};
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

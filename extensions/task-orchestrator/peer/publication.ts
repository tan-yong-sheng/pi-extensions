// publication.ts
//
// The name and the intent this session publishes to its peers, and when
// they change (ADR-0016, ADR-0017).
//
// Seam: the module owns the intent (what it is working on) and the
// published name. The service asks for an intent, a rename or a clear
// and gets a patch on the registration to write; status and inbound are
// patched elsewhere.

import { cleanName, type Peer } from "./protocol.ts";
import { createIntentStore } from "./intent-store.ts";
import type { PeerIntent } from "./intent.ts";
import type { PeerRegistry } from "./registry.ts";

export type { PeerIntent };

/** The publication: the intent and the name this session publishes. */
export type Publication = {
	/** The intent fields the registration carries. */
	fields(): Partial<Peer>;
	/** Publish the intent. Nothing to say, or nothing new: no write, so
	 * the registration stands and a poll does not churn the file.
	 *
	 * `turn` names the turn the intent belongs to, so the store can tell
	 * this turn's work from an earlier turn's. */
	setIntent(next: PeerIntent | undefined, turn: number): void;
	/** Undo the intent of a turn that was cut off. The label the peer
	 * saw before the turn goes back; the files the turn's tools really
	 * touched stay (ADR-0017).
	 *
	 * `paths` are the files the turn's own tools touched. */
	abortIntent(turn: number, paths: readonly string[]): void;
	/** Adopt a name the user chose after the session started. */
	rename(name: string, explicit: boolean): void;
	/** Drop the name back to the fallback base, after the user cleared it. */
	clear(): void;
};

/** Build the publication. `publish` writes a patch to the registration. */
export function createPublication(options: {
	registry: PeerRegistry;
	cwd: string;
	publish: (patch: Partial<Peer>) => void;
}): Publication {
	// The intent this session publishes: what it is working on, and the
	// paths it keeps.
	const intentStore = createIntentStore();
	return {
		fields: () => (intentStore.current() ? { intent: intentStore.current() } : {}),
		setIntent(next, turn) {
			const published = intentStore.publish(next, options.cwd, turn);
			if (!published) return;
			options.publish({ intent: published });
		},
		abortIntent(turn, paths) {
			const outcome = intentStore.abortTurn(turn, paths, options.cwd);
			if (outcome.action === "clear") {
				// Nothing was published before the turn, so the peer must
				// not be left with the cut-off turn's label.
				options.publish({ intent: undefined });
				return;
			}
			if (outcome.action === "restore") {
				options.publish({ intent: outcome.intent });
				return;
			}
			if (outcome.action === "move") {
				// The label stands, but the window moved: the aborted
				// turn's own files joined it. The peer has to be told
				// about the move, or it keeps reading the old window
				// until the next publish.
				options.publish({ intent: outcome.intent });
				return;
			}
			// "keep": the registration stands. Writing it again would
			// rewrite the file for nothing.
		},
		rename(name, explicit) {
			options.publish({ name: cleanName(options.registry.rename(name, explicit)) });
		},
		clear() {
			options.publish({ name: cleanName(options.registry.clearName()) });
		},
	};
}

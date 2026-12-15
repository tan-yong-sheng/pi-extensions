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
	 * the registration stands and a poll does not churn the file. */
	setIntent(next: PeerIntent | undefined): void;
	/** Remember the intent as it stands before a turn begins, so a turn
	 * that is cut off can put the peer's label back. */
	beginIntentTurn(): void;
	/** Undo the intent of a turn that was cut off. The label the peer
	 * saw before the turn goes back; the files the turn's tools really
	 * touched stay (ADR-0017). */
	abortIntent(): void;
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
		setIntent(next) {
			const published = intentStore.publish(next, options.cwd);
			if (!published) return;
			options.publish({ intent: published });
		},
		beginIntentTurn() {
			intentStore.beginTurn();
		},
		abortIntent() {
			const restored = intentStore.abortTurn();
			if (!restored) {
				// Nothing was published before the turn, so the peer must
				// not be left with the cut-off turn's label.
				options.publish({ intent: undefined });
				return;
			}
			options.publish({ intent: restored });
		},
		rename(name, explicit) {
			options.publish({ name: cleanName(options.registry.rename(name, explicit)) });
		},
		clear() {
			options.publish({ name: cleanName(options.registry.clearName()) });
		},
	};
}

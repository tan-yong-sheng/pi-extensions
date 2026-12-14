// publication.ts
//
// What this session publishes to its peers, and when (ADR-0016, ADR-0017).
//
// Seam: the module owns the two things a session may change about its
// own registration after it has started: the intent (what it is working
// on) and the name (the one the user chose). Both end as a patch on the
// registration, so the service only has to write it.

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
		rename(name, explicit) {
			options.publish({ name: cleanName(options.registry.rename(name, explicit)) });
		},
		clear() {
			options.publish({ name: cleanName(options.registry.clearName()) });
		},
	};
}

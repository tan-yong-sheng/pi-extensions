// publication.ts
//
// What this session publishes to its peers, and when (ADR-0016).
//
// Seam: the module owns the one thing a session may change about its
// own registration after it has started: the name (the one the user
// chose). It ends as a patch on the registration, so the service only
// has to write it.

import { cleanName, type Peer } from "./protocol.ts";
import type { PeerRegistry } from "./registry.ts";

/** The publication: the name this session publishes. */
export type Publication = {
	/** Adopt a name the user chose after the session started. */
	rename(name: string, explicit: boolean): void;
	/** Drop the name back to the fallback base, after the user cleared it. */
	clear(): void;
};

/** Build the publication. `publish` writes a patch to the registration. */
export function createPublication(options: {
	registry: PeerRegistry;
	publish: (patch: Partial<Peer>) => void;
}): Publication {
	return {
		rename(name, explicit) {
			options.publish({ name: cleanName(options.registry.rename(name, explicit)) });
		},
		clear() {
			options.publish({ name: cleanName(options.registry.clearName()) });
		},
	};
}

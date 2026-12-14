// publication.ts
//
// The name this session publishes to its peers, and when it changes
// (ADR-0016).
//
// Seam: the module owns the published name. The service asks for a
// rename or a clear and gets a patch on the registration to write;
// status and inbound are patched elsewhere.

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

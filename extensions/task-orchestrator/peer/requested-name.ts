// requested-name.ts
//
// The name this session asked for, and the name it publishes (ADR-0016).
//
// Seam: pure. The module owns the requested name and the rule that
// decides what is published: an explicit name is the user's choice and is
// never rewritten, and a derived name is checked against the live peers
// only, so a dead session's name is reusable and this session's own
// earlier registration never counts as a collision.

import { deriveFallbackName } from "./fallback-name.ts";

/** The requested name and whether the user chose it. */
export type RequestedName = {
	name: string;
	explicit: boolean;
};

/**
 * The requested name of a session, and the rule that keeps it: `rename`
 * adopts a name the user chose after the session started, `clear` drops
 * it back to the fallback base, and `publish` gives the name to register
 * under - the chosen one as it is, or a derived one with a discriminator
 * when another live peer holds the base.
 */
export type RequestedNameHolder = {
	/** The requested name and whether the user chose it. */
	readonly requested: RequestedName;
	/** Adopt a name the user chose after the session started. */
	rename(name: string, explicit: boolean): void;
	/** Drop the requested name back to the fallback base. */
	clear(): void;
	/** The name to register under. */
	publish(instanceId: string, isTaken: (name: string) => boolean): string;
};

/** Build the holder from the session's starting state. `fallbackBase` is
 * the name a session publishes when the user named none, and it is
 * required: a base that defaulted to the requested name would hand a
 * cleared name straight back to the name the user took away. */
export function createRequestedName(
	name: string,
	explicit: boolean | undefined,
	fallbackBase: string,
): RequestedNameHolder {
	const requested: RequestedName = { name, explicit: explicit !== false };
	return {
		requested,
		rename(next, nextExplicit) {
			requested.name = next;
			requested.explicit = nextExplicit;
		},
		clear() {
			requested.name = fallbackBase;
			requested.explicit = false;
		},
		publish(instanceId, isTaken) {
			if (requested.explicit) return requested.name;
			return deriveFallbackName({ base: requested.name, instanceId, isTaken });
		},
	};
}

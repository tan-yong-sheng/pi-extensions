// peer-rename.ts
//
// The rename wiring (ADR-0016).
//
// Seam: thin. This module turns the rename event into a republished
// registration.

import type { PeerService } from "./service.ts";

/** Republish the registration under the name the session carries now.
 *
 * `name` is the name the SDK holds for this session. A name the user
 * chose is explicit and is never rewritten by the collision derivation.
 * No name means the session has no chosen name: it was never named, or
 * the user cleared it, and the session then publishes the derived name
 * the registry owns.
 *
 * A derived base is never pinned as explicit. */
export function renamePeer(service: PeerService | null | undefined, name: string | undefined): void {
	if (name === undefined || name === null) {
		service?.clearName();
		return;
	}
	// A name that is only whitespace is no name: the cleaned name would
	// be the shared "unnamed-session" literal, and pinning that as an
	// explicit name would publish the same address to every such
	// session and never let the derived name come back.
	if (typeof name !== "string" || name.trim().length === 0) {
		service?.clearName();
		return;
	}
	service?.rename(name, true);
}

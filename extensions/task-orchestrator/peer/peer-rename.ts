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
export function renamePeer(service: PeerService | null | undefined, name: string | null | undefined): void {
	if (typeof name !== "string") {
		service?.clearName();
		return;
	}
	// A blank name clears: the registry cleans before it stores, and the
	// cleaned name of a blank one is the shared "unnamed-session"
	// literal, which pinned as an explicit name would publish the same
	// address to every such session.
	service?.rename(name, true);
}

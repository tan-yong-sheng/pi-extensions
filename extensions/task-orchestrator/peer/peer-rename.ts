// peer-rename.ts
//
// The rename wiring (ADR-0016).
//
// Seam: thin. The session's name is read once at startup, so a session
// the user renames afterwards keeps publishing the old name until it
// restarts. This module turns the rename event into a republished
// registration.

import type { PeerService } from "./service.ts";

/** Republish the registration under the name the user just chose.
 *
 * An explicit name is never rewritten by the derivation; a derived one is
 * re-derived against the live peers, so the discriminator still separates
 * it from a peer holding the same base. A name that was cleared is not a
 * rename: the session falls back to its derived name, which the registry
 * owns, so the event is ignored here. */
export function renamePeer(service: PeerService | null | undefined, name: unknown): void {
	if (typeof name !== "string" || name.length === 0) return;
	service?.rename(name, true);
}

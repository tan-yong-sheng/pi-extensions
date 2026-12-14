// peer-rename.ts
//
// The rename wiring (ADR-0016).
//
// Seam: thin. The session's name is read once at startup, so a session
// the user renames afterwards keeps publishing the old name until it
// restarts. This module turns the rename event into a republished
// registration.

import type { PeerService } from "./service.ts";

/** Republish the registration under the name the session carries now.
 *
 * `name` is the name the SDK holds for this session, read from the
 * session manager rather than taken from the event payload:
 *
 * - A name the user chose is explicit. It is never rewritten by the
 *   collision derivation, so the peers see exactly the name that was
 *   chosen. Only the user puts a name into the SDK, so a name read from
 *   there is a chosen one.
 * - No name means the session has no chosen name: it was never named, or
 *   the user cleared it. The session then publishes the derived name the
 *   registry owns, with the discriminator that separates it from a live
 *   peer holding the same base.
 *
 * A derived base is never pinned as explicit: the derived name stays
 * derived, so two sessions in one uuidv7 bucket keep different names. */
export function renamePeer(service: PeerService | null | undefined, name: string | undefined): void {
	if (name === undefined || name === null) {
		service?.clearName();
		return;
	}
	if (typeof name !== "string" || name.length === 0) {
		service?.clearName();
		return;
	}
	service?.rename(name, true);
}

// peer-lifecycle.ts
//
// The peer handlers that need the session lifecycle (ADR-0016).
//
// Seam: the module owns the wiring of the Pi events to the peer
// service. `index.ts` calls one function, so the lifecycle detail does
// not spread across the extension's entry point.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renamePeer } from "./peer-rename.ts";
import type { PeerService } from "./service.ts";

/**
 * Register the rename handler.
 *
 * `getService` returns the peer service, or undefined before it starts:
 * there is nothing to republish yet, and the next registration write
 * carries the name the user chose.
 */
export function registerPeerLifecycle(
	pi: ExtensionAPI,
	options: { getService: () => PeerService | null | undefined },
): void {
	// The user renamed this session with /name. The registration still
	// carries the old name, so peers see a stale row until the next
	// restart. Republish under the new name now.
	pi.on("session_info_changed", (event) => renamePeer(options.getService(), event.name));
}

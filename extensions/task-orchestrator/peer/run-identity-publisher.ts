// run-identity-publisher.ts
//
// The parent control inbox holds this run's peer identity under the name
// the parent addresses the child by (ADR-0016).
//
// Seam: pure. The module owns WHEN the identity is published, and the
// `index.ts` seam stays small: it hands the publisher the registration
// the peers can read and the notify function, and the publisher decides.
//
// Two rules, both from the same reason - the parent must never hold an
// address that resolves to nothing:
//
//   - The identity is published from the registration the peers can
//     READ, not from the one the session intends.
//   - Only a changed identity republishes. The session-info event fires
//     for unrelated changes too.
//
// A failed publication is reported once per reason. The retry happens on
// every status, and a permanent failure would otherwise put the same
// warning in front of the user every heartbeat.
//
// The cached tuple is the whole identity - the inbox, the instance id,
// the session id and the name - because the parent's named address
// follows the instance id.

import { clearRunIdentity, publishRunIdentity } from "../subagents/run-identity.ts";
import type { Peer } from "./protocol.ts";

/** The publisher: it holds what the control inbox already has. */
export type RunIdentityPublisher = {
	/** Publish the identity if it changed and the peers can read it. */
	publish(): void;
};

/** Build the publisher.
 *
 * `inboxDir` is the control inbox the parent reads. `readable` is the
 * registration as the peers can read it, or null when none reads back.
 * `notify` reports a publication that failed. */
export function createRunIdentityPublisher(options: {
	inboxDir: () => string | undefined;
	readable: () => Peer | null;
	notify: (text: string) => void;
}): RunIdentityPublisher {
	// What the control inbox holds for this run right now.
	let published: string | null = null;
	// The failure the user was already told about: the same reason is
	// not reported twice, a different one is.
	let reported: string | null = null;

	return {
		publish() {
			const inbox = options.inboxDir();
			if (!inbox) return;
			const registration = options.readable();
			if (!registration) {
				// Nothing reads back, so there is no name the peers
				// resolve. The identity that was published pointed at a
				// registration that is gone, so it is removed from the
				// control inbox as well: the parent must not keep
				// resolving an address to a peer that is gone.
				if (published !== null) {
					const cleared = clearRunIdentity(inbox);
					if (!cleared.ok) {
						if (reported !== cleared.reason) {
							reported = cleared.reason;
							options.notify(`Peer identity not cleared: ${cleared.reason}`);
						}
						return;
					}
					reported = null;
					published = null;
				}
				return;
			}
			const identity = `${inbox}:${registration.instanceId}:${registration.id}:${registration.name}`;
			if (published === identity) return;
			const result = publishRunIdentity(inbox, {
				instanceId: registration.instanceId,
				sessionId: registration.id,
				name: registration.name,
			});
			if (!result.ok) {
				// The retry continues; only the warning is deduplicated.
				if (reported !== result.reason) {
					reported = result.reason;
					options.notify(`Peer identity not published: ${result.reason}`);
				}
				return;
			}
			reported = null;
			published = identity;
		},
	};
}

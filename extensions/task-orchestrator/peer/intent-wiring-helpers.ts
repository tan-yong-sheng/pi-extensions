// intent-wiring-helpers.ts
//
// The shared harness for the intent wiring tests (ADR-0017): a peer
// service that records what was published, and the assistant message a
// label comes from.
//
// Seam: the helpers stand in for the peer service, so the tests drive
// the wiring without a wire, a registry or a disk. The store's own rules
// - the rolling window, and the retraction of a turn that was cut off -
// are the store's, and they are tested in intent-store.test.ts.

import type { PeerService } from "./service.ts";

/** What the wiring published. */
export type Published = { label: string; paths?: string[]; at: number };

/** A peer service that records every intent it was given, and every
 * retraction it was asked for. */
export function recorder(): {
	service: PeerService;
	published: Published[];
	aborts: { count: number; turn: number; paths: string[] };
} {
	const published: Published[] = [];
	const aborts = { count: 0, turn: 0, paths: [] as string[] };
	const service = {
		setIntent(intent: Published | undefined) {
			if (intent) published.push(intent);
		},
		abortIntent(turn: number, paths: readonly string[]) {
			aborts.count += 1;
			aborts.turn = turn;
			aborts.paths = [...paths];
		},
	} as unknown as PeerService;
	return { service, published, aborts };
}

/** An assistant message whose first line is the label. */
export const assistantMessage = (text: string): unknown => ({
	role: "assistant",
	content: [{ type: "text", text }],
});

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

/** The aborts the wiring asked for.
 *
 * Every abort is recorded, so a test can check each one and that each
 * names its own turn. `turn` and `paths` describe the last
 * abort, which is what a single-abort test reads. */
export type Aborts = {
	/** Every abort, in order. */
	all: { turn: number; paths: string[] }[];
	/** How many aborts were asked for. */
	count: number;
	/** The turn the last abort named. */
	turn: number;
	/** The paths the last abort handed over. */
	paths: string[];
	record(turn: number, paths: readonly string[]): void;
};

function recordAborts(): Aborts {
	const all: { turn: number; paths: string[] }[] = [];
	const aborts: Aborts = {
		all,
		count: 0,
		turn: 0,
		paths: [],
		record(turn, paths) {
			aborts.count += 1;
			aborts.turn = turn;
			aborts.paths = [...paths];
			all.push({ turn, paths: [...paths] });
		},
	};
	return aborts;
}

/** A peer service that records every intent it was given, and every
 * retraction it was asked for. */
export function recorder(): {
	service: PeerService;
	published: Published[];
	aborts: Aborts;
	/** The calls in the order they were made, so a test can say which
	 * came first: a retraction that goes out before the work it is
	 * meant to follow is a different thing from one that goes after. */
	calls: string[];
} {
	const published: Published[] = [];
	const aborts = recordAborts();
	const calls: string[] = [];
	const service = {
		setIntent(intent: Published | undefined) {
			calls.push("setIntent");
			if (intent) published.push(intent);
		},
		abortIntent(turn: number, paths: readonly string[]) {
			calls.push("abortIntent");
			aborts.record(turn, paths);
		},
	} as unknown as PeerService;
	return { service, published, aborts, calls };
}

/** An assistant message whose first line is the label. */
export const assistantMessage = (text: string): unknown => ({
	role: "assistant",
	content: [{ type: "text", text }],
});

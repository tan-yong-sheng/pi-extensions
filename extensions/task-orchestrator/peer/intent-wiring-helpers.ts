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

import { createPublication } from "./publication.ts";
import type { PeerIntent, Peer } from "./protocol.ts";
import type { PeerRegistry } from "./registry.ts";
import type { PeerService } from "./service.ts";

/** What the wiring published. The intent the peer wire carries, so the
 * harness and the wire cannot drift apart. */
export type Published = PeerIntent;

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
 * retraction it was asked for.
 *
 * This recorder stands in for the service, so it records the call and
 * not the result: an intent it is handed is recorded even when the
 * store would have refused it. A test that wants to know what a peer
 * reads uses `wireRecorder` instead.
 *
 * The turn each call belonged to is recorded too: the order the calls
 * went out in is not enough to tell a retraction of turn 3 from one of
 * turn 7, and a test that says which turn a call belongs to can check
 * that the work of an earlier turn reached the peer first. */
export function recorder(): {
	service: PeerService;
	published: Published[];
	aborts: Aborts;
	/** The calls in the order they were made, so a test can say which
	 * came first: a retraction that goes out before the work it is
	 * meant to follow is a different thing from one that goes after.
	 * Each call carries the turn it belonged to. */
	calls: string[];
	/** The turn each call belonged to, in the order the calls were
	 * made. Parallel to `calls`, so a test can say which turn a call
	 * at a given position belonged to. */
	turns: number[];
} {
	const published: Published[] = [];
	const aborts = recordAborts();
	const calls: string[] = [];
	const turns: number[] = [];
	const service = {
		setIntent(intent: Published | undefined, turn: number) {
			calls.push("setIntent");
			turns.push(turn);
			if (intent) published.push(intent);
		},
		abortIntent(turn: number, paths: readonly string[]) {
			calls.push("abortIntent");
			turns.push(turn);
			aborts.record(turn, paths);
		},
	} as unknown as PeerService;
	return { service, published, aborts, calls, turns };
}

/** An assistant message whose first line is the label. */
export const assistantMessage = (text: string): unknown => ({
	role: "assistant",
	content: [{ type: "text", text }],
});

/** A peer service that goes through the real store and the real
 * publication, so a recorded patch is what a peer would actually read.
 *
 * The plain recorder above stands in for the service and records the
 * call. This one records the result: the intent that survived the
 * store's rules and was written to the registration. A test that wants
 * to know what a peer sees uses this one, because a recorded call is not
 * a published intent.
 *
 * The store does not refuse an empty label outright: when a label is
 * already standing, an empty-label turn republishes that label with the
 * new paths. A turn publishes nothing when there is no standing label to
 * republish, when its intent is unchanged, or when it carries nothing at
 * all. So the store's own rules, not the shape of the call, decide what
 * the peer reads, and this harness records what the store decided.
 *
 * The registry is a stub: the publication only needs its rename and
 * clear, which this harness never exercises. */
export function wireRecorder(cwd = "/tmp/work"): {
	service: PeerService;
	/** The intents written to the registration, in order. */
	published: Published[];
	/** The registration patches, so a test can see a retraction. */
	patches: Partial<Peer>[];
	/** What the peer reads now: the latest intent written to the
	 * registration, or undefined when the registration carries none. */
	current(): Published | undefined;
	/** The aborts the wiring asked for. */
	aborts: Aborts;
} {
	const published: Published[] = [];
	const patches: Partial<Peer>[] = [];
	const aborts = recordAborts();
	const registry = {
		rename: (name: string) => name,
		clearName: () => "",
	} as unknown as PeerRegistry;
	// The intent the peer reads now. A retraction carries no intent, so
	// the peer is left with nothing and the current intent goes with it.
	let current: Published | undefined;
	const publication = createPublication({
		registry,
		cwd,
		publish: (patch) => {
			patches.push(patch);
			current = patch.intent;
			if (patch.intent) published.push(patch.intent);
		},
	});
	const service = {
		setIntent: publication.setIntent,
		abortIntent: (turn: number, paths: readonly string[]) => {
			aborts.record(turn, paths);
			publication.abortIntent(turn, paths);
		},
	} as unknown as PeerService;
	return { service, published, patches, current: () => current, aborts };
}

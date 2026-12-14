// peer-lifecycle.test.ts
//
// The peer handlers that need the session lifecycle (ADR-0016): the
// rename.

import { describe, expect, test } from "bun:test";
import { createPeerLifecycleHandlers } from "./peer-lifecycle.ts";
import type { PeerService } from "./service.ts";

/** A session context stand-in: the SDK holds the session name here. */
function ctxWith(name: string | undefined): { sessionManager: { getSessionName(): string | undefined } } {
	return { sessionManager: { getSessionName: () => name } };
}

function serviceStub(): { service: PeerService; renames: string[]; clears: { count: number } } {
	const renames: string[] = [];
	const clears = { count: 0 };
	const service = {
		rename(name: string, explicit: boolean) {
			renames.push(`${name}:${explicit}`);
		},
		clearName() {
			clears.count += 1;
		},
	} as unknown as PeerService;
	return { service, renames, clears };
}

describe("the peer lifecycle", () => {
	test("a rename republishes the name the user chose", () => {
		const { service, renames } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service });

		handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"));
		expect(renames).toEqual(["worker:true"]);
	});

	test("a cleared name republishes the fallback name", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service });

		// The SDK reports no name once the user cleared it, so the
		// session manager answers undefined. That is a clear, not a
		// rename.
		handlers.sessionInfoChanged({ name: undefined }, ctxWith(undefined));
		expect(renames).toEqual([]);
		expect(clears.count).toBe(1);
	});

	test("an event without a name reads the session, not the payload", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service });

		// The event carries no name at all, but the session still has one:
		// the name the user chose must survive.
		handlers.sessionInfoChanged({}, ctxWith("worker"));
		expect(renames).toEqual(["worker:true"]);
		expect(clears.count).toBe(0);
	});

	test("no service yet means nothing to republish", () => {
		const handlers = createPeerLifecycleHandlers({ getService: () => null });

		expect(() => handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"))).not.toThrow();
	});
});

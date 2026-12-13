// peer-lifecycle.test.ts
//
// The peer handlers that need the session lifecycle (ADR-0016): the
// rename.

import { describe, expect, test } from "bun:test";
import { registerPeerLifecycle } from "./peer-lifecycle.ts";
import type { PeerService } from "./service.ts";

type Handler = (event: any) => unknown;

/** A Pi stand-in that records the handlers the module registers. */
function piStub(): { pi: any; handlers: Map<string, Handler> } {
	const handlers = new Map<string, Handler>();
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
	};
	return { pi, handlers };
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
		const { pi, handlers } = piStub();
		const { service, renames } = serviceStub();
		registerPeerLifecycle(pi, { getService: () => service });

		handlers.get("session_info_changed")?.({ name: "worker" });
		expect(renames).toEqual(["worker:true"]);
	});

	test("a cleared name republishes the fallback name", () => {
		const { pi, handlers } = piStub();
		const { service, renames, clears } = serviceStub();
		registerPeerLifecycle(pi, { getService: () => service });

		// The SDK reports the current name; an empty name clears it, so the
		// event carries undefined. That is a clear, not a rename.
		handlers.get("session_info_changed")?.({ name: undefined });
		expect(renames).toEqual([]);
		expect(clears.count).toBe(1);
	});
});

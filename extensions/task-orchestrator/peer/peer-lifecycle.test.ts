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

	test("every handler the lifecycle needs is registered", () => {
		const { pi, handlers } = piStub();
		const { service } = serviceStub();
		registerPeerLifecycle(pi, { getService: () => service, cwd: () => "/tmp/work" });

		for (const event of ["tool_call", "message_end", "agent_start", "agent_settled", "session_info_changed"]) {
			expect(handlers.has(event)).toBe(true);
		}
	});

	test("the tool call reaches the service with the path it touched", () => {
		const { pi, handlers } = piStub();
		const { service, intents } = serviceStub();
		registerPeerLifecycle(pi, { getService: () => service, cwd: () => "/tmp/work" });

		// The live publication, before the turn settles: the path is
		// there, and the peer can see the work while it runs. It needs a
		// label the peer already knows, so the assistant speaks first.
		handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text: "reading it" }] } });
		handlers.get("tool_call")?.({ toolName: "read", input: { path: "/tmp/work/a.ts" } });
		expect(intents.length).toBeGreaterThan(0);

		handlers.get("agent_settled")?.({});
		const last = intents[intents.length - 1];
		expect(last).toContain("reading it");
	});
});

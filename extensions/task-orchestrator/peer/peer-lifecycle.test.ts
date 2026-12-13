// peer-lifecycle.test.ts
//
// The peer handlers that need the session lifecycle (ADR-0016, ADR-0017): the
// rename and the intent.

import { describe, expect, test } from "bun:test";
import { createPeerLifecycleHandlers } from "./peer-lifecycle.ts";
import type { PeerService } from "./service.ts";

/** A session context stand-in: the SDK holds the session name here. */
function ctxWith(name: string | undefined): { sessionManager: { getSessionName(): string | undefined } } {
	return { sessionManager: { getSessionName: () => name } };
}

function serviceStub(): {
	service: PeerService;
	renames: string[];
	clears: { count: number };
	intents: { label: string; paths?: string[] }[];
} {
	const renames: string[] = [];
	const clears = { count: 0 };
	const intents: { label: string; paths?: string[] }[] = [];
	const service = {
		rename(name: string, explicit: boolean) {
			renames.push(`${name}:${explicit}`);
		},
		clearName() {
			clears.count += 1;
		},
		setIntent(intent: { label: string; paths?: string[] } | undefined) {
			if (intent) intents.push(intent);
		},
	} as unknown as PeerService;
	return { service, renames, clears, intents };
}

function handlersStub(service: PeerService | null) {
	return createPeerLifecycleHandlers({ getService: () => service, cwd: () => "/tmp/work" });
}

describe("the peer lifecycle", () => {
	test("a rename republishes the name the user chose", () => {
		const { service, renames } = serviceStub();
		const handlers = handlersStub(service);

		handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"));
		expect(renames).toEqual(["worker:true"]);
	});

	test("a cleared name republishes the fallback name", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = handlersStub(service);

		// The SDK reports no name once the user cleared it, so the
		// session manager answers undefined. That is a clear, not a
		// rename.
		handlers.sessionInfoChanged({ name: undefined }, ctxWith(undefined));
		expect(renames).toEqual([]);
		expect(clears.count).toBe(1);
	});

	test("an event without a name reads the session, not the payload", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = handlersStub(service);

		// The event carries no name at all, but the session still has one:
		// the name the user chose must survive.
		handlers.sessionInfoChanged({}, ctxWith("worker"));
		expect(renames).toEqual(["worker:true"]);
		expect(clears.count).toBe(0);
	});

	test("no service yet means nothing to republish", () => {
		const handlers = handlersStub(null);

		expect(() => handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"))).not.toThrow();
	});

	test("the intent follows the turn", () => {
		const { service, intents } = serviceStub();
		const handlers = handlersStub(service);

		handlers.toolCall("read", { path: "/tmp/work/a.ts" });
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "reading it" }] });
		handlers.agentSettled();
		expect(intents.map((intent) => intent.label)).toContain("reading it");
	});

	test("every handler the lifecycle needs is there", () => {
		const { service } = serviceStub();
		const handlers = handlersStub(service);

		for (const handler of [
			"sessionInfoChanged",
			"toolCall",
			"messageEnd",
			"agentStart",
			"agentSettled",
			"sessionStart",
		]) {
			expect(typeof handlers[handler as keyof typeof handlers]).toBe("function");
		}
	});

	test("a session replacement resets what the session is working on", () => {
		const { service, intents } = serviceStub();
		const handlers = handlersStub(service);

		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "reading it" }] });
		handlers.toolCall("read", { path: "/tmp/work/a.ts" });
		handlers.agentSettled();
		const first = intents[intents.length - 1];
		expect(first.paths).toEqual(["/tmp/work/a.ts"]);

		// The session is replaced: the paths the old session touched are
		// not the new session's work.
		handlers.sessionStart();
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "writing it" }] });
		handlers.toolCall("read", { path: "/tmp/work/b.ts" });
		handlers.agentSettled();
		const last = intents[intents.length - 1];
		expect(last.paths).toEqual(["/tmp/work/b.ts"]);
	});
});

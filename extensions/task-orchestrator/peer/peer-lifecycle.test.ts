// peer-lifecycle.test.ts
//
// The peer handlers that need the session lifecycle (ADR-0016, ADR-0017): the
// rename and the intent.

import { describe, expect, test } from "bun:test";
import { createPeerLifecycleHandlers } from "./peer-lifecycle.ts";
import { wireRecorder } from "./intent-wiring-helpers.ts";
import { resolveToolPath } from "./tool-path.ts";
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

/** The path the SDK's file tools would have written, on this platform.
 *
 * The expectations below are built with the same resolver the wiring
 * uses, so they hold on a platform whose path rules differ from the one
 * the test runs on. A hardcoded POSIX path would fail there, even though
 * the wiring did the right thing. */
function resolved(base: string, relative: string): string {
	return resolveToolPath(relative, base) as string;
}

describe("the peer lifecycle", () => {
	test("a rename republishes the name the user chose", () => {
		const { service, renames } = serviceStub();
		const handlers = handlersStub(service);

		handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"));
		// The event carries no name, but the session still has one: the
		// session manager answers, not the payload.
		handlers.sessionInfoChanged({}, ctxWith("other"));
		expect(renames).toEqual(["worker:true", "other:true"]);
	});

	test("a cleared name republishes the fallback name", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = handlersStub(service);

		// No name is a clear, not a rename.
		handlers.sessionInfoChanged({ name: undefined }, ctxWith(undefined));
		expect(renames).toEqual([]);
		expect(clears.count).toBe(1);
	});

	test("a stale event name does not rewrite the registration", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = handlersStub(service);

		// The event fires for unrelated session-info changes too, so the
		// same name must not rewrite the registration again. The event
		// carries a stale name, but the session manager is the authority
		// for the name the user chose.
		handlers.sessionInfoChanged({ name: "stale" }, ctxWith("worker"));
		handlers.sessionInfoChanged({ name: "stale" }, ctxWith("worker"));
		expect(renames).toEqual(["worker:true"]);
		expect(clears.count).toBe(0);
	});
	test("the seeded name is not rewritten by the first event", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service, cwd: () => "/tmp/work" });

		// The registration already carries this name.
		handlers.seed("worker");
		// An unchanged name reports nothing to republish.
		expect(handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"))).toBe(false);
		expect(renames).toEqual([]);
		expect(clears.count).toBe(0);
		// A name that differs from the seed is renamed.
		expect(handlers.sessionInfoChanged({ name: "other" }, ctxWith("other"))).toBe(true);
		expect(renames).toEqual(["other:true"]);
	});

	test("a replaced service starts a new cache", () => {
		// The cache belongs to one session, so the first rename of a new
		// session is a rename and not a repeat of the old name.
		const first = serviceStub();
		const second = serviceStub();
		let current = first.service;
		const handlers = createPeerLifecycleHandlers({ getService: () => current, cwd: () => "/tmp/work" });

		handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"));
		expect(first.renames).toEqual(["worker:true"]);

		// A new session gets a new service, so the cache is dropped.
		current = second.service;
		handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"));
		expect(second.renames).toEqual(["worker:true"]);
	});

	test("a null session name is the same as no name", () => {
		// The seeded value is undefined, and an unnamed session may be
		// reported as null. Without coalescing, the dedupe never
		// matches and every unrelated session-info change is handled
		// as a clear.
		const { service, renames, clears } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service, cwd: () => "/tmp/work" });

		handlers.seed(undefined);
		const nullCtx = { sessionManager: { getSessionName: () => null as unknown as string | undefined } };
		expect(handlers.sessionInfoChanged({ name: undefined }, nullCtx)).toBe(false);
		expect(renames).toEqual([]);
		expect(clears.count).toBe(0);
	});

	test("no service yet means nothing to republish", () => {
		const handlers = handlersStub(null);

		expect(handlers.sessionInfoChanged({ name: "worker" }, ctxWith("worker"))).toBe(false);
	});

	test("an unchanged name is published once", () => {
		const { service, renames, clears } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service, cwd: () => "/tmp/work" });

		// The first event publishes the name. An unrelated
		// session-info change carries the same name, and rewriting the
		// registration for it would scan the peer directory and rewrite
		// the file for nothing.
		handlers.sessionInfoChanged({}, ctxWith("worker"));
		handlers.sessionInfoChanged({}, ctxWith("worker"));
		expect(renames).toEqual(["worker:true"]);
		expect(clears.count).toBe(0);
	});

	test("an absent session manager means nothing to republish", () => {
		// An absent manager is not a cleared name: there is no authority
		// to read, so the name the user chose is not thrown away.
		const { service, renames, clears } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service, cwd: () => "/tmp/work" });

		expect(handlers.sessionInfoChanged({ name: "worker" }, {})).toBe(false);
		expect(renames).toEqual([]);
		expect(clears.count).toBe(0);
	});

	test("an event for another session does not rename this one", () => {
		// During `/new` the new service is assigned before the old one
		// stops, so an event for the old session must not rename the
		// new one.
		const { renames } = serviceStub();
		const owned = {
			registry: { self: { id: "s-new" } },
			rename: (name: string, explicit: boolean) => renames.push(`${name}:${explicit}`),
		} as unknown as PeerService;
		const handlers = createPeerLifecycleHandlers({ getService: () => owned, cwd: () => "/tmp/work" });

		const ctx = {
			sessionManager: { getSessionName: () => "old", getSessionId: () => "s-old" },
		};
		expect(handlers.sessionInfoChanged({ name: "old" }, ctx)).toBe(false);
		expect(renames).toEqual([]);

		// The ownership check does not wait for the service to start: the
		// replacement service is assigned before it starts, so the
		// registration is still null and cannot be the authority.
		const unstarted = {
			registry: { self: { id: "s-new" } },
			registration: null,
			rename: (name: string, explicit: boolean) => renames.push(`${name}:${explicit}`),
		} as unknown as PeerService;
		const unstartedHandlers = createPeerLifecycleHandlers({ getService: () => unstarted, cwd: () => "/tmp/work" });
		expect(unstartedHandlers.sessionInfoChanged({ name: "old" }, ctx)).toBe(false);
		expect(renames).toEqual([]);

		// The owning session renames it.
		const ownCtx = {
			sessionManager: { getSessionName: () => "new", getSessionId: () => "s-new" },
		};
		expect(handlers.sessionInfoChanged({ name: "new" }, ownCtx)).toBe(true);
		expect(renames).toEqual(["new:true"]);
	});

	test("a changed name is published again", () => {
		const { service, renames } = serviceStub();
		const handlers = createPeerLifecycleHandlers({ getService: () => service, cwd: () => "/tmp/work" });

		handlers.sessionInfoChanged({}, ctxWith("worker"));
		handlers.sessionInfoChanged({}, ctxWith("other"));
		expect(renames).toEqual(["worker:true", "other:true"]);
	});

	test("the intent follows the turn", () => {
		// The wire recorder goes through the real store and the real
		// publication, so this asserts what a peer reads rather than what
		// the lifecycle handed to the service. The rename and call-shape
		// tests above keep the plain stub.
		const { service, published } = wireRecorder();
		const handlers = handlersStub(service);

		// A relative path, so the assertion covers the cwd resolution as
		// well as the forwarding: the lifecycle must publish the path the
		// tool really touched, not the spelling the call carried.
		handlers.toolResult("read", { path: "a.ts" }, false);
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "reading it" }] });
		handlers.agentSettled(false);
		const intent = published.find((entry) => entry.label === "reading it");
		expect(intent).toBeDefined();
		expect(intent?.paths).toEqual([resolved("/tmp/work", "a.ts")]);
	});

	test("every handler the lifecycle needs is there", () => {
		const { service } = serviceStub();
		const handlers = handlersStub(service);

		for (const handler of [
			"sessionInfoChanged",
			"toolResult",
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

		// A turn that touches a file and says nothing leaves the file in
		// the window, so the file is still pending when the session is
		// replaced. That is the point: the reset has to drop it, or the
		// new session would publish the old session's file.
		handlers.toolResult("read", { path: "/tmp/work/a.ts" }, false);
		handlers.agentSettled(false);

		// The session is replaced: the paths the old session touched are
		// not the new session's work.
		handlers.sessionStart();
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "writing it" }] });
		handlers.toolResult("read", { path: "/tmp/work/b.ts" }, false);
		handlers.agentSettled(false);
		const last = intents[intents.length - 1];
		expect(last.paths).toEqual([resolved("/tmp/work", "b.ts")]);
	});

	test("a relative path resolves against the directory the SDK runs the session in", () => {
		const { service, intents } = serviceStub();
		const handlers = handlersStub(service);

		// The SDK can run a session against a directory other than the
		// process's. The tool wrote into the session's directory, so the
		// intent must name that directory's file - not the process's.
		handlers.sessionStart({ cwd: "/project/B" });
		handlers.toolResult("write", { path: "src/a.ts" }, false);
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "writing it" }] });
		handlers.agentSettled(false);
		const last = intents[intents.length - 1];
		expect(last.paths).toEqual([resolved("/project/B", "src/a.ts")]);
	});

	test("a session that reports no directory does not keep the previous one's", () => {
		const { service, intents } = serviceStub();
		const handlers = handlersStub(service);

		// The first session runs against its own directory.
		handlers.sessionStart({ cwd: "/project/B" });
		handlers.toolResult("write", { path: "src/a.ts" }, false);
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "writing it" }] });
		handlers.agentSettled(false);
		expect(intents[intents.length - 1].paths).toEqual([resolved("/project/B", "src/a.ts")]);

		// The session is replaced and the new one reports no directory.
		// The new session's relative paths resolve against the process's
		// directory, not against the old session's.
		handlers.sessionStart();
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "writing it" }] });
		handlers.toolResult("write", { path: "src/a.ts" }, false);
		handlers.agentSettled(false);
		expect(intents[intents.length - 1].paths).toEqual([resolved("/tmp/work", "src/a.ts")]);
	});

	test("the process's directory is the base until the SDK says otherwise", () => {
		const { service, intents } = serviceStub();
		const handlers = handlersStub(service);

		// A session that has not reported its directory yet resolves
		// against the process's, so the intent is never relative.
		handlers.toolResult("write", { path: "src/a.ts" }, false);
		handlers.messageEnd({ role: "assistant", content: [{ type: "text", text: "writing it" }] });
		handlers.agentSettled(false);
		const last = intents[intents.length - 1];
		expect(last.paths).toEqual([resolved("/tmp/work", "src/a.ts")]);
	});
});


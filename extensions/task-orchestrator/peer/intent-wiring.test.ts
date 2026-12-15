// intent-wiring.test.ts
//
// The session lifecycle wiring for the peer intent (ADR-0017): what the
// turn accumulates, and when an intent is published.
//
// The rules about which files the intent names live in
// intent-window.test.ts. This file is the turn: what it publishes, and
// when it publishes nothing.

import { describe, expect, test } from "bun:test";
import { createIntentWiring } from "./intent-wiring.ts";
import { assistantMessage, recorder } from "./intent-wiring-helpers.ts";

describe("intent wiring", () => {
	test("publishes the touched path while the turn runs", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// The assistant has said what the turn is about, so the live
		// publication has a label to carry.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		expect(published).toHaveLength(1);
		expect(published[0].paths).toEqual(["/tmp/work/a.ts"]);
		expect(published[0].label).toBe("Reading the registry");
	});

	test("a turn with no label yet publishes nothing while it runs", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// Without a label there is nothing to publish: a placeholder would
		// overwrite the peer's durable intent with a word that says
		// nothing.
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		expect(published).toEqual([]);
	});

	test("ignores a tool whose target is not a path", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("bash", { command: "ls -la" }, false);
		wiring.onToolResult("write", { content: "hello" }, false);
		expect(published).toEqual([]);
	});

	test("publishes the assistant's first line as the label when the turn settles", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Reading the registry\nmore detail"));
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.label).toBe("Reading the registry");
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a turn that said nothing leaves the last intent standing", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Working"));
		wiring.onAgentSettled(false);
		const count = published.length;
		// A turn with no assistant text publishes nothing.
		wiring.onAgentSettled(false);
		expect(published).toHaveLength(count);
	});

	test("a new turn clears the previous message", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Old work"));
		wiring.onAgentStart();
		wiring.onAgentSettled(false);
		expect(published).toEqual([]);
	});

	test("an aborted turn publishes no intent", () => {
		const { service, published, aborts } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Reading the reg"));
		const count = published.length;
		// The turn was cut off. The message was cut off with it, so it
		// names no intent: the peer must not read it as this session's
		// description of its work.
		wiring.onAgentSettled(true);
		expect(published).toHaveLength(count);
		// The live publication already sent the cut-off label, so the
		// peer must be put right: the store puts the label back.
		expect(aborts.count).toBe(1);
		// The next turn says something, and it names its own work.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing the fix"));
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.label).toBe("Writing the fix");
	});

	test("an aborted turn leaves an earlier turn's pending intent alone", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The first turn settled before the service was up, so its intent
		// waits. That work happened, and it stays.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled(false);
		// The second turn is aborted. Its own intent must not wait, and
		// the first turn's intent must not be lost with it.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading it again"));
		wiring.onAgentSettled(true);
		// The service comes up. The intent that publishes is the first
		// turn's, not the aborted turn's.
		ready = true;
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		expect(published[0].label).toBe("Reading the registry");
	});

	test("a new session does not publish the previous session's pending intent", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The turn settled before the service was up, so the intent waits.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled(false);
		expect(published).toEqual([]);
		// The session is replaced. The waiting intent belongs to the
		// session that is over, and must not reach the new one.
		wiring.onSessionStart();
		ready = true;
		wiring.onAgentStart();
		expect(published).toEqual([]);
	});

	test("the paths are cleared between turns", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("One"));
		wiring.onAgentSettled(false);
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/b.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Two"));
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/b.ts"]);
	});

	test("a turn is tracked before the peer service starts", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled(false);
		expect(published).toEqual([]);
		// The service comes up late: the turn's paths were kept, so the
		// first path is still there next to the new one.
		ready = true;
		wiring.onToolResult("read", { path: "/tmp/work/b.ts" }, false);
		expect(published).toHaveLength(1);
		expect(published[0].paths).toEqual(["/tmp/work/b.ts", "/tmp/work/a.ts"]);
	});

	test("a turn that settles before the service is ready is not lost", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The turn said something and settled, but the service was not up
		// yet: the work waits instead of disappearing.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled(false);
		expect(published).toEqual([]);
		ready = true;
		wiring.onAgentStart();
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("Reading the registry");
	});

	test("a turn with no paths survives a late service too", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled(false);
		expect(published).toEqual([]);
		ready = true;
		wiring.onMessageEnd(assistantMessage("Reading the registry again"));
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("Reading the registry");
	});

	test("a tool result does not replace the assistant's message", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		// A tool result arrives on the same event and carries no text.
		wiring.onMessageEnd({ role: "toolResult", content: [{ type: "text", text: "file contents" }] });
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.label).toBe("Reading the registry");
	});

	test("a live update keeps the label the peer already knows", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		// The live publication keeps the label instead of falling back to
		// a placeholder, so the work does not go dark mid-turn.
		expect(published[published.length - 1].label).toBe("Reading the registry");
	});

	test("a new session does not inherit the previous session's paths", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/old.ts" }, false);
		wiring.onSessionStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		wiring.onToolResult("read", { path: "/tmp/work/new.ts" }, false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/new.ts"]);
	});

	test("a turn that touches files and says nothing publishes the paths", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// The turn said nothing, but the files it touched are this
		// session's work: they join the window straight away
		// (ADR-0017).
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled(false);
		expect(published).toHaveLength(1);
		expect(published[0].paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a pending intent keeps its label when a later turn touches files", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The first turn said something and settled, but the service was
		// not up: the intent waits with its label.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled(false);
		expect(published).toEqual([]);
		// The next turn says nothing but touches a file. The waiting
		// intent must keep its label: an empty label would publish
		// nothing at all, and the work it named would be lost.
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled(false);
		ready = true;
		wiring.onAgentStart();
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("Reading the registry");
		expect(published[0].paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a repeated path becomes the newest work", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// Twenty files fill the window, oldest first.
		for (let index = 0; index < 20; index += 1) {
			wiring.onToolResult("read", { path: `/tmp/work/file-${index}.ts` }, false);
		}
		// The session goes back to the oldest file. That file is the
		// work in hand, so it must be the newest one the peer sees,
		// not the last of five stale files.
		wiring.onToolResult("read", { path: "/tmp/work/file-0.ts" }, false);
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths?.[0]).toBe("/tmp/work/file-0.ts");
	});
});

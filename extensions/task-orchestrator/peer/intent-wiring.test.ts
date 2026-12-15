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

	test("publishes the assistant's first line as the label", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading the registry\nand more"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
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

		// The service comes up. The turn's work is published then.
		ready = true;
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.label).toBe("Writing");
	});

	test("the session's files are cleared when the session is replaced", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("One"));
		wiring.onAgentSettled(false);
		wiring.onSessionStart();
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Two"));
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual([]);
	});
});

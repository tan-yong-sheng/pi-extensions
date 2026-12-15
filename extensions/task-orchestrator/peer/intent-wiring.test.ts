// intent-wiring.test.ts
//
// The session lifecycle wiring for the peer intent (ADR-0017): what the
// turn accumulates, and when an intent is published.

import { describe, expect, test } from "bun:test";
import { createIntentWiring } from "./intent-wiring.ts";
import type { PeerService } from "./service.ts";

type Published = { label: string; paths?: string[]; at: number };

function recorder(): { service: PeerService; published: Published[] } {
	const published: Published[] = [];
	const service = {
		setIntent(intent: Published | undefined) {
			if (intent) published.push(intent);
		},
	} as unknown as PeerService;
	return { service, published };
}

const assistantMessage = (text: string): unknown => ({
	role: "assistant",
	content: [{ type: "text", text }],
});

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
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.label).toBe("Reading the registry");
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a turn that said nothing leaves the last intent standing", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Working"));
		wiring.onAgentSettled();
		const count = published.length;
		// A turn with no assistant text publishes nothing.
		wiring.onAgentSettled();
		expect(published).toHaveLength(count);
	});

	test("a new turn clears the previous message", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Old work"));
		wiring.onAgentStart();
		wiring.onAgentSettled();
		expect(published).toEqual([]);
	});

	test("a repeated path does not use up the path budget", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// The same file, read many times. It is one file, and the repeats
		// must not crowd out the file the session moves to afterwards.
		for (let i = 0; i < 25; i++) wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/b.ts" }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toContain("/tmp/work/a.ts");
		expect(last.paths).toContain("/tmp/work/b.ts");
	});

	test("a turn that says nothing keeps the files it touched", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// The turn touched a file and said nothing: the file is still this
		// session's work.
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled();
		// The next turn says something, and the file it touched earlier is
		// still there.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		wiring.onToolResult("write", { path: "/tmp/work/b.ts" }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		// The newest path comes first: the file in hand leads, and the
		// one from before is still listed.
		expect(last.paths).toEqual(["/tmp/work/b.ts", "/tmp/work/a.ts"]);
	});

	test("a new session does not publish the previous session's pending intent", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The turn settled before the service was up, so the intent waits.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled();
		expect(published).toEqual([]);
		// The session is replaced. The waiting intent belongs to the
		// session that is over, and must not reach the new one.
		wiring.onSessionStart();
		ready = true;
		wiring.onAgentStart();
		expect(published).toEqual([]);
	});

	test("the same file spelled two ways is one file", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// The same file, spelled three ways.
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onToolResult("read", { path: "a.ts" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/./a.ts" }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("the path window rolls, so later work is not crowded out", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// More files than the window holds.
		for (let i = 0; i < 25; i++) wiring.onToolResult("read", { path: `/tmp/work/f${i}.ts` }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		// The window holds the twenty newest files, newest first: f24 is
		// the newest one still in it, and f4 was pushed out.
		expect(last.paths).toEqual([
			"/tmp/work/f24.ts",
			"/tmp/work/f23.ts",
			"/tmp/work/f22.ts",
			"/tmp/work/f21.ts",
			"/tmp/work/f20.ts",
			"/tmp/work/f19.ts",
			"/tmp/work/f18.ts",
			"/tmp/work/f17.ts",
			"/tmp/work/f16.ts",
			"/tmp/work/f15.ts",
			"/tmp/work/f14.ts",
			"/tmp/work/f13.ts",
			"/tmp/work/f12.ts",
			"/tmp/work/f11.ts",
			"/tmp/work/f10.ts",
			"/tmp/work/f9.ts",
			"/tmp/work/f8.ts",
			"/tmp/work/f7.ts",
			"/tmp/work/f6.ts",
			"/tmp/work/f5.ts",
		]);
	});

	test("the current turn's file survives the path cap", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// Twenty files, so the window is full.
		for (let i = 0; i < 20; i++) wiring.onToolResult("read", { path: `/tmp/work/f${i}.ts` }, false);
		// The file being worked on now is the newest, so it must be among
		// the five the intent carries.
		wiring.onToolResult("read", { path: "/tmp/work/current.ts" }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toContain("/tmp/work/current.ts");
		// The newest paths come first: the file in hand leads.
		expect(last.paths?.[0]).toBe("/tmp/work/current.ts");
	});

	test("a file already known still carries a new label", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		// The next turn speaks, then touches the same file again: the
		// peer should see the new label.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Rewriting it"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		const last = published[published.length - 1];
		expect(last.label).toBe("Rewriting it");
	});

	test("the paths are cleared between turns", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("One"));
		wiring.onAgentSettled();
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/b.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Two"));
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/b.ts"]);
	});

	test("a turn is tracked before the peer service starts", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled();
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
		wiring.onAgentSettled();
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
		wiring.onAgentSettled();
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
		wiring.onAgentSettled();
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
		wiring.onAgentSettled();
		expect(published).toHaveLength(1);
		expect(published[0].paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a denied path never reaches the window", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/.ssh/id_rsa" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a denied path does not push a real file out of the window", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// Twenty real files fill the window.
		for (let index = 0; index < 20; index += 1) {
			wiring.onToolResult("read", { path: `/tmp/work/file-${index}.ts` }, false);
		}
		// A denied path must not take a slot and push the oldest real
		// file out.
		wiring.onToolResult("read", { path: "/tmp/work/.ssh/id_rsa" }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toContain("/tmp/work/file-0.ts");
		expect(last.paths).not.toContain("/tmp/work/.ssh/id_rsa");
	});

	test("a path spelled two ways is one file", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/./a.ts" }, false);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a failed tool result names no work", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Writing"));
		// The write was refused: the file was never changed, so the
		// session is not working on it and the peer must not be told it is.
		wiring.onToolResult("write", { path: "/tmp/work/a.ts" }, true);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths ?? []).not.toContain("/tmp/work/a.ts");
	});

	test("a failed tool result does not push a real file out of the window", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Writing"));
		wiring.onToolResult("write", { path: "/tmp/work/a.ts" }, false);
		// The second write failed on a different file. It names no work,
		// so it must not take a slot in the window.
		wiring.onToolResult("write", { path: "/tmp/work/b.ts" }, true);
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
		expect(last.paths ?? []).not.toContain("/tmp/work/b.ts");
	});

	test("a pending intent keeps its label when a later turn touches files", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The first turn said something and settled, but the service was
		// not up: the intent waits with its label.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled();
		expect(published).toEqual([]);
		// The next turn says nothing but touches a file. The waiting
		// intent must keep its label: an empty label would publish
		// nothing at all, and the work it named would be lost.
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled();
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
		wiring.onAgentSettled();
		const last = published[published.length - 1];
		expect(last.paths?.[0]).toBe("/tmp/work/file-0.ts");
	});
});

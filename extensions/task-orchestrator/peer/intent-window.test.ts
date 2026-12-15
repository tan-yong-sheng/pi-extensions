// intent-window.test.ts
//
// The files the peer intent names, and the window they live in
// (ADR-0017): which paths enter it, which are dropped, and how the
// window moves as the session works.
//
// The turn itself - what it publishes and when - lives in
// intent-wiring.test.ts.

import { describe, expect, test } from "bun:test";
import { createIntentWiring } from "./intent-wiring.ts";
import { createIntentStore } from "./intent-store.ts";
import { assistantMessage, recorder } from "./intent-wiring-helpers.ts";

describe("the intent's path window", () => {
	test("a tool that names its target file_path names the file", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// The SDK's built-in file tools name their parameter `path`, but
		// the SDK's own renderers and this repository's parsers also
		// accept `file_path`. A custom or MCP tool that uses it must not
		// have its target dropped: the file is this session's work.
		wiring.onToolResult("read", { file_path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a path the SDK rewrites names the file the tool wrote", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// The SDK's file tools strip a leading `@` and expand `~/` before
		// they touch the file. The tool call keeps the spelling the model
		// wrote, so the intent has to resolve it the way the tool does -
		// otherwise the peer is told about a file that was never touched.
		wiring.onToolResult("read", { path: "@a.ts" }, false);
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a repeated path does not use up the path budget", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// The same file, read many times. It is one file, and the repeats
		// must not crowd out the file the session moves to afterwards.
		for (let i = 0; i < 25; i++) wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/b.ts" }, false);
		wiring.onAgentSettled(false);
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
		wiring.onAgentSettled(false);
		// The next turn says something, and the file it touched earlier is
		// still there.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		wiring.onToolResult("write", { path: "/tmp/work/b.ts" }, false);
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		// The newest path comes first: the file in hand leads, and the
		// one from before is still listed.
		expect(last.paths).toEqual(["/tmp/work/b.ts", "/tmp/work/a.ts"]);
	});

	test("an aborted turn keeps the files it touched", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onAgentStart();
		wiring.onToolResult("write", { path: "/tmp/work/a.ts" }, false);
		// The count is taken before anything the aborted turn does, so a
		// publication during the turn is caught rather than counted as
		// part of the baseline.
		const count = published.length;
		wiring.onAgentSettled(true);
		// The turn was cut off: nothing is published for it.
		expect(published).toHaveLength(count);
		// The tool ran, so the file is this session's work. The next turn
		// names it too.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a publication during an aborted turn is caught", () => {
		const { service, published, aborts } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onAgentStart();
		// The baseline is taken right after the turn starts, before the
		// turn does anything. A baseline taken later would already count
		// the live publication, and the assertion below would hold even
		// if the publication never happened.
		const baseline = published.length;
		// The assistant says what the turn is about, so the live
		// publication really goes out.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		// The turn published while it was still running: the peer saw
		// the work before the turn was cut off. The label goes out when
		// the message ends, and the path with the tool that touched the
		// file, so the turn published twice.
		//
		// The count is exact: a regression that drops the message-end
		// update while keeping the tool update would publish once, and
		// one that drops the tool update would publish once. Only two
		// says both went out.
		expect(published.length).toBe(baseline + 2);
		expect(published[published.length - 1].label).toBe("Reading the registry");
		expect(published[published.length - 1].paths).toEqual(["/tmp/work/a.ts"]);
		// The count where the live publications left it.
		const live = published.length;
		// The turn is cut off. The retraction is the store's business:
		// the store puts back the label the peer saw before this turn.
		// What this test owns is that the wiring asked for the
		// retraction, and named the turn it belongs to.
		wiring.onAgentSettled(true);
		expect(aborts.count).toBe(1);
		expect(aborts.turn).toBe(1);
		// The cut-off turn published no intent of its own: the count
		// stands where the live publications left it.
		expect(published).toHaveLength(live);
		// The file the cut-off turn's own tool touched is handed over
		// explicitly: the store cannot guess it from the published
		// intent.
		expect(aborts.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("the same file spelled two ways is one file", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// The same file, spelled three ways.
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onToolResult("read", { path: "a.ts" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/./a.ts" }, false);
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("the path window rolls, so later work is not crowded out", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// More files than the window holds.
		for (let i = 0; i < 25; i++) wiring.onToolResult("read", { path: `/tmp/work/f${i}.ts` }, false);
		wiring.onAgentSettled(false);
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
		wiring.onAgentSettled(false);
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

	test("a denied path never reaches the window", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/.ssh/id_rsa" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled(false);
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
		wiring.onAgentSettled(false);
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
		wiring.onAgentSettled(false);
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
		wiring.onAgentSettled(false);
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
		wiring.onAgentSettled(false);
		const last = published[published.length - 1];
		expect(last.paths).toEqual(["/tmp/work/a.ts"]);
		expect(last.paths ?? []).not.toContain("/tmp/work/b.ts");
	});

	test("the aborted turn hands over every file it touched, each one named", () => {
		const { service, aborts } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onToolResult("read", { path: "/tmp/work/b.ts" }, false);
		wiring.onAgentSettled(true);
		// A second turn is cut off too. The old shape kept only the last
		// abort's turn and paths, so the second abort silently
		// overwrote the first and the first went unchecked.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading again"));
		wiring.onToolResult("read", { path: "/tmp/work/c.ts" }, false);
		wiring.onAgentSettled(true);
		// Every abort is recorded, so a test can check each one and that
		// each names its own turn.
		expect(aborts.all).toHaveLength(2);
		expect(aborts.all[0].turn).toBe(1);
		expect(aborts.all[0].paths).toEqual(["/tmp/work/a.ts", "/tmp/work/b.ts"]);
		expect(aborts.all[1].turn).toBe(2);
		expect(aborts.all[1].paths).toEqual(["/tmp/work/c.ts"]);
	});

	test("an aborted turn's files survive a full window", () => {
		const { service, aborts } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onMessageEnd(assistantMessage("Reading"));
		// Twenty files, so the window is full.
		for (let i = 0; i < 20; i++) wiring.onToolResult("read", { path: `/tmp/work/f${i}.ts` }, false);
		// The turn is cut off. The file it was working on must survive:
		// the tools ran, so the work they did is this session's work.
		wiring.onToolResult("read", { path: "/tmp/work/current.ts" }, false);
		wiring.onAgentSettled(true);
		// The handover is what carries the file: the window the store
		// keeps is moved by the aborted turn's own files.
		expect(aborts.count).toBe(1);
		expect(aborts.paths).toContain("/tmp/work/current.ts");
		// The store is what holds the window, so the window is asserted
		// where it lives. A publication sent before the abort would not
		// say anything about what the abort left behind.
		const store = createIntentStore();
		// An earlier turn published, so the turn that is cut off has an
		// intent to be undone against.
		store.publish({ label: "Reading", paths: ["/tmp/work/f0.ts"], at: 1 }, "/tmp/work", 1);
		store.publish({ label: "Reading more", paths: ["/tmp/work/f1.ts"], at: 2 }, "/tmp/work", 2);
		const outcome = store.abortTurn(2, ["/tmp/work/current.ts"], "/tmp/work");
		expect(outcome.action).toBe("restore");
		expect(outcome.action === "restore" ? outcome.intent.paths?.[0] : undefined).toBe(
			"/tmp/work/current.ts",
		);
		expect(store.current()?.paths?.[0]).toBe("/tmp/work/current.ts");
	});
});

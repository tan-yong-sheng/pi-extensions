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
import { assistantMessage, recorder, wireRecorder } from "./intent-wiring-helpers.ts";

describe("intent wiring", () => {
	test("publishes the touched path while the turn runs", () => {
		// The store-aware recorder: what it records is what a peer would
		// read, so the assertion covers the store's rules and not just
		// the call the wiring made.
		const { service, published } = wireRecorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// The assistant has said what the turn is about, so the live
		// publication has a label to carry.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		// The label went out when the message ended, and the path with
		// the tool that touched the file.
		expect(published).toHaveLength(2);
		expect(published[0].label).toBe("Reading the registry");
		expect(published[1].paths).toEqual(["/tmp/work/a.ts"]);
		expect(published[1].label).toBe("Reading the registry");
	});

	test("the label goes out when the message ends, not at the next file tool", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// The assistant describes new work. A peer must read it now: a
		// turn that then runs only a command would otherwise leave the
		// peer on the previous turn's label until this one settles.
		wiring.onMessageEnd(assistantMessage("Writing the fix"));
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("Writing the fix");
	});

	test("a turn with no label yet publishes nothing while it runs", () => {
		const { service, published } = wireRecorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// Without a label there is nothing to publish: a placeholder would
		// overwrite the peer's durable intent with a word that says
		// nothing.
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		expect(published).toEqual([]);
	});

	test("a path-only turn publishes nothing, and the path waits for a turn that says something", () => {
		const { service, published } = wireRecorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// The turn touched a file but said nothing. The store rejects an
		// empty label, so nothing goes to the wire: a peer must not read
		// an intent with no label.
		wiring.onToolResult("read", { path: "/tmp/work/b.ts" }, false);
		wiring.onAgentSettled(false);
		expect(published).toEqual([]);
		// The file is still this session's work, so the next turn that
		// says something names it.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Later work"));
		wiring.onAgentSettled(false);
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("Later work");
		expect(published[0].paths).toEqual(["/tmp/work/b.ts"]);
	});

	test("ignores a tool whose target is not a path", () => {
		const { service, published } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onToolResult("bash", { command: "ls -la" }, false);
		wiring.onToolResult("write", { content: "hello" }, false);
		expect(published).toEqual([]);
	});

	test("publishes the assistant's first line as the label", () => {
		const { service, published } = wireRecorder();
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
		// The label was published while the turn ran, and the turn that
		// followed said nothing, so the peer keeps that label: the
		// session is still doing that work.
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("Old work");
	});

	test("an aborted turn publishes no intent", () => {
		const { service, published, patches, current, aborts } = wireRecorder();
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
		// What the peer reads now is what the retraction left behind.
		// The cut-off turn named nothing, so there is no label before it
		// to put back and the peer is left with no intent at all.
		expect(current()).toBeUndefined();
		// The retraction is a patch on the registration, not a missing
		// write: the peer has to be told.
		const last = patches[patches.length - 1];
		expect(last).toBeDefined();
		expect(last.intent).toBeUndefined();
		// The next turn says something, and it names its own work.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing the fix"));
		wiring.onAgentSettled(false);
		const last2 = published[published.length - 1];
		expect(last2.label).toBe("Writing the fix");
	});

	test("an aborted turn puts back the intent the peer saw before", () => {
		const { service, current } = wireRecorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// An earlier turn said what the session was about.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled(false);
		expect(current()?.label).toBe("Reading the registry");
		// The turn that is cut off said something else and read a file.
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onMessageEnd(assistantMessage("Rewriting the peer wire"));
		wiring.onAgentSettled(true);
		// The peer is put right: the label it saw before the turn is
		// back, and the file the turn really touched stays.
		expect(current()?.label).toBe("Reading the registry");
		expect(current()?.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("an aborted turn hands the store the files its own tools touched", () => {
		const { service, aborts } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onAgentStart();
		wiring.onToolResult("write", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled(true);
		// The store cannot guess these from the published intent, so the
		// wiring hands them over: a turn that said nothing published no
		// paths, and its files are still this session's work.
		expect(aborts.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("an aborted turn hands over only its own files", () => {
		const { service, aborts } = recorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		// An earlier turn touched a file.
		wiring.onAgentStart();
		wiring.onToolResult("write", { path: "/tmp/work/first.ts" }, false);
		wiring.onAgentSettled(false);
		// The turn that is cut off touched another one.
		wiring.onAgentStart();
		wiring.onToolResult("write", { path: "/tmp/work/second.ts" }, false);
		wiring.onAgentSettled(true);
		expect(aborts.paths).toEqual(["/tmp/work/second.ts"]);
	});

	test("an aborted turn retracts the live publication it made", () => {
		const { service, published, aborts } = wireRecorder();
		const wiring = createIntentWiring({ getService: () => service, cwd: () => "/tmp/work" });
		wiring.onAgentStart();
		// The assistant says what the turn is about first, so the live
		// publication has a label to carry and really goes out.
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		// The live publications are on the wire: the label when the
		// message ended, the path when the tool touched the file.
		// Without them there is nothing to retract, and this test would
		// pass whatever the code did.
		//
		// The count is exact: a regression that drops the message-end
		// update while keeping the tool update would publish once, and
		// one that drops the tool update would publish once. Only two
		// says both went out.
		expect(published.length).toBe(2);
		expect(published[0].label).toBe("Reading the registry");
		expect(published[published.length - 1].paths).toEqual(["/tmp/work/a.ts"]);
		// The turn is cut off. The peer must be put right.
		wiring.onAgentSettled(true);
		expect(aborts.count).toBe(1);
		// The retraction is asked for against the turn that made it.
		expect(aborts.turn).toBe(1);
	});

	test("a turn that begins while the service is down is still undone correctly", () => {
		const { service, published, aborts } = wireRecorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The turn begins while the peer service is down: there is no
		// service to take a snapshot through.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		// The service comes up and the turn's work reaches the peer.
		ready = true;
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		// The cut-off turn really did publish: the peer read this label
		// and this path. Without the publication there would be nothing
		// for the retraction to take back, and the test would pass
		// without ever reaching the lost-retraction case.
		expect(published.length).toBeGreaterThan(0);
		expect(published[published.length - 1].label).toBe("Reading the registry");
		expect(published[published.length - 1].paths).toEqual(["/tmp/work/a.ts"]);
		// The service goes down again before the turn is cut off. The
		// retraction cannot reach the peer now, so it has to wait: the
		// cut-off label is already on the peer's registration, and
		// without the retraction it stays there.
		ready = false;
		wiring.onAgentSettled(true);
		expect(aborts.count).toBe(0);
		// The service comes back. The retraction goes out then, against
		// the turn that made it.
		ready = true;
		wiring.onAgentStart();
		wiring.onAgentSettled(false);
		expect(aborts.count).toBe(1);
		expect(aborts.turn).toBe(1);
		expect(aborts.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("an abort that waits for the service is applied when the service comes up", () => {
		const { service, aborts } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The turn is cut off while the peer service is down. The live
		// publication never reached the peer either, so there is nothing
		// to retract yet - but the retraction must not be lost.
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/a.ts" }, false);
		wiring.onAgentSettled(true);
		expect(aborts.count).toBe(0);
		// The service comes up. The retraction goes out then: the turn
		// was cut off, and the peer must be put right as soon as it can
		// be reached.
		ready = true;
		wiring.onAgentStart();
		wiring.onAgentSettled(false);
		expect(aborts.count).toBe(1);
		expect(aborts.turn).toBe(1);
		expect(aborts.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("the work that waited goes out in the order the turns happened", () => {
		const { service, published, calls } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// Two turns settle while the service is down, so their work waits.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("First work"));
		wiring.onAgentSettled(false);
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Second work"));
		wiring.onAgentSettled(false);
		// The service comes up. The work goes out in the order the turns
		// happened: the peer reads the session's work as a sequence, and
		// a peer that saw the second turn's label before the first
		// turn's would read the session backwards.
		ready = true;
		wiring.onAgentStart();
		wiring.onAgentSettled(false);
		expect(published.map((entry) => entry.label)).toEqual(["First work", "Second work"]);
		expect(calls).toEqual(["setIntent", "setIntent"]);
	});

	test("an aborted turn's retraction goes after the older work that waited", () => {
		const { service, published, aborts, calls } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The first turn settled before the service was up, so its intent
		// waits.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onAgentSettled(false);
		// The second turn starts and is cut off. The service comes up
		// with the retraction, so the older work goes out in the same
		// breath as the retraction.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading it again"));
		ready = true;
		wiring.onAgentSettled(true);
		// The older work reached the peer before the retraction, so the
		// retraction puts the peer back where it was before the cut-off
		// turn instead of on top of the older work.
		// Exactly one intent is expected here: the older work. A count of
		// "more than zero" would pass on a duplicate or an extra
		// publication, which is the failure this test is about.
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("Reading the registry");
		expect(aborts.count).toBe(1);
		expect(aborts.turn).toBe(2);
		// The order is the point: the retraction comes last.
		expect(calls[calls.length - 1]).toBe("abortIntent");
		expect(calls.indexOf("setIntent")).toBeLessThan(calls.indexOf("abortIntent"));
	});

	test("a retraction that waited does not reach the session that replaced it", () => {
		const { service, aborts } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The turn is cut off while the peer service is down, so its
		// retraction waits for the service.
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/old.ts" }, false);
		wiring.onAgentSettled(true);
		expect(aborts.count).toBe(0);
		// The session is replaced. The old session's work is over: the
		// file it touched is not the new session's work.
		wiring.onSessionStart();
		// The service comes up. The retraction must not arrive now: it
		// belongs to the session that is gone, and it would put the old
		// session's file into the new session's window.
		ready = true;
		wiring.onAgentStart();
		wiring.onAgentSettled(false);
		expect(aborts.count).toBe(0);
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

	test("a live update in a later turn does not overwrite an earlier turn's pending intent", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The first turn settles before the service is up, so its intent
		// waits.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/earlier.ts" }, false);
		wiring.onAgentSettled(false);
		// The second turn publishes while the service is still down. Its
		// live update must not take the first turn's waiting intent with
		// it: that work happened, and it is still this session's work.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading it again"));
		wiring.onToolResult("read", { path: "/tmp/work/current.ts" }, false);
		wiring.onAgentSettled(false);
		// The service comes up. Both turns' work is published.
		ready = true;
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading the registry again"));
		// The work that waited for the service is published when the
		// service comes up, and then this turn's label goes out.
		expect(published.length).toBeGreaterThan(0);
		const labels = published.map((entry) => entry.label);
		expect(labels).toContain("Reading the registry");
		expect(labels).toContain("Reading it again");
	});

	test("an aborted turn does not take an earlier turn's pending intent with it", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// The first turn settles before the service is up, so its intent
		// waits.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading the registry"));
		wiring.onToolResult("read", { path: "/tmp/work/earlier.ts" }, false);
		wiring.onAgentSettled(false);
		// The second turn publishes while the service is down, and is then
		// cut off.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading it again"));
		wiring.onToolResult("read", { path: "/tmp/work/current.ts" }, false);
		wiring.onAgentSettled(true);
		// The service comes up. The first turn's work is still there.
		ready = true;
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		const labels = published.map((entry) => entry.label);
		expect(labels).toContain("Reading the registry");
		// The cut-off turn named no work: its label must not be published.
		expect(labels).not.toContain("Reading it again");
	});

	test("an aborted turn drops its own pending intent", () => {
		const { service, published } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// This turn's own intent waits, and it is the turn that is cut
		// off.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Reading it again"));
		wiring.onAgentSettled(true);
		// The service comes up. The cut-off turn's intent must not be
		// published: its message was cut off with it.
		ready = true;
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Writing"));
		const labels = published.map((entry) => entry.label);
		expect(labels).not.toContain("Reading it again");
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

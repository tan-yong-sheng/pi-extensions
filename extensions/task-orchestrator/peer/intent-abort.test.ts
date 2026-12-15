// intent-abort.test.ts
//
// What happens to a turn that is cut off (ADR-0017): the retraction the
// peer needs, and the files the cut-off turn's own tools touched.
//
// The turn that is not cut off lives in intent-wiring.test.ts. This file
// is the turn that stops: what it retracts, what it hands over, and what
// happens when the retraction has to wait for the peer service.

import { describe, expect, test } from "bun:test";
import { createIntentWiring } from "./intent-wiring.ts";
import { assistantMessage, recorder, wireRecorder } from "./intent-wiring-helpers.ts";

describe("intent abort", () => {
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
		//
		// The exact label sequence is asserted, not just a count: a count
		// passes as soon as anything was published, which would not prove
		// THIS turn's label went out.
		expect(published.map((entry) => entry.label)).toEqual(["Reading the registry"]);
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

	test("the work and the retractions go out in the order the turns happened", () => {
		const { service, published, aborts, calls, turns } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// Three turns happen with the service down, so all of them wait:
		// the first publishes, the second is cut off, the third publishes.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("First work"));
		wiring.onAgentSettled(false);
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/cut.ts" }, false);
		wiring.onAgentSettled(true);
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("Third work"));
		wiring.onAgentSettled(false);
		// The service comes up. The queue is one queue: the retraction of
		// the cut-off turn goes between the two intents, because the peer
		// must read the session's work as it happened. A retraction that
		// went last would undo the third turn's work on its way past.
		ready = true;
		wiring.onAgentStart();
		wiring.onAgentSettled(false);
		expect(calls).toEqual(["setIntent", "abortIntent", "setIntent"]);
		expect(turns).toEqual([1, 2, 3]);
		expect(published.map((entry) => entry.label)).toEqual(["First work", "Third work"]);
		expect(aborts.count).toBe(1);
		expect(aborts.turn).toBe(2);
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

	test("a live publication does not overtake a retraction that waited", () => {
		const { service, published, aborts, calls, turns } = recorder();
		let ready = false;
		const wiring = createIntentWiring({ getService: () => (ready ? service : undefined), cwd: () => "/tmp/work" });
		// Turn 1 is cut off while the peer service is down. Its retraction
		// waits for the service.
		wiring.onAgentStart();
		wiring.onToolResult("read", { path: "/tmp/work/old.ts" }, false);
		wiring.onAgentSettled(true);
		expect(aborts.count).toBe(0);
		// Turn 2 starts and says what it is doing, still with the service
		// down.
		wiring.onAgentStart();
		wiring.onMessageEnd(assistantMessage("New work"));
		// The service comes up. Turn 2 then touches a file and publishes
		// it live.
		ready = true;
		wiring.onToolResult("read", { path: "/tmp/work/new.ts" }, false);
		// The retraction of turn 1 must reach the peer before turn 2's
		// live publication. Otherwise the peer reads turn 2's work first
		// and then turn 1's retraction moves the older file to the front
		// of the window, on top of what the peer already read.
		expect(calls).toEqual(["abortIntent", "setIntent"]);
		expect(turns).toEqual([1, 2]);
		expect(aborts.count).toBe(1);
		expect(aborts.turn).toBe(1);
		expect(published).toHaveLength(1);
		expect(published[0].label).toBe("New work");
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

});

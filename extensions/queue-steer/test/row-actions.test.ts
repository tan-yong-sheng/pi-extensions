import assert from "node:assert/strict";
import test from "node:test";
import { createHarness, enqueue, renderWidget } from "./queue-state-harness.ts";

/** alt+x as the terminal sends it without the Kitty keyboard protocol. */
const ALT_X = "\x1bx";
/** alt+l */
const ALT_L = "\x1bl";

test("alt+x removes the most recently queued row without an edit session", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "first prompt");
	await enqueue(harness, "followUp", "second prompt");

	harness.editor.handleInput(ALT_X);

	const rendered = renderWidget(harness);
	assert.match(rendered, /first prompt/);
	assert.doesNotMatch(rendered, /second prompt/);
	assert.ok(
		harness.notifications.some((note) =>
			note.level === "info" && /Removed queued follow-up message: second prompt/.test(note.message)),
		`expected a removal notification, got ${JSON.stringify(harness.notifications)}`,
	);
});

test("alt+x keeps working on the next newest row after a removal", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "first prompt");
	await enqueue(harness, "steer", "second prompt");

	harness.editor.handleInput(ALT_X);
	harness.editor.handleInput(ALT_X);

	assert.equal(
		harness.notifications.filter((note) => note.message.startsWith("Removed queued")).length,
		2,
	);

	// Nothing left to remove: the key explains itself instead of doing nothing.
	harness.editor.handleInput(ALT_X);
	assert.ok(harness.notifications.some((note) => note.message === "No queued messages to remove"));
});

test("alt+l moves the most recently queued row to the other lane", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "steer one");
	await enqueue(harness, "followUp", "follow one");

	harness.editor.handleInput(ALT_L);

	const rendered = renderWidget(harness);
	assert.match(rendered, /steering queue \(2\)/);
	assert.doesNotMatch(rendered, /follow-ups \(/);
	assert.ok(rendered.indexOf("steer one") < rendered.indexOf("follow one"));
	assert.ok(
		harness.notifications.some((note) =>
			/Moved queued message to the steer lane: follow one/.test(note.message)),
		`expected a lane notification, got ${JSON.stringify(harness.notifications)}`,
	);
});

test("alt+l on an empty queue explains itself instead of doing nothing", async () => {
	const harness = createHarness();
	await harness.emit("session_start");

	harness.editor.handleInput(ALT_L);

	assert.ok(harness.notifications.some((note) => note.message === "No queued messages to move"));
});

test("the newest row shows the row-action hint", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "older prompt");
	await enqueue(harness, "steer", "newest prompt");

	const rendered = renderWidget(harness);
	assert.match(rendered, /alt\+x remove/);
	assert.match(rendered, /alt\+l lane/);
	// The hint sits on the newest row, not the older one.
	const lines = rendered.split("\n");
	const newestIndex = lines.findIndex((line) => line.includes("newest prompt"));
	const olderIndex = lines.findIndex((line) => line.includes("older prompt"));
	assert.ok(newestIndex >= 0 && olderIndex >= 0);
	assert.ok(lines[newestIndex + 1]!.includes("alt+x remove"));
	assert.ok(!lines[olderIndex + 1]!.includes("alt+x remove"));
});

test("alt+l moves the lane and dispatches when the agent is idle", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	await enqueue(harness, "followUp", "follow one");

	// The newest row is the follow-up; alt+l moves it to the steer lane.
	harness.editor.handleInput(ALT_L);

	// The edit-session path dispatches after a lane move, so the no-session
	// path must too, or the moved row waits for a turn that never comes.
	// An idle dispatch is a plain new turn, so no deliverAs.
	assert.deepEqual(harness.sent.map((item) => [item.content, item.options]), [
		["follow one", undefined],
	]);
});

test("alt+x inside an edit session still stages the removal until save", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "keep me");

	harness.editor.handleInput("alt-up");
	harness.editor.handleInput(ALT_X);
	const staged = renderWidget(harness);
	assert.match(staged, /keep me/);
	assert.match(staged, /removed on save/);

	harness.editor.handleInput("enter");
	assert.ok(harness.notifications.some((note) => note.message === "Removed 1 queued message"));
});
